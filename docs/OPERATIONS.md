# Operating and self-hosting the Generect MCP server

For people who run, deploy or debug the server. Using it from an MCP client is covered in the [README](../README.md).

## Protocol revisions

The server is built on MCP TypeScript SDK v2 and answers two protocol eras on the same
endpoints:

- **2026-07-28** (stateless): no `initialize`, no `Mcp-Session-Id`; the client's version
  and capabilities ride in every request's `_meta`, and the SDK answers `server/discover`.
  Over HTTP each such request is served by a fresh instance from `createMcpServer`
  (`src/mcp-server.ts`) through `createMcpHandler(..., { legacy: 'reject' })`.
- **2025-11-25 / 2025-06-18** (sessionful): `initialize` plus `Mcp-Session-Id`, served by
  the same `NodeStreamableHTTPServerTransport` session map as before the upgrade, so
  clients connected today see no change.

`POST /mcp` routes between them with the SDK's own `isLegacyRequest()`; GET/DELETE are
2025 session operations. A sessionless GET/DELETE with a 2026-07-28 `MCP-Protocol-Version`
(a new client trying to resume a dropped stream) gets the SDK's 405, which the client
reads as "no stream to resume". Over stdio, `serveStdio()` makes the same decision from the
connection's opening message.

Because 2026-07-28 clients send `Mcp-Method`, `Mcp-Name` and per-argument `Mcp-Param-*`
headers, CORS reflects the preflight's requested headers instead of a fixed list (bearer
auth, no cookies, so this grants nothing). List results may be kept for the caller only
(`ACCOUNT_LIST_CACHE`, 5 minutes, `private`): every list depends on the account.

The 2025 path keeps protocol sessions in memory, and OAuth codes live in memory as well,
so the hosted server still runs as a single instance.

## Tool annotations

`src/tool-meta.ts` holds every tool's title and annotations in one table. Hosts auto-approve tools marked `readOnlyHint: true` (Claude runs them without asking), so a tool that can spend the balance is `readOnlyHint: false, destructiveHint: false`: it changes nothing but the balance, and the host asks first. Only `count_leads`, `count_companies`, `get_balance`, `get_bulk_job`, `health` and `list_webhooks` are read-only; counts stay read-only because a paid realtime count needs an explicit `mode: "realtime"`. Webhooks are one tool per operation (the Claude directory rejects a tool that mixes reads and writes). `create_webhook`, `update_webhook` and `delete_webhook` are the only destructive tools, so Claude confirms every call: bulk-job completion events carry the job's results (emails, records) in their body, so creating a webhook or changing its URL decides where paid data is sent, and deleting one can cut off a pipeline. `test_webhook` sends a sample with no data and is a plain write. Descriptions say what a tool does and costs, never how the model should behave (directory review rejects imperative instructions). `test/tools-mapping.test.ts` pins the annotations, the one-tool-per-operation split and the descriptive voice.

## Tool list per account

Since 0.16.0 (PRO-2526) the tool and prompt lists depend on the account. An account the API marks `leads_off` (api_parser PRO-2499: no people data for accounts outside the paid-2026-11 freeze) does not see the seven people tools (`PEOPLE_TOOLS` in `src/access.ts`) or the three prompts built on them, `generate_email` loses `lead_id` and `linkedin_url`, and the bulk job types and webhook events narrow to emails and companies (`src/account-view.ts`).

Since 0.17.0 (PVP-137) the same accounts also read their own texts. A model answers "what can you do?" from the tool list, and that answer is the first thing a person sees after connecting, so it has to describe the product they have:

- **Texts** are in `src/leads-off-texts.ts`: what a tool does, then what it costs. A new parameter on a shared tool needs a look there; the full list keeps its own texts in `src/tools.ts`.
- **Order.** `ai_company_search`, when the account has it, is first.
- **Not listed:** the live mode (`mode`) with the filters that only work there ("Realtime only" in their description), `confirm_spend_usd` (no price of these accounts reaches the ceiling in one call), retired parameters and second names of a parameter, and the vocabularies about people. All of them still work when sent.
- **Free rows stay free.** `search_companies` without `detail` never goes on with billed rows once the free ones of the day are used up; it says so and stops.
- **Money** (`src/account-money.ts`, used by `get_balance`, `health` and the account resources): one balance (the sign-up bonus pays for every operation these accounts have, so it is not shown apart from an empty wallet), the plan's credits when the API sends them, and prices only of the four operations the account has.

