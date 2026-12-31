<p align="center">
  <img src="https://raw.githubusercontent.com/generect/generect_mcp/main/assets/icon.png" width="96" height="96" alt="Generect">
</p>

<h1 align="center">Generect MCP Server</h1>

<p align="center">
  Company data, work emails and email verification for AI agents.<br>
  Counting companies and short company rows are free. The rest is paid only when something is found.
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

Generect is a B2B company data and work email platform (web app, API and MCP server). The search by description runs on the credits of a [plan](https://generect.com/pricing), and the Free plan has 1,250 of them a month. Company records, work emails and email checks are paid per result from a separate balance in US dollars.

This server gives Claude, ChatGPT, Grok Build (formerly Cursor) or your own agent access to Generect: find companies from a description in plain words, each one checked on its own website, search and count companies by industry, size, location and type, enrich a company from its domain or name, find a person's work email from their first name, last name and company domain, and verify email addresses.

- **Free to explore.** Counting companies is free, and so is a company search with thin rows (name, industry, size, HQ), up to a daily row quota per account.
- **Pay for what you keep.** Emails are billed only when a valid one is found, company records per record found, verification per address checked.
- **You see what it costs.** Every tool says whether it costs money, and every response carries a `cost` block with the amount actually charged. Tools that can charge are not marked read-only, so Claude and other hosts ask before running them (choose "Always allow" for the ones you trust); counting, balance and health run without asking.
- **Safe to try.** A test key returns realistic fictional data at real speed and charges nothing.
- **Interactive in the chat.** In Claude, ChatGPT and other hosts that support MCP Apps, results come back as cards you can act on: a market size card with prices, company cards and tables, the emails found, your balance.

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
| `get_balance` | Plan credits, balance and your price for each operation |

The views follow the host's theme (light and dark), fonts and layout, and work on phones. Results from a test key are labelled as fictional.

## Tools

**Free**

| Tool | What it does |
|------|--------------|
| `count_companies` | How many companies match an ICP (industry, size, location, type), and what the next step costs at your rates. |
| `search_companies` | Companies matching an ICP. Free with the default thin rows (database mode, daily quota). For accounts with people data access; every other account searches with `ai_company_search`. |
| `get_balance` | Plan credits, balance, your price for each operation, and optionally spend by operation or by token. |
| `get_bulk_job` | Poll a bulk job (the work was billed at submit time); waits up to `wait_seconds` (default 20) while it runs. |
| `list_webhooks`, `create_webhook`, `update_webhook`, `delete_webhook`, `test_webhook` | Manage the webhook endpoints that receive bulk-job completion events. |
| `health` | Liveness and credential check against a free endpoint. Safe for monitors. |

**Billable**

| Tool | Billed |
|------|--------|
| `ai_company_search` | per company that matches, in the [credits of your plan](https://generect.com/pricing); a company that does not match, or whose website does not say, is free, and so is a list without the website check (`check_websites: false`) |
| `search_companies` with `detail: "full"`, in realtime mode and once the free quota is used up | per returned row |
| `enrich_company` | per record found: domain, website, industry, headcount, HQ |
| `generate_email` | per valid email found; takes a first name, a last name and the company domain |
| `validate_email` | per email submitted, whatever the verdict |
| `start_bulk_job` | per record, reserved when the job is submitted: work emails from names and domains, or company enrichment, up to 50 per job |

Prices depend on your account tier: `get_balance` returns yours, and every response reports what was actually charged.

### A budget-safe flow

```
ai_company_search (credits, per company that matches)  →  generate_email with first name, last name, domain (per valid email)
                                                       →  enrich_company for the whole record (per record found)
                                                       →  validate_email for addresses you already have (per address)
```

### How many companies, and "give me more"

`ai_company_search` takes `matches`: how many companies that fit are wanted, 10 by default. It checks websites until it has so many, until there are no more companies to check, or for about 50 seconds, and `message` says which, and how many were checked. One answer holds up to 50.

`next_page_args` goes on with the same search: `{ "search_id": "…", "matches": 200 }`. The request and its filters are not sent again, and a company the search has shown does not come back. A plan has a limit of matches in one search, and the answer says when it is reached.

### Which tools an account sees

The server asks the Generect API once per key what the account has access to (`GET /api/auth/users/me/`, free, cached for 5 minutes) and lists the tools that fit it. An account without people data access, which is every new account, sees the company, email and account tools only, without the realtime mode described below. Its company search is `ai_company_search`: `search_companies` is not listed to it, and exact filters go into `filters` of the same tool.

- A call the account has no access to is refused by the API with HTTP 403 before anything is looked up or charged. The tool result carries the API's message and what the account can do instead.
- When the API cannot be asked (a timeout, an error), the server does not shorten the list. The API still refuses such calls on its own.
- Hosts cache a tool list, often for the whole conversation. After an account's access changes, a new conversation (or the host's "refresh tools" action) shows the new list.

### Thin and full rows

`search_companies` takes `detail`:

- left out (default): thin rows while the free tier is available. Once it is not (quota spent, a custom-contract account), an account with people data access continues with full rows billed per row, and the answer says so in `thin_unavailable`. For every other account the search stops there and charges nothing.
- `"thin"`: free rows only. Never billed and never escalated to realtime; a spent quota returns a 429.
- `"full"`: the whole record, billed per row.

Thin company rows carry id, name, industry, headcount range, HQ city and country, company type and founding year, but no domain: `enrich_company` returns it with the full record.

### Database and realtime

Search and enrich run against the Generect database (sub-second, free counts) or a real-time lookup (5 to 60 seconds, billed counts, every filter). Tools take `mode`:

- `auto` (default) tries the database first and escalates only if the API says a filter you passed is not supported there. The escalation is reported and is refused above the spend ceiling.
- `database` never escalates: an unsupported filter is an error, not a bigger bill.
- `realtime` goes to the real-time lookup directly. A real-time count costs money, so `count_*` run it only when asked for explicitly.

### Filter vocabularies

`company_industries` accepts unknown values silently and returns zero results, which reads like "there are no such companies". The server therefore checks values before sending anything: unknown industries, headcount buckets and company types are refused locally with the closest valid names, and mis-cased values are corrected. The one exception is an industry in a database search or count of companies, described below. `allow_unlisted_values: true` overrides the check.

In `search_companies` and `count_companies` an unlisted industry or location ("Medical Device", "Praha", "Los Angeles, United States") goes to the database, which may read it as the one it stands for; `note` or `advice` then says so. A name it does not read is refused, with the closest names when there are any, and nothing is charged. `mode: "realtime"` takes listed names only.

The full vocabularies are exposed as resources:

```
generect://vocabulary/industries
generect://vocabulary/company-types
generect://vocabulary/headcounts
generect://vocabulary/follower-ranges   (realtime only)
generect://account/pricing              your per-operation prices
generect://account/balance              balance and month-to-date usage
```

### Prompts

Workflow prompts appear as slash commands in clients that support them. `spend_report` shows what the account spent and on what.

### Spend ceiling

A row cap bounds results, not money. Any call whose worst case exceeds `MCP_MAX_SPEND_PER_CALL` (default $5) is refused with the exact figure and must be repeated with `confirm_spend_usd` set to at least that amount. `start_bulk_job` is checked before it submits, because a bulk job reserves its whole cost up front.

## Agent skill

Tools let an agent call Generect; the skill describes the procedure above for companies, work emails and verification: the free count first, thin rows before paid ones, enrichment only for the companies kept, and a spend report at the end.

```bash
npx skills add generect/generect_mcp --skill generect-lead-workflows
```

See [skills/README.md](skills/README.md).

## Where contact data comes from, and how to be removed

- **What the tools above return about a person.** A work email, and whether it is deliverable. You name the person: a first name, a last name and a company domain, or an address to check.
- **Sources.** The name and the domain come from your request. The email is the result of our search and verification for that input, which may use publicly available professional sources (such as company websites), licensed third-party data providers and technical checks of the company's email domain.
- **Legal basis.** Legitimate interest, Art. 6(1)(f) GDPR, limited to business data in a professional context.
- **How to be removed.** Write to [privacy@generect.com](mailto:privacy@generect.com) with the subject "Remove my data". We delete the data within 30 days and add the contact to a suppression list, so it is not collected again.

The full notice is in the [privacy policy](https://generect.com/privacy), in "Data we process about business contacts".

## More

- [Documentation](https://docs.generect.com/integrations/mcp)
- [Operating and self-hosting the server](docs/OPERATIONS.md): logging, OAuth endpoints, security settings, deployment, Docker
- [Release process](RELEASING.md)
- [Issues](https://github.com/generect/generect_mcp/issues)

If Generect saves you time, a star on this repository helps other people find it.

## License

MIT
