<p align="center">
  <img src="https://raw.githubusercontent.com/generect/generect_mcp/main/assets/icon.png" width="96" height="96" alt="Generect">
</p>

<h1 align="center">Generect MCP Server</h1>

<p align="center">
  Company data, work emails and email verification for AI agents.<br>
  Counting companies and thin company rows are free. You pay per result, with no subscription.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/generect-ultimate-mcp"><img src="https://img.shields.io/npm/v/generect-ultimate-mcp?label=npm" alt="npm version"></a>
  <a href="https://registry.modelcontextprotocol.io/?q=com.generect"><img src="https://img.shields.io/badge/MCP%20Registry-com.generect%2Fgenerect--mcp-black" alt="MCP Registry"></a>
  <a href="https://docs.generect.com/integrations/mcp"><img src="https://img.shields.io/badge/docs-docs.generect.com-black" alt="Docs"></a>
  <a href="https://glama.ai/mcp/servers/generect/generect_mcp"><img src="https://glama.ai/mcp/servers/generect/generect_mcp/badges/score.svg" alt="Generect MCP server on Glama"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/generect-ultimate-mcp" alt="License"></a>
</p>

<p align="center">
  <a href="https://generect.com/generect-mcp#connect"><b>Connect Generect to Claude, ChatGPT, Grok Build, VS Code or Codex: pick your agent and follow its steps</b></a>
</p>

## What it does

Generect is a B2B company data and work email platform (web app, API and MCP server) with pay-as-you-go pricing: you pay per result (such as a valid email found or a company record found), and no subscription or annual contract is required.

This server gives Claude, ChatGPT, Grok Build (formerly Cursor) or your own agent access to Generect: search and count companies by industry, size, location and type, enrich a company from its domain or name, find a person's work email from their first name, last name and company domain, and verify email addresses.

- **Free to explore.** Counting companies is free, and so is a company search with thin rows (name, industry, size, HQ), up to a daily row quota per account.
- **Pay for what you keep.** Emails are billed only when a valid one is found, company records per record found, verification per address checked.
- **No surprise bills.** Every tool says up front whether it costs money, every response carries a `cost` block with the amount actually charged, and calls above a spend ceiling need an explicit confirmation. Tools that can charge are not marked read-only, so Claude and other hosts ask before running them (choose "Always allow" for the ones you trust); counting, balance and health run without asking.
- **Safe to try.** A test key returns realistic fictional data at real speed and charges nothing.
- **Interactive in the chat.** In Claude, ChatGPT and other hosts that support MCP Apps, results come back as cards you can act on: a market size card with prices, company cards and tables, the emails found, your balance.