**Retired tools** (`RETIRED_TOOLS` in `src/account-view.ts`) are not registered for anybody. A client that still has one in its cached list gets a plain sentence instead of a protocol error. `find_phone` went in 0.17.0, with the `phone_find` bulk job and the `phone.find.bulk.completed` event.

- **How the server knows.** `tools/list`, `prompts/list` and `resources/list` ask `GET /api/auth/users/me/` with the caller's key (stdio: `GENERECT_API_KEY`; HTTP: the API key, or the one inside the OAuth token) and read `leads_off`. The call is free (measured 21.12.2026: no transaction, balance unchanged). One call per key per 5 minutes, a failure is remembered for 30 seconds, concurrent lists share one call, and the cache key is an HMAC under a per-process secret. Each lookup logs one `account_access` line (HTTP status, `leads_off`, ms), never the account.
- **When it cannot know** (timeout after 3 s, an error, an answer without the field), the list stays whole. That is safe: the API refuses every people call with HTTP 403 `{"code":"leads_off"}` before it looks anything up or charges. `apiError` turns that refusal into the API's message and a next step (company search, `generate_email` by name and domain).
- **Caching.** The list results carry `cacheScope: "private"` and `ttlMs` of 5 minutes on protocol 2026-07-28, so no shared cache serves one account's list to another. Hosts still keep a list for a conversation; a switch flipped in the admin reaches a new conversation within 5 minutes.
- **Company tools** (`count_companies`, `search_companies`, `enrich_company`) ask the same cached lookup while their own API call runs, so a long session past the 5-minute cache gets the right answer too. For an account without people data, company results carry `people_data: false` (the MCP Apps company views then drop their "Find decision makers" button), and the `next_step_estimate` of `count_companies` leaves out the preview price. A failed lookup changes nothing.
- **Tests.** `test/account-view.test.ts` runs the three cases (leads_off true, false, users/me failing) through the production Express app in both protocol eras and through a stdio-style server; `test/new-account.test.ts` reads the lists and the money of a new account the way a model does; `test/directory-portal.test.ts` runs the directory checks on every list.

## MCP Apps view

`ui/` holds the interactive view hosts render for tools listed in `UI_TOOLS` (`src/ui.ts`). Those tools carry `_meta.ui.resourceUri: "ui://generect/app.html"`; the resource is one self-contained HTML page that picks its view from the tool name (`ui/main.ts`) and renders the tool's own `structuredContent` with pure functions (`ui/views.ts`, unit-tested in `test/ui-views.test.ts`).

