import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMcpServer } from '../src/mcp-server.ts';
import { resetPriceBookCache } from '../src/pricing.ts';
import { TOOL_META, TOOL_ORDER } from '../src/tool-meta.ts';
import { DESCRIPTION_SEARCH_PATH, PEOPLE_TOOLS, resetAccountAccessCache } from '../src/access.ts';
import { LEADS_OFF_TEXTS } from '../src/leads-off-texts.ts';
import { LISTED_TOOLS } from './helpers.ts';
import { REPLACED_BY_AI_SEARCH } from '../src/access.ts';

// What the Claude directory portal (claude.ai/directory/manage, step "Tools")
// reads from the live tools/list, checked on the same output. On 09.11.2026 it
// flagged six tools "to fix" because ten legacy parameters published no JSON
// Schema type (they were z.any()), and asked every tool for annotations.title,
// which directory policy 5E lists with readOnlyHint and destructiveHint.

// Since 0.16.0 an account without people data gets its own, shorter list (PRO-2526,
// src/account-view.ts). The portal reads whichever list the reviewer's account gets,
// so every check below runs on both.
// `chosen`: the API also opened the company search by description for the account (PVP-20).
// `new_account`: both, the way every account of the new app is (PVP-137).
type View = 'all' | 'leads_off' | 'chosen' | 'new_account';

const noPeople = (view: View) => view === 'leads_off' || view === 'new_account';

function handler(view: View) {
  resetPriceBookCache();
  resetAccountAccessCache();
  const api = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith(DESCRIPTION_SEARCH_PATH) && init?.method === 'GET')
      return new Response('{}', { status: view === 'chosen' || view === 'new_account' ? 405 : 404 });
    return new Response(
      JSON.stringify(
        /\/api\/auth\/users\/me\/$/.test(String(url))
          ? { id: 1, email: 'reviewer@example.test', leads_off: noPeople(view) }
          : { data: {}, meta: { amount_charged: 0 } },
      ),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as unknown as typeof fetch;
  return createMcpHandler(() => createMcpServer(api, 'https://api.test', ''));
}

async function listTools(mode: 'legacy' | { pin: string }, view: View = 'all') {
  const h = handler(view);
  const transport = new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), {
    fetch: (url: string | URL, init?: RequestInit) => h.fetch(new Request(url, init)),
    requestInit: { headers: { Authorization: 'Token k' } },
  });
  const client = new Client({ name: 'portal-test', version: '0' }, { versionNegotiation: { mode } });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools as any[];
  } finally {
    await client.close();
    await h.close();
  }
}

/** Every string a host shows or a model reads from one input property, nested ones included. */
function walkProperties(schema: any, path: string, visit: (path: string, prop: any) => void) {
  for (const [name, prop] of Object.entries<any>(schema?.properties ?? {})) {
    visit(`${path}.${name}`, prop);
    walkProperties(prop, `${path}.${name}`, visit);
    if (prop?.items) walkProperties(prop.items, `${path}.${name}[]`, visit);
  }
}

