# Agent skills

The MCP server gives an agent the *ability* to call Generect. A skill gives it the
*procedure*: which call to make first, what each one costs, and when to stop and
ask. Tools alone leave the model to guess, and the expensive guess is always the
same one: search before counting.

## generect-lead-workflows

Budget-safe company and email work: free market sizing with `count_companies`,
companies by a request in plain words with `ai_company_search`, free thin rows from
`search_companies` where it is listed, `enrich_company` only for the companies the user
keeps, work emails from first name, last name and company domain with
`generate_email`, verification with `validate_email`, bulk `email_find` and
`enrich_companies` jobs, and spend reporting. The name is kept so existing installs
and the command below keep working.

Install into any agent that reads [SKILL.md](https://agentskills.io) — Claude Code,
Codex, Cursor, Gemini CLI, VS Code:

```bash
npx skills add generect/generect_mcp --skill generect-lead-workflows
```

Or copy `skills/generect-lead-workflows/SKILL.md` into your agent's skills
directory (`.claude/skills/`, `.codex/skills/`, …).

It assumes the MCP server is connected (see the repository README), but the flows
work against the REST API too, and the skill says which surface to use when.