- **Build.** `npm run build` runs `npm run build:ui` first, which bundles `ui/main.ts` with esbuild and inlines script and styles into `dist/ui/app.html`. The page ships in the npm package and the Docker image; `npm test` rebuilds it (`pretest`). A missing build is a loud error on `resources/read`, never a blank card.
- **Sandbox.** The resource declares `csp.resourceDomains: ["https://assets.claude.ai"]` (Claude's font host, for `applyHostFonts`) and no `connectDomains`: the page never calls the network itself. Every action goes through the host: `callServerTool` for prepared actions the user confirms in the view (finding emails), `sendMessage` for anything that needs the model, `updateModelContext` to tell the model what the user did.
- **Money.** Paid actions in the view show the maximum (`your_prices_usd.email_find` from `get_balance` × people) and need a second click. Lookups then run 10 people per `generate_email` call (its synchronous limit), so one call is at most 10 × the email price, and a miss is free. `generate_email` has no spend ceiling of its own; the view's confirm step is the guard.
- **Look.** Structure uses the host's style variables with Claude's published values as fallbacks; the document is transparent and declares `color-scheme: light dark` (without it Chromium paints an opaque backdrop in dark mode). `prefersBorder: false`.
- **Preview.** `npm run preview:ui` renders every view in a stand-in host built on the SDK's own `AppBridge` with Claude's light and dark tokens, drives the email flow against canned answers, fails on any page error and writes screenshots to `ui/preview/shots/`. It needs a Chromium (`CHROMIUM_PATH`, or `npx playwright install chromium`).

## Authentication

### Direct API key (no OAuth)

If your MCP client cannot complete the OAuth flow, you can pass the API key directly via the `Authorization` header. The server accepts any of:

```
Authorization: YOUR_API_KEY
Authorization: Bearer YOUR_API_KEY
Authorization: Token YOUR_API_KEY
Authorization: Bearer Token YOUR_API_KEY   (legacy)
```

Example for `mcp-remote`:

```json
{
  "mcpServers": {
    "generect": {
      "command": "mcp-remote",
      "args": [
        "https://mcp.generect.com/mcp",
        "--header",
        "Authorization: Bearer YOUR_API_KEY"
      ]
    }
  }
}
```

### OAuth Endpoints

| Endpoint | Description |
|----------|-------------|
| `/.well-known/oauth-protected-resource` | Protected Resource Metadata (RFC 9728) |
| `/.well-known/oauth-authorization-server` | Authorization Server Metadata (RFC 8414) |
| `/.well-known/jwks.json` | Public keys only: empty in production (access tokens are HS256 with a shared secret, verified only by this server); the RSA public key in the dev fallback |
| `/oauth/authorize` | Authorization endpoint (login + consent) |
| `/oauth/token` | Token endpoint |
| `/oauth/register` | Dynamic Client Registration (RFC 7591) |


### Brokered consent: which product UI approves the connection

`/oauth/authorize` does not ask for a password. It hands off to a page in the
product where the user is already signed in, and that page posts a freshly
minted API token back to `/oauth/broker`. Two env vars decide which page that is,
and **they must be changed together**:

| Var | Effect |
|-----|--------|
| `MCP_CONSENT_URL` | Where `/oauth/authorize` redirects the user (`…/authorize/mcp?handoff=…&mcp=…`) |
| `MCP_CONSENT_ORIGIN` | The only `Origin` allowed to call `/oauth/broker`. Defaults to the origin of `MCP_CONSENT_URL` — **but production sets it explicitly in `.env`**, so the default does not save you |

Moving consent from one host to the other by editing only `MCP_CONSENT_URL`
leaves the broker refusing the new page with
`403 {"error":"forbidden","error_description":"Origin not allowed to broker consent."}`,
*after* the user has already clicked Approve. Change both lines, then prove it:

```bash
# expect 400 invalid_handoff (origin accepted), NOT 403 forbidden
curl -s -X POST https://mcp.generect.com/oauth/broker \
  -H 'Content-Type: application/json' -H "Origin: <the new consent origin>" \
  -d '{"handoff":"nonexistent-probe","deny":true}'
```

CORS is not the control here — the server reflects any `Origin` (bearer auth,
no cookies), so a working preflight proves nothing about the broker.

### Claude auto-connect (Enterprise Managed Auth, PRO-2256)

A Claude Team or Enterprise organization can connect its members to this server
without each of them signing in. Claude signs a short identity assertion (ID-JAG)
for the member, and `/oauth/token` trades it for an access token through
`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`. Anthropic's contract:
<https://claude.com/docs/connectors/building/enterprise-managed-auth>.
Code: `src/auth/ema.ts`; tests: `test/ema.test.ts`.

**Off by default.** With `MCP_EMA_ENABLED` unset, the grant answers
`unsupported_grant_type` and the metadata is unchanged. On, the metadata lists the
grant in `grant_types_supported` (Claude shows the **Auto-connect** row only then)
and `authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:id-jag"]`.

Who may sign in is decided by the Generect API, not here: the workspace is a
Generect **team**, and its owner or admins register their Claude organization's
issuer URL (`https://identity.anthropic.com/issuers/<id>`) in the app
(api_parser `teams/auto_connect.py`, flag `pro-2256`). For each token request:

1. The assertion's `iss` must be a Claude issuer URL, exactly. Identity-provider
   (Okta) assertions are refused: Generect has no SSO to find the member by.
2. `POST {GENERECT_API_BASE}/api/teams/ema/resolve/` `{iss, aud_tenant}` → the team
   that registered the issuer. Asked **before** any key is fetched.
3. This server runs the guide's checks: keys from `<iss>/.well-known/openid-configuration`
   → `jwks_uri` (cached per `Cache-Control`, refetched once per 30 s for an unknown
   `kid`; keys in the JWT header are never used), signature ES256/RS256 only, `typ`
   `oauth-id-jag+jwt`, `aud` = our `issuer` exactly, `client_id` claim = the request's,
   `sub`, `exp`/`iat` with 60 s skew and at most 5 minutes apart (our bound, the guide
   sets none; Claude's live 45 s), `jti` once per issuer, and `resource` (request
   parameter and claim) = this server's `/mcp` (`invalid_target` otherwise).
4. `POST {GENERECT_API_BASE}/api/teams/ema/exchange/` `{assertion, client_id}` → the
   member's API key. The API verifies the assertion again (signature included),
   finds the member by email among the team's members, and refuses an unverified
   address or an inactive account. The service key alone gets nobody's key.
5. The access token is the usual one, but lives one hour and comes with no refresh
   token: Claude trades a fresh assertion when it expires, and removing a person
   from the Claude organization ends their access within that hour. Removing them from
   the Generect team, turning auto-connect off or removing the issuer there ends it at
   once: the API switches off the key inside the token, and tool calls answer that the
   key is not valid until the token expires.

An issuer we cannot reach, or a Generect API that does not answer, is a 503
`temporarily_unavailable`, not a refusal. The `jti` is spent once check 9 passes,
as the guide orders the checks: a request refused after that (wrong `resource`,
API down) needs a new assertion, which Claude signs for every exchange.

A refusal is `{error, error_description}`: `access_denied` when the assertion is valid
but the person may not sign in (not a member, unverified email, inactive account),
`invalid_target` for a wrong `resource`, `invalid_grant` for the rest. Claude shows the
description in its **Test connection** panel. Every request logs one `ema_grant` line (outcome, `iss`,
`client_id`, team, reason) with email addresses redacted.

| Var | Default | Effect |
|-----|---------|--------|
| `MCP_EMA_ENABLED` | unset (off) | `true` turns the grant and its metadata on |
| `MCP_EMA_SERVICE_KEY` | — | Sent as `X-Generect-Ema-Key` to `/api/teams/ema/*`; the API's `MCP_EMA_SERVICE_KEY`. Required in production when enabled (startup fails without it) |
| `MCP_EMA_ACCESS_TOKEN_TTL_SECONDS` | `3600` | Lifetime of a token from this grant (capped at a day) |
| `MCP_EMA_CLIENT_IDS` | `https://claude.ai/oauth/mcp-oauth-client-metadata` | Clients allowed to use the grant (comma-separated). Add `…/confidential_client` only if `private_key_jwt` is ever advertised |
| `MCP_EMA_RATE_MAX` | `600` | Grant requests per IP per minute |
| `MCP_EMA_JTI_MAX` | `100000` | Replay-store capacity; a full store refuses (never forgets early) |

The API side needs `MCP_EMA_SERVICE_KEY` (same value), `MCP_EMA_AUDIENCE` (this
server's `OAUTH_BASE_URL`, `https://mcp.generect.com` in production) and the task
flag `pro-2256`. The `issuer` in our metadata must never change, not even by a
trailing slash: Claude-issued sign-ins of organizations already set up would stop.

The replay store is in memory, which is correct only because the server runs as
one process (`ecosystem.config.cjs`). Before running several instances, move it
to a shared store.

## Running locally

### From a checkout

For local development or when OAuth is not needed:

1) Requirements: Node >= 18

2) Configure environment:

```bash
GENERECT_API_BASE=https://api.generect.com
GENERECT_API_KEY=Token <api-key>
GENERECT_TIMEOUT_MS=300000
JWT_SIGNING_KEY=<your-secret-key-for-jwt-signing>
TOKEN_ENCRYPTION_KEY=<32-byte-hex-key-for-token-encryption>
```

3) Local dev (optional)

```bash
npm install
npm run dev:http
```

4) Build and start (stdio server)

```bash
npm run build && npm start
```

### Cursor against a checkout (settings.json excerpt)

```json
{
  "mcpServers": {
    "generect-liveapi": {
      "command": "node",
      "args": ["./node_modules/tsx/dist/cli.mjs", "src/server.ts"],
      "env": {
        "GENERECT_API_BASE": "https://api.generect.com",
        "GENERECT_API_KEY": "Token YOUR_API_KEY",
        "GENERECT_TIMEOUT_MS": "300000"
      }
    }
  }
}
```

### Remote over SSH (advanced)

Some MCP clients allow spawning the server via SSH, using stdio over the SSH session. Example config:

```json
{
  "mcpServers": {
    "generect-remote": {
      "command": "ssh",
      "args": [
        "user@remote-host",
        "-T",
        "node",
        "/opt/generect_mcp/dist/server.js"
      ],
      "env": {
        "GENERECT_API_BASE": "https://api.generect.com",
        "GENERECT_API_KEY": "Token YOUR_API_KEY",
        "GENERECT_TIMEOUT_MS": "300000"
      }
    }
  }
}
```