for (const [era, mode, view] of [
  ['2026-07-28', { pin: '2026-07-28' }, 'all'],
  ['2025-11-25', 'legacy', 'all'],
  ['2026-07-28, no people data', { pin: '2026-07-28' }, 'leads_off'],
  ['2025-11-25, no people data', 'legacy', 'leads_off'],
  ['2026-07-28, chosen account', { pin: '2026-07-28' }, 'chosen'],
  ['2026-07-28, new account', { pin: '2026-07-28' }, 'new_account'],
] as const) {
  test(`directory portal (${era}): every tool carries annotations.title`, async () => {
    const tools = await listTools(mode as any, view);
    const expected = {
      all: LISTED_TOOLS.length,
      leads_off: LISTED_TOOLS.length - PEOPLE_TOOLS.size,
      chosen: TOOL_ORDER.length,
      new_account: TOOL_ORDER.length - PEOPLE_TOOLS.size - REPLACED_BY_AI_SEARCH.size,
    };
    assert.equal(tools.length, expected[view]);
    for (const t of tools) {
      assert.equal(
        t.annotations?.title,
        (noPeople(view) && LEADS_OFF_TEXTS[t.name]?.title) || TOOL_META[t.name as keyof typeof TOOL_META].title,
        `${t.name} annotations.title`,
      );
      assert.equal(t.title, t.annotations.title, `${t.name}: the two titles must agree`);
      assert.ok(
        typeof t.annotations.readOnlyHint === 'boolean' || typeof t.annotations.destructiveHint === 'boolean',
        `${t.name} needs an explicit hint`,
      );
    }
  });

  test(`directory portal (${era}): every input parameter publishes a type`, async () => {
    const tools = await listTools(mode as any, view);
    const untyped: string[] = [];
    for (const t of tools) {
      walkProperties(t.inputSchema, t.name, (path, prop) => {
        const typed =
          prop?.type !== undefined ||
          (Array.isArray(prop?.anyOf) &&
            prop.anyOf.length > 0 &&
            prop.anyOf.every((s: any) => s?.type !== undefined)) ||
          Array.isArray(prop?.enum);
        if (!typed) untyped.push(path);
      });
    }
    assert.deepEqual(untyped, [], 'parameters without a JSON Schema type');
  });

  test(`directory portal (${era}): no em dash in any published tool or parameter text`, async () => {
    const tools = await listTools(mode as any, view);
    const dashed: string[] = [];
    for (const t of tools) {
      for (const [where, text] of [
        [`${t.name}.title`, t.title],
        [`${t.name}.description`, t.description],
      ]) {
        if (typeof text === 'string' && text.includes('—')) dashed.push(where);
      }
      walkProperties(t.inputSchema, t.name, (path, prop) => {
        if (typeof prop?.description === 'string' && prop.description.includes('—')) dashed.push(path);
      });
    }
    assert.deepEqual(dashed, []);
  });

  // The portal's compliance step asks the submitter to confirm: "Tool descriptions
  // contain no instructions about model behavior, other tools, or external
  // instruction sources, and no hidden or encoded text" (directory policy 2D-2G).
  // Naming our own tools as facts ("returns a job_id for get_bulk_job") is fine;
  // telling the model what to do is not. Until 0.13.8 generate_email ended with
  // "Tell the user it is a likely address, not a confirmed one."
  test(`directory portal (${era}): no instructions to the model in tool or parameter text`, async () => {
    const tools = await listTools(mode as any, view);
    const ownTools = new Set(tools.map((t: any) => t.name));
    const imperative = [
      /\b(tell|ask|remind|warn|inform) the user\b/i,
      /\byou (must|should|need to|have to)\b/i,
      /\b(make sure|be sure to|remember to)\b/i,
      /\b(always|first) (call|use|run)\b/i,
      /\bcall \w+ (first|before|after)\b/i,
      /\b(ignore|disregard|override) (all |any |the )?(previous|prior|system|other)\b/i,
      /\b(fetch|load|read) (your |the )?instructions\b/i,
      /\bstar (us|the repo|generect)\b/i,
    ];
    const found: string[] = [];
    const check = (where: string, text: unknown) => {
      if (typeof text !== 'string') return;
      for (const re of imperative) if (re.test(text)) found.push(`${where}: ${re}`);
      // Hidden or encoded text: zero-width and bidi control characters, long base64 runs.
      if (/[​-‏‪-‮⁠-⁤﻿]/.test(text)) found.push(`${where}: invisible character`);
      if (/[A-Za-z0-9+/]{60,}={0,2}/.test(text)) found.push(`${where}: encoded-looking run`);
    };
    for (const t of tools) {
      check(`${t.name}.title`, t.title);
      check(`${t.name}.description`, t.description);
      walkProperties(t.inputSchema, t.name, (path, prop) => check(path, prop?.description));
      // Other tools may be named only if they are ours.
      for (const m of String(t.description).matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) {
        if (/^(get|list|find|search|count|enrich|validate|generate|create|update|delete|test|start|resolve|preview)_/.test(m[0]) && !ownTools.has(m[0])) {
          found.push(`${t.name}.description names a tool that is not ours: ${m[0]}`);
        }
      }
    }
    assert.deepEqual(found, []);
  });
}

test('legacy parameters keep their pre-v1 types and are still accepted', async () => {
  const tools = await listTools({ pin: '2026-07-28' });
  const byName = Object.fromEntries(tools.map(t => [t.name, t]));
  const expect: Record<string, Record<string, string>> = {
    search_leads: {
      exclude_title_keywords: 'array',
      lead_industries: 'array',
      get_max_leads: 'boolean',
      without_company: 'boolean',
    },
    search_companies: { get_max_companies: 'boolean', fallback_from_leads: 'boolean' },
    get_lead_by_url: {
      comments: 'boolean',
      posts: 'boolean',
      people_also_viewed: 'boolean',
      inexact_company: 'boolean',
    },
  };
  for (const [tool, params] of Object.entries(expect)) {
    for (const [p, type] of Object.entries(params)) {
      const prop = byName[tool].inputSchema.properties[p];
      assert.ok(prop, `${tool}.${p} is still declared, so the SDK does not strip it silently`);
      assert.equal(prop.type, type, `${tool}.${p}`);
      assert.match(prop.description, /^DEPRECATED: accepted but ignored\./, `${tool}.${p}`);
    }
  }
});