Accounts with people data access also have people search, people profiles and phone numbers: see [Tools for accounts with people data access](#tools-for-accounts-with-people-data-access). Every other account gets a tool list without them.

## Connect

Get an API key at [app.generect.com/settings/api](https://app.generect.com/settings/api). Clients that support OAuth sign you in without one.

### Remote server (recommended)

`https://mcp.generect.com/mcp` speaks streamable HTTP with OAuth 2.1, so most clients only need the URL. It serves MCP protocol revision 2026-07-28 (stateless, discovered via `server/discover`) and the 2025 revisions (2025-11-25, 2025-06-18) side by side, so any current client connects without settings.

**Claude Code**

```bash
claude mcp add --transport http generect https://mcp.generect.com/mcp
```

**Claude (web, desktop, phone):** [open Claude with Generect filled in](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Generect&connectorUrl=https%3A%2F%2Fmcp.generect.com%2Fmcp), or go to Customize, Connectors, Add custom connector and paste `https://mcp.generect.com/mcp`.

**ChatGPT** (Business, Enterprise and Edu plans, in the browser): on [chatgpt.com/plugins](https://chatgpt.com/plugins) press +, choose Add custom MCP server, paste `https://mcp.generect.com/mcp` and choose OAuth.

**Codex**

```bash
codex mcp add generect --url https://mcp.generect.com/mcp
```

**Antigravity CLI**, or Gemini CLI if you still use it:

```bash
agy mcp add generect https://mcp.generect.com/mcp
gemini mcp add -s user --transport http generect https://mcp.generect.com/mcp
```

**VS Code:** run MCP: Add Server from the Command Palette, pick HTTP and paste `https://mcp.generect.com/mcp`.

**Grok Build, formerly Cursor** (`~/.cursor/mcp.json`) and other JSON-configured clients:

```json
{
  "mcpServers": {
    "generect": {
      "url": "https://mcp.generect.com/mcp"
    }
  }
}
```

The first connection opens the Generect consent page in the browser. Approve it with the account you are already signed into, and the client receives its own token.

**No OAuth in your client?** Pass the key as a header, for example with `mcp-remote`:

```json
{
  "mcpServers": {
    "generect": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.generect.com/mcp", "--header", "Authorization: Bearer YOUR_API_KEY"]
    }
  }
}
```

### Local server (stdio)

```json
{
  "mcpServers": {
    "generect": {
      "command": "npx",
      "args": ["-y", "generect-ultimate-mcp@latest"],
      "env": {
        "GENERECT_API_KEY": "YOUR_API_KEY"
      }
    }
  }
}
```

Requires Node 20 or newer. Optional: `GENERECT_API_BASE` (default `https://api.generect.com`) and `GENERECT_TIMEOUT_MS`. If Claude Desktop on macOS reports `spawn npx ENOENT`, set `command` to the absolute path of `npx`.

### Test mode

Use a `test_…` key from [app.generect.com/settings/api](https://app.generect.com/settings/api) in any of the configs above. Every tool then answers with fictional data, shows what the real call would have cost and charges nothing. Results carry `test_mode: true` so an agent cannot mistake them for real people. See [Test mode](https://docs.generect.com/api-reference/test-mode).

## Interactive results (MCP Apps)

Hosts that support the [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) extension (Claude on web, desktop and mobile, ChatGPT, VS Code, Goose and others) render these tools as interactive views inside the conversation. Other clients get the same text and structured results as before.

| Tool | What you see |
|------|--------------|
| `count_companies` | The number of matching companies, your filters, what the next step costs at your prices, and a button to see the first 25 |
| `search_companies` | Company cards and a table |
| `enrich_company` | A company card with its website |
| `generate_email` | Which emails were found and what it cost |
| `get_balance` | Balance, this month's spend and your per-operation prices |
| `count_leads`, `search_leads`, `preview_leads`, `enrich_lead`, `get_lead_by_url` | For accounts with people data access: the audience size, a people table with a find-email step (you confirm the maximum before anything is spent), a profile card; the company views then also offer a people search at those companies |

The views follow the host's theme (light and dark), fonts and layout, and work on phones. Results from a test key are labelled as fictional.

## Tools

**Free**

| Tool | What it does |
|------|--------------|
| `count_companies` | How many companies match an ICP (industry, size, location, type), and what the next step costs at your rates. |
| `search_companies` | Companies matching an ICP. Free with the default thin rows (database mode, daily quota). |
| `get_balance` | Balance, your real per-operation prices, and optionally spend by operation or by token. |
| `get_bulk_job` | Poll a bulk job (the work was billed at submit time); waits up to `wait_seconds` (default 20) while it runs. |
| `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook`, `test_webhook` | Manage the webhook endpoints that receive bulk-job completion events. |
| `health` | Liveness and credential check against a free endpoint. Safe for monitors. |

**Billable**

| Tool | Billed |
|------|--------|
| `search_companies` with `detail: "full"`, in realtime mode and once the free quota is used up | per returned row |
| `enrich_company` | per record found: domain, website, industry, headcount, HQ |
| `generate_email` | per valid email found; takes a first name, a last name and the company domain |
| `validate_email` | per email submitted, whatever the verdict |
| `start_bulk_job` | per record, reserved when the job is submitted: work emails from names and domains, or company enrichment, up to 50 per job |

Prices depend on your account tier: `get_balance` returns yours, and every response reports what was actually charged.

### A budget-safe flow

```
count_companies (free)  →  search_companies, thin rows (free)  →  enrich_company on the ones you keep (per record found)
                                                                →  generate_email with first name, last name, domain (per valid email)
                                                                →  validate_email for addresses you already have (per address)
```

### Tools for accounts with people data access

Some accounts have people data access. They see eight more tools, and two of the tools above take more:

| Tool | What it does | Billed |
|------|--------------|--------|
| `count_leads` | How many people match an ICP | free |
| `search_leads` | People matching an ICP; thin rows are free up to the daily quota | per full row |
| `preview_leads` | A sample of the people behind a count (`count_only: true` is free) | per returned row |
| `enrich_lead`, `get_lead_by_url` | One person's profile, by Generect id, LinkedIn URL or email | per record found |
| `normalize_profile_url` | Converts a Sales Navigator link or an internal LinkedIn ID link (`/in/ACwAA…`) into the standard profile URL; `resolve_profile`, its name before 0.15.0, still works as an alias | per converted URL |
| `find_phone` | A phone number for one person, the most expensive operation | per phone found |

On these accounts `generate_email` also takes a `lead_id` or a LinkedIn URL, and `start_bulk_job` also runs `phone_find` and `enrich_leads`.

### Which tools an account sees

The server asks the Generect API once per key which data the account has (`GET /api/auth/users/me/`, free, cached for 5 minutes) and lists the tools that fit it. An account without people data sees 14 tools: everything in the Free and Billable tables above. For it, `generate_email` takes a first name, a last name and the company domain, and `start_bulk_job` and the webhooks cover email and company jobs.

- A people call that still reaches the server (from a client that cached an older list) is refused by the API with HTTP 403 `leads_off` before anything is looked up or charged. The tool result carries the API's message and what the account can do instead.
- When the API cannot be asked (a timeout, an error), the server lists every tool. The API still refuses people calls on its own.
- Hosts cache a tool list, often for the whole conversation. After an account's access changes, a new conversation (or the host's "refresh tools" action) shows the new list.

### Thin and full rows

`search_companies` (and `search_leads`) take `detail`:

- left out (default): thin rows while the free tier is available. Once it is not (quota spent, a custom-contract account), the search continues with full rows billed per row and says so in `thin_unavailable`.
- `"thin"`: free rows only. Never billed and never escalated to realtime; a spent quota returns a 429.
- `"full"`: the whole record, billed per row.

Thin company rows carry id, name, industry, headcount range, HQ city and country, company type and founding year, but no domain: `enrich_company` returns it with the full record. For accounts with people data access, thin lead rows carry id, name, job title, seniority, location and company; `generate_email` takes the lead id directly, and `enrich_lead` returns the full record.

### Database and realtime

Search and enrich run against the Generect database (sub-second, free counts) or a real-time lookup (5 to 60 seconds, billed counts, every filter). Tools take `mode`:

- `auto` (default) tries the database first and escalates only if the API says a filter you passed is not supported there. The escalation is reported and is refused above the spend ceiling.
- `database` never escalates: an unsupported filter is an error, not a bigger bill.
- `realtime` goes to the real-time lookup directly. A real-time count costs money, so `count_*` run it only when asked for explicitly.

### Filter vocabularies

`company_industries` and `seniorities` accept unknown values silently and return zero results, which reads like "this audience does not exist". The server therefore checks values before sending anything: unknown industries, headcount buckets and company types are refused locally with the closest valid names, and mis-cased values are corrected. `allow_unlisted_values: true` overrides the check.

The full vocabularies are exposed as resources:

```
generect://vocabulary/industries
generect://vocabulary/seniorities
generect://vocabulary/functions         (realtime only)
generect://vocabulary/company-types
generect://vocabulary/headcounts
generect://vocabulary/follower-ranges   (realtime only)
generect://account/pricing              your per-operation prices
generect://account/balance              balance and month-to-date usage
```

### Prompts

Workflow prompts appear as slash commands in clients that support them. `spend_report` is there for every account; `size_an_audience`, `build_prospect_list` and `enrich_my_list` run on the people tools, so only accounts with people data access see them. Each one starts from the free step.

### Spend ceiling

A row cap bounds results, not money. Any call whose worst case exceeds `MCP_MAX_SPEND_PER_CALL` (default $5) is refused with the exact figure and must be repeated with `confirm_spend_usd` set to at least that amount. `start_bulk_job` is checked before it submits, because a bulk job reserves its whole cost up front.

## Agent skill

Tools let an agent call Generect; the skill describes the procedure above for companies, work emails and verification: the free count first, thin rows before paid ones, enrichment only for the companies kept, and a spend report at the end.

```bash
npx skills add generect/generect_mcp --skill generect-lead-workflows
```

See [skills/README.md](skills/README.md).

## More

- [Documentation](https://docs.generect.com/integrations/mcp)
- [Operating and self-hosting the server](docs/OPERATIONS.md): logging, OAuth endpoints, security settings, deployment, Docker
- [Release process](RELEASING.md)
- [Issues](https://github.com/generect/generect_mcp/issues)

If Generect saves you time, a star on this repository helps other people find it.

## License

MIT