### Local testing helpers

All three default to **free** API calls only — a smoke test should never quietly
bill whoever runs it.

- Health check (account, price book, free cached count):

```bash
npm run health -- <api-key>
```

- Which filters the free cached index supports right now (free counts only):

```bash
npm run probe -- <api-key>
```

- Call tools via a local MCP client. Free tools by default; `--paid` adds one
  3-row search and one email lookup, and the run prints what it spent:

```bash
npm run mcp:client -- <api-key>
npm run mcp:client -- <api-key> --paid
```

## Logging

The server emits one structured JSON log line per event to **stderr** (stdout is reserved for the MCP stdio protocol). Metadata logging is **on by default**; set `MCP_LOG=0` to disable it entirely.

**Privacy — payloads are redacted by default.** Request/response payloads can contain personal data of prospects (names, company domains, generated emails). By default these values are **not** logged verbatim: each is reduced to a non-identifying shape marker (e.g. `"first_name": "<str:4>"`), so you can see *which* fields were sent without recording the data itself. Set `MCP_LOG_PAYLOADS=1` to log payloads verbatim — intended for short-lived debugging, with the data owner's consent.

Events:

| `event` | When | Key fields |
|---------|------|------------|
| `tool_call` | LLM invokes a tool | `reqId`, `tool`, `input` (redacted unless `MCP_LOG_PAYLOADS=1`) |
| `api_request` | Outbound call to Generect API | `url`, `method`, `body` (redacted unless `MCP_LOG_PAYLOADS=1`; never the token) |
| `api_response` | Generect API responded | `url`, `status`, `ms` |
| `tool_result` | Result returned to the LLM | `reqId`, `tool`, `ms`, `output` (redacted unless `MCP_LOG_PAYLOADS=1`) |
| `tool_error` / `api_error` | Failure | `reqId`/`url`, `error`, `ms` |

`reqId` correlates a `tool_call` with its `tool_result`. Set `MCP_DEBUG=1` for additional verbose output.

The hosted server runs under **PM2** (not Docker). View logs on the host with:

```bash
pm2 logs generect-mcp                                # live
pm2 logs generect-mcp --err                          # errors only
grep tool_call ~/.pm2/logs/generect-mcp-out.log      # only LLM tool inputs
```

## Usage analytics (PostHog)

The hosted server can send usage analytics to PostHog MCP Analytics (`@posthog/mcp`): which tools agents call, from which client, how often each fails and how long it takes, per account. It is **off unless `MCP_POSTHOG_TOKEN` is set**, and only the HTTP server (`dist/http.js`) loads it. The stdio server and the npm package never do: `@posthog/mcp` and `posthog-node` are optional peer dependencies, installed by `npm ci` in a checkout (the production deploy) and never for people who install the npm package.

| Var | Effect |
|-----|--------|
| `MCP_POSTHOG_TOKEN` | A PostHog **project** token (`phc_…`). Anything else, such as a personal API key (`phx_…`), is refused and analytics stays off. |
| `MCP_POSTHOG_HOST` | Ingestion host. Default `https://eu.i.posthog.com` (EU Cloud). |
| `MCP_ANALYTICS_DEBUG` | `1` writes every message of `@posthog/mcp` to the log (`"status":"debug"`). Without it only the SDK's warnings and failures are logged; its per-call lines ("Captured PostHog event …", "Successfully set up listener …") are dropped. |

Production: add `MCP_POSTHOG_TOKEN=<project token>` to `.env` in the checkout on the host. `dotenv` reads it when the process starts, so the next deploy or `pm2 reload generect-mcp` picks it up. The SDK needs **Node ≥ 22.22**. On an older Node the server runs exactly as before. Each start logs one line saying whether analytics is on, and if it is off, why:

```bash
grep '"event":"analytics"' ~/.pm2/logs/generect-mcp-error.log | tail -1
# {"event":"analytics","status":"off","reason":"Node 20.20.0 is older than 22.22.0, which @posthog/mcp needs",...}
```

What is sent and what is not (`src/analytics.ts`, pinned by `test/analytics.test.ts`):

- **The tool surface does not change.** The SDK's optional arguments `context`, `llm_model` and `conversation_id`, plus the `get_more_tools` and `send_feedback` tools, are all off. `tools/list` and every tool result are byte-for-byte the same with analytics on or off. The Claude and ChatGPT directories accept only parameters a tool needs, and Anthropic's policy forbids collecting conversation data "even for logging purposes".
- **No tool results.** Results carry the names and emails of the people a customer looks up.
- **Arguments go out only through a per-tool allow-list (`PARAMS_KEPT`).** That means audience filters such as job titles, seniorities, industries, locations and headcounts, plus paging and spend caps. Never sent: names, emails, profile and Sales Navigator links, lead ids, company names, domains and links, webhook URLs and secrets, the rows of a bulk job, and the request's `_meta`. A tool that is not on the list sends no arguments. A new tool must be added there, or the test fails.
- **Error text is kept only for search, count and account tools.** Any argument value that was not kept, and any email address, is cut out of it first. Other tools send the fact of an error without its text, and no `$exception` events are sent.
- **Intent is built on our side** from the tool and its kept filters, for example `size an audience of people; job titles: CTO`. The agent is never asked for it.
- **Who made a call:** the account's email, read once per API key from `/api/v1/accounts/me/` and cached for 6 h. This call is free and excluded from the C2 MCP metric. No person profiles are created (`process_person_profile: false`), so MCP use does not add to the project's sign-up counts. Calls from `@generect.com` and `@assoonas.ai` carry `is_internal: true`.

## Deployment

### Production (PM2)

The hosted server (`https://mcp.generect.com`) runs under **PM2** as `mcp_user` on
the host, fronted by nginx (TLS), defined by [`ecosystem.config.cjs`](./ecosystem.config.cjs).

**Deploys are automatic.** A green `ci` run on `main` triggers
[`deploy-prod.yml`](.github/workflows/deploy-prod.yml), which reaches the host over
SSH with a key that can run exactly one thing —
[`deploy/remote-deploy.sh`](deploy/remote-deploy.sh) — and verifies the public
endpoint afterwards. The script:

- only ever brings the host to the **tip of `main`** (never an older commit);
- refuses to deploy over uncommitted edits on the host, or to start a second
  pm2 instance;
- restarts with the environment pm2 already holds (`reload`, not `--update-env`);
- **rolls back automatically** to what was running if the new build does not
  come up with the expected version within 60 s.

`deploy/sandbox-test.sh` exercises all of that against a throwaway copy of the
repo with its own pm2 — run it after touching the deploy script. One-time host
setup is [`deploy/bootstrap-chronos.sh`](deploy/bootstrap-chronos.sh) (as root).

**Single instance only.** OAuth state (registered clients, auth codes) and MCP sessions are held in memory, so the server must run as one instance. Scaling horizontally requires a shared store (e.g. Redis) first — see `ecosystem.config.js`.

**Required secrets (fail-closed).** In production (`NODE_ENV=production`) the server refuses to start unless `JWT_SIGNING_KEY` is set to a strong, non-default value; it never falls back to a hardcoded default or an ephemeral key. `TOKEN_ENCRYPTION_KEY`, if set, must be exactly 64 hex characters (32 bytes).

### Manual deploy (fallback only)

Use this only if the automatic deploy is unavailable. It is what `deploy/remote-deploy.sh`
automates, including the rollback, so prefer fixing the automation.

```bash
ssh root@chronos                      # the MCP host
su - mcp_user && source ~/.nvm/nvm.sh # node via nvm
cd ~/generect_mcp
git fetch origin main && git checkout --detach origin/main
npm ci && npm run build
pm2 reload generect-mcp && pm2 list
```

Then verify from outside the box: `pm2 list` showing `online` is not evidence that
the new version is live.

```bash
curl -s https://mcp.generect.com/ | head -c 80   # "version" must be the new one
node scripts/check-surfaces.mjs                   # every release surface, see RELEASING.md
```

### Docker

Docker is supported for local/alternative runs. Build locally:

```bash
docker build -t ghcr.io/generect/generect_mcp:local .
```

Run the server in a container (note: the same production secrets are required — an
insecure default will cause the container to exit at startup):

```bash
docker run --rm \
  -e NODE_ENV=production \
  -e GENERECT_API_BASE=https://api.generect.com \
  -e GENERECT_API_KEY="Token YOUR_API_KEY" \
  -e JWT_SIGNING_KEY="a-strong-random-secret" \
  -e TOKEN_ENCRYPTION_KEY="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" \
  -e OAUTH_BASE_URL=https://your-domain.com \
  -p 3000:3000 \
  ghcr.io/generect/generect_mcp:local
```

## Security

- **OAuth tokens** are JWTs signed by the server and contain your encrypted API token
- **Token encryption** uses AES-256-GCM with a key from `TOKEN_ENCRYPTION_KEY` (or derived from `JWT_SIGNING_KEY`)
- **Fail-closed secrets** — in production the server refuses to start with a missing or well-known-default `JWT_SIGNING_KEY`, and never publishes symmetric key material in the JWKS
- **Bounded, refreshable tokens** — access tokens expire (default 30 days, `ACCESS_TOKEN_TTL_SECONDS`) and are renewed via a `refresh_token` grant; refresh tokens are rotated on use and revocable at `POST /oauth/revoke` (RFC 7009). Tokens issued before this change remain valid (no forced re-auth)
- **PKCE** is required for all authorization code flows (S256 method), and re-checked on the consent POST as well as the initial redirect — a code intercepted by a rogue app that claims the same URI scheme is useless without the verifier
- **Dynamic Client Registration** allows any MCP client to self-register, but is now **rate-limited per IP** (`MCP_REGISTER_RATE_MAX`, default 60/hour) and the client store is **capped** (`MCP_MAX_CLIENTS`, default 5000, LRU eviction that never drops an in-use client)
- **Redirect URIs: open by default, so any client can connect** (`MCP_REDIRECT_POLICY=open`). Accepted: any `https` URL, `http` only on loopback/private addresses, and an app's own private-use URI scheme (`cursor://…`, `vscode://…`, `com.example.app:/cb` — RFC 8252 §7.1). Refused regardless of policy: cleartext `http` to a public host, `#fragments`, embedded credentials, over-long URIs, and browser-executable schemes (`javascript:`, `data:`, `file:`, …) — that URI is navigated to from our own origin, so those would be XSS. Loopback callbacks match on everything but the port (RFC 8252 §7.3), since a native app's listener gets an ephemeral one. Set `MCP_REDIRECT_POLICY=strict` to fall back to the first-party allowlist (`*.generect.com`, `claude.ai`, `linear.app`, plus `MCP_ALLOWED_REDIRECT_DOMAINS` / `MCP_ALLOWED_REDIRECT_SCHEMES`)
- **Withdrawn clients are refused by redirect host, under either policy.** `RETIRED_REDIRECT_HOSTS` in `src/auth/redirect.ts` lists them with the message the user sees. A client with any callback on that list cannot register (DCR or client-id metadata document), is shown that message at `/oauth/authorize` (GET and POST, also when it registered earlier and is still in the client store), gets no code from `/oauth/broker`, and gets `unauthorized_client` from `/oauth/token` for both `authorization_code` and `refresh_token`. Each refusal logs a `retired_client_refused` line. Today it holds Generect Prospector, the Chrome extension withdrawn on 16 December 2026 (PRO-2468): `jbhiodfokcgbbhmdddadfllcbhijgpfn` (Chrome Web Store) and `ccoeocpajcfpooneapmgjoedgeicjoni` (dev build) on `chromiumapp.org`, plus the placeholder ID of a probe registration. Other extensions on `chromiumapp.org` are unaffected
- **SSRF-guarded metadata fetches** — the client-id-metadata-document flow (`MCP_ENABLE_CIMD`, default on) fetches only `https` URLs that resolve exclusively to public IPs, with no redirect following, a hard timeout, and a response-size cap (blocks loopback / RFC1918 / link-local / cloud-metadata targets)
- **Token validation fails closed** — if Generect cannot confirm a token during login (upstream error), the server declines to mint an access token instead of assuming validity
- **Audience + algorithm pinning** ensures tokens are only used with this MCP server and only via the expected signing algorithm

#### Configuration (security-relevant env vars)

| Var | Default | Effect |
|-----|---------|--------|
| `ACCESS_TOKEN_TTL_SECONDS` | `2592000` (30d) | Access-token lifetime |
| `REFRESH_TOKEN_TTL_SECONDS` | `7776000` (90d) | Refresh-token lifetime |
| `MCP_MAX_CLIENTS` | `5000` | Cap on the in-memory DCR client store |
| `MCP_REGISTER_RATE_MAX` | `60` | Max `/oauth/register` calls per IP per window |
| `MCP_REGISTER_RATE_WINDOW_MS` | `3600000` (1h) | Rate-limit window |
| `MCP_ENABLE_CIMD` | `true` | Allow client-id-as-metadata-URL (SSRF-guarded) |
| `MCP_REDIRECT_POLICY` | `open` | `open` = any client may register its callback; `strict` = first-party allowlist only |
| `MCP_ALLOWED_REDIRECT_DOMAINS` | — | Extra allowed redirect hostnames, `strict` only (comma-separated) |
| `MCP_ALLOWED_REDIRECT_SCHEMES` | — | Extra allowed private-use URI schemes, `strict` only (comma-separated, e.g. `cursor,vscode`) |
| `MCP_ALLOW_ANY_HTTPS_REDIRECT` | — | Legacy: opens https callbacks under `strict` (implied by `open`) |
- **Log privacy** — prospect payloads are redacted from logs by default (`MCP_LOG_PAYLOADS=1` to opt in)
- **Claude auto-connect** (off by default) — see [Claude auto-connect](#claude-auto-connect-enterprise-managed-auth-pro-2256): Claude-issued assertions only, the ten checks of Anthropic's guide, a second verification by the Generect API, one-hour tokens without refresh

## Maintenance

The filter vocabularies the server serves as `generect://vocabulary/*` resources are
regenerated from the backend's own filter data, never hand-edited:

```bash
node scripts/gen-vocabulary.mjs <api_parser checkout>
```
