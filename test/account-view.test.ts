import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createApp } from '../src/app.ts';
import { createMcpServer } from '../src/mcp-server.ts';
import { resetPriceBookCache } from '../src/pricing.ts';
import { TOOL_ORDER } from '../src/tool-meta.ts';
import {
  PEOPLE_TOOLS,
  PEOPLE_PROMPTS,
  LEADS_OFF_MESSAGE,
  createAccountAccess,
  leadsOffFromMe,
  resetAccountAccessCache,
} from '../src/access.ts';
import { narrowToolsForLeadsOff } from '../src/account-view.ts';
import { LISTED_TOOLS } from './helpers.ts';

// PRO-2526: since 19.12.2026 an account outside the paid-2026-11 freeze gets no
// people data (api_parser PRO-2499). An MCP host cannot grey a tool out, so the
// server asks GET /api/auth/users/me/ (free) once per credential and lists the
// people tools only to an account that has them. Three cases, on the production
// Express app in both protocol eras, and on a stdio-style server with the key
// from the environment:
//   leads_off true  -> no people tools, generate_email by name and domain only, bulk jobs for emails and companies;
//   leads_off false -> all of them;
//   users/me fails  -> all of them (the API still refuses people calls with 403 leads_off).

const ME: Record<string, { status: number; body?: unknown; throws?: boolean }> = {
  covered: { status: 200, body: { id: 1, email: 'new@covered.test', leads_off: true } },
  open: { status: 200, body: { id: 2, email: 'old@client.test', leads_off: false } },
  // The API leaves the key out while its flag (pro-2499) is off.
  flagoff: { status: 200, body: { id: 3, email: 'any@one.test' } },
  broken: { status: 500, body: { detail: 'boom' } },
  down: { status: 0, throws: true },
};

const seen: Array<{ url: string; authorization: string | null }> = [];

const LEADS_OFF_403 = {
  status: 'error',
  status_code: 403,
  detail: LEADS_OFF_MESSAGE,
  code: 'leads_off',
  message: LEADS_OFF_MESSAGE,
};

function kindOf(authorization: string | null): keyof typeof ME {
  const key = (authorization ?? '').replace(/^Token /, '');
  return (Object.keys(ME).find(k => key.startsWith(k)) as keyof typeof ME) ?? 'open';
}

const api = (async (url: string, init: any = {}) => {
  const authorization = new Headers(init.headers ?? {}).get('authorization');
  seen.push({ url: String(url), authorization });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (/\/api\/auth\/users\/me\/$/.test(String(url))) {
    const me = ME[kindOf(authorization)];
    if (me.throws) throw new TypeError('fetch failed');
    return json(me.status, me.body);
  }
  if (/tiers\/my-tier/.test(String(url))) return json(200, { current_tier: { name: '3', service_prices: {} } });
  // The API refuses people data to a covered account, whatever the MCP lists.
  if (kindOf(authorization) === 'covered' && /search\/database\/leads|\/email\/find\//.test(String(url))) {
    const body = init.body ? JSON.parse(init.body) : {};
    if (/leads/.test(String(url)) || body.lead_id || body.linkedin_url) return json(403, LEADS_OFF_403);
  }
  if (/search\/database\/companies\/$/.test(String(url)))
    return json(200, {
      data: { companies: [{ id: 'c1', name: 'Acme', industry: 'Software Development' }], results_count: 1 },
      meta: { amount_charged: 0, free_tier: { rows_left_today: 99 } },
    });
  return json(200, { data: { results_count: 42, email: 'a@b.test' }, meta: { amount_charged: 0 } });
}) as unknown as typeof fetch;

let server: Server;
let base: string;

before(async () => {
  server = createApp(api).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>(r => server.close(() => r())));

beforeEach(() => {
  resetPriceBookCache();
  resetAccountAccessCache();
  seen.length = 0;
});

async function connect(mode: 'legacy' | { pin: string }, key: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  const client = new Client({ name: 'account-view-test', version: '0' }, { versionNegotiation: { mode } });
  await client.connect(transport);
  return client;
}

const PEOPLE = [...PEOPLE_TOOLS];
const meCalls = () => seen.filter(s => /\/api\/auth\/users\/me\/$/.test(s.url));

/** Every description and title inside a JSON schema, with its path. */
function schemaTexts(node: unknown, path = ''): Array<[string, string]> {
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]): Array<[string, string]> =>
    (k === 'description' || k === 'title') && typeof v === 'string' ? [[`${path}.${k}`, v]] : schemaTexts(v, `${path}.${k}`),
  );
}

const PEOPLE_PRICES = ['preview_usd_per_row'];

for (const [era, mode] of [
  ['2025-11-25', 'legacy'],
  ['2026-07-28', { pin: '2026-07-28' }],
] as const) {
  test(`${era}: leads_off true lists no people tools and narrows the shared ones`, async () => {
    const client = await connect(mode as any, `covered-${era}`);
    try {
      const { tools } = await client.listTools();
      const names = tools.map(t => t.name);
      assert.equal(names.length, LISTED_TOOLS.length - PEOPLE_TOOLS.size, JSON.stringify(names));
      for (const p of PEOPLE) assert.ok(!names.includes(p), `${p} must not be listed`);
      for (const kept of ['count_companies', 'search_companies', 'enrich_company', 'generate_email', 'validate_email'])
        assert.ok(names.includes(kept), `${kept} stays`);
      // still in the registration order
      assert.deepEqual(names, TOOL_ORDER.filter(n => names.includes(n)));

      const byName = Object.fromEntries(tools.map(t => [t.name, t as any]));
      const ge = byName.generate_email.inputSchema.properties;
      assert.equal(ge.lead_id, undefined);
      assert.equal(ge.linkedin_url, undefined);
      assert.ok(ge.first_name && ge.last_name && ge.domain);
      assert.deepEqual(Object.keys(ge.candidates.items.properties).sort(), [
        'domain',
        'first_name',
        'last_name',
        'middle_name',
      ]);
      assert.doesNotMatch(byName.generate_email.description, /lead_id|LinkedIn/);
      assert.match(byName.generate_email.description, /first name, last name and company domain/);

      const bulk = byName.start_bulk_job;
      assert.deepEqual(bulk.inputSchema.properties.job_type.enum, ['email_find', 'enrich_companies']);
      assert.doesNotMatch(
        `${bulk.description} ${bulk.inputSchema.properties.items.description}`,
        /phone|lead_id|people/i,
      );
      assert.deepEqual(byName.get_bulk_job.inputSchema.properties.job_type.enum, ['email_find', 'enrich_companies']);
      assert.deepEqual(byName.create_webhook.inputSchema.properties.events.items.enum, [
        'email.find.bulk.completed',
        'enrich.company.bulk.completed',
      ]);

      // No listed text, tool or parameter, names a tool this account does not see.
      const listed = new Set(names);
      for (const t of tools as any[]) {
        const texts: Array<[string, string]> = [
          ['description', String(t.description)],
          ...schemaTexts(t.inputSchema, 'input'),
          ...schemaTexts(t.outputSchema, 'output'),
        ];
        for (const [where, text] of texts) {
          for (const m of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) {
            if (TOOL_ORDER.includes(m[0]))
              assert.ok(listed.has(m[0]), `${t.name} ${where} names ${m[0]}, which is not listed`);
          }
          assert.doesNotMatch(text, /lead-side/, `${t.name} ${where} points to a people field`);
        }
      }

      const prompts = (await client.listPrompts()).prompts.map(p => p.name);
      for (const p of PEOPLE_PROMPTS) assert.ok(!prompts.includes(p), `${p} must not be listed`);
      assert.ok(prompts.includes('spend_report'));

      // A hidden tool is still answered: by the API's refusal, in plain words, not a bare 403.
      const r: any = await client.callTool({ name: 'count_leads', arguments: { job_titles: ['CEO'] } });
      assert.equal(r.isError, true);
      const out = JSON.parse(r.content[0].text);
      assert.equal(out.status, 403);
      assert.equal(out.code, 'leads_off');
      assert.equal(out.message, LEADS_OFF_MESSAGE);
      // the search it names is the one listed to the account, whichever that is (PVP-96)
      assert.match(out.next_step, /search companies and count them/);
      assert.match(out.next_step, /generate_email from first_name, last_name and the company domain/);
      assert.equal(out.cost.amount_charged_usd, 0);

      // Company results say there is no people data, so the view offers no people search.
      // The client validates the result against the published outputSchema.
      const companies: any = await client.callTool({
        name: 'search_companies',
        arguments: { industries: ['Software Development'], detail: 'thin' },
      });
      assert.equal(companies.isError, undefined);
      assert.equal(companies.structuredContent.people_data, false);

      // The price of the next step after a company count: company rows and emails, no people prices.
      const count: any = await client.callTool({
        name: 'count_companies',
        arguments: { industries: ['Software Development'] },
      });
      assert.equal(count.isError, undefined);
      const estimate = count.structuredContent.next_step_estimate;
      assert.equal(typeof estimate.search_usd_per_row, 'number');
      assert.equal(typeof estimate.email_usd_per_valid_email, 'number');
      for (const k of PEOPLE_PRICES) assert.equal(estimate[k], undefined, `${k} is not quoted`);
      assert.doesNotMatch(JSON.stringify(count.structuredContent), /preview|phone/i);

      // The caller's own key asked users/me, once for the two lists and both company calls.
      assert.equal(meCalls().length, 1);
      assert.equal(meCalls()[0].authorization, `Token covered-${era}`);
    } finally {
      await client.close();
    }
  });

  test(`${era}: leads_off false lists every tool, generate_email with lead_id`, async () => {
    const client = await connect(mode as any, `open-${era}`);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, LISTED_TOOLS.length);
      const ge: any = tools.find(t => t.name === 'generate_email');
      assert.ok(ge.inputSchema.properties.lead_id && ge.inputSchema.properties.linkedin_url);
      const bulk: any = tools.find(t => t.name === 'start_bulk_job');
      assert.deepEqual(bulk.inputSchema.properties.job_type.enum, [
        'email_find',
        'enrich_leads',
        'enrich_companies',
      ]);
      const prompts = (await client.listPrompts()).prompts.map(p => p.name);
      for (const p of PEOPLE_PROMPTS) assert.ok(prompts.includes(p));
      const companies: any = await client.callTool({
        name: 'search_companies',
        arguments: { industries: ['Software Development'], detail: 'thin' },
      });
      assert.equal(companies.structuredContent.people_data, undefined, 'only a known "no" is reported');
      const count: any = await client.callTool({
        name: 'count_companies',
        arguments: { industries: ['Software Development'] },
      });
      for (const k of PEOPLE_PRICES) assert.equal(typeof count.structuredContent.next_step_estimate[k], 'number');
      assert.equal(meCalls().length, 1);
    } finally {
      await client.close();
    }
  });

  test(`${era}: company tools ask users/me themselves once the cached answer is gone`, async () => {
    const client = await connect(mode as any, `covered-cold-${era}`);
    try {
      await client.listTools();
      assert.equal(meCalls().length, 1);
      resetAccountAccessCache(); // as after the 5-minute cache, in a long session
      const count: any = await client.callTool({
        name: 'count_companies',
        arguments: { industries: ['Software Development'] },
      });
      for (const k of PEOPLE_PRICES) assert.equal(count.structuredContent.next_step_estimate[k], undefined);
      const companies: any = await client.callTool({
        name: 'search_companies',
        arguments: { industries: ['Software Development'], detail: 'thin' },
      });
      assert.equal(companies.structuredContent.people_data, false);
      const company: any = await client.callTool({ name: 'enrich_company', arguments: { domain: 'acme.test' } });
      assert.equal(company.structuredContent.people_data, false);
      assert.equal(meCalls().length, 2, 'one new lookup, then the cache');
    } finally {
      await client.close();
    }
  });

  for (const kind of ['broken', 'down', 'flagoff'] as const) {
    test(`${era}: users/me ${kind === 'flagoff' ? 'without leads_off (flag off)' : kind === 'broken' ? 'answering 500' : 'unreachable'} lists every tool`, async () => {
      const client = await connect(mode as any, `${kind}-${era}`);
      try {
        assert.equal((await client.listTools()).tools.length, LISTED_TOOLS.length);
        const count: any = await client.callTool({
          name: 'count_companies',
          arguments: { industries: ['Software Development'] },
        });
        for (const k of PEOPLE_PRICES) assert.equal(typeof count.structuredContent.next_step_estimate[k], 'number');
        assert.equal(meCalls().length, 1, 'a failed answer is kept too (30 seconds), not asked again per call');
      } finally {
        await client.close();
      }
    });
  }
}

test('stdio: the key from the environment decides the list', async () => {
  for (const [key, expected] of [
    ['covered-stdio', LISTED_TOOLS.length - PEOPLE_TOOLS.size],
    ['open-stdio', LISTED_TOOLS.length],
    ['broken-stdio', LISTED_TOOLS.length],
  ] as const) {
    resetAccountAccessCache();
    seen.length = 0;
    const server = createMcpServer(api, 'https://api.test', `Token ${key}`);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'stdio-view-test', version: '0' });
    await client.connect(b);
    try {
      assert.equal((await client.listTools()).tools.length, expected, key);
      assert.equal(meCalls()[0]?.authorization, `Token ${key}`);
    } finally {
      await client.close();
    }
  }
});

test('generate_email: a lead_id on a covered account is refused with a next step, name and domain still work', async () => {
  const server = createMcpServer(api, 'https://api.test', 'Token covered-email');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'email-test', version: '0' });
  await client.connect(b);
  try {
    const r: any = await client.callTool({
      name: 'generate_email',
      arguments: {
        candidates: [{ lead_id: '123' }, { first_name: 'Ada', last_name: 'Lovelace', domain: 'example.com' }],
      },
    });
    // A successful result, validated by the client against the published outputSchema.
    assert.equal(r.isError, undefined);
    const out = r.structuredContent;
    assert.equal(out.refused_people_data, 1);
    assert.match(out.next_step, /\{first_name, last_name, domain\}/);
    const [refused, found] = out.results;
    assert.equal(refused.status, 403);
    assert.equal(refused.reason, 'leads_off');
    assert.equal(refused.message, LEADS_OFF_MESSAGE);
    assert.equal(found.email, 'a@b.test');
  } finally {
    await client.close();
  }
});

test('users/me answers are cached per credential for 5 minutes, failures for 30 seconds', async () => {
  let t = 1_000_000;
  let calls = 0;
  let status = 200;
  const fetcher = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ id: 1, email: 'x@y.test', leads_off: true }), { status });
  }) as unknown as typeof fetch;
  const access = createAccountAccess(fetcher, 'https://api.cache.test', { now: () => t });
  assert.equal(await access.leadsOff('Token a'), true);
  assert.equal(await access.leadsOff('Token a'), true);
  assert.equal(calls, 1, 'second answer from the cache');
  assert.equal(access.peek('Token a'), true);
  assert.equal(access.peek('Token b'), null, 'peek never asks the API');
  assert.equal(calls, 1);
  t += 5 * 60 * 1000 + 1;
  assert.equal(access.peek('Token a'), null, 'stale after 5 minutes');
  status = 500;
  assert.equal(await access.leadsOff('Token a'), null);
  assert.equal(calls, 2);
  assert.equal(await access.leadsOff('Token a'), null);
  assert.equal(calls, 2, 'a failure is remembered too');
  t += 31 * 1000;
  status = 200;
  assert.equal(await access.leadsOff('Token a'), true);
  assert.equal(calls, 3, 'and asked again after 30 seconds');
  // concurrent lists share one lookup
  const [x, y] = await Promise.all([access.leadsOff('Token c'), access.leadsOff('Token c')]);
  assert.equal(x, true);
  assert.equal(y, true);
  assert.equal(calls, 4);
  assert.equal(await access.leadsOff(''), null, 'no credential, no question');
});

test('leadsOffFromMe reads the flag, and only a real users/me answer', () => {
  assert.equal(leadsOffFromMe({ id: 1, email: 'a@b', leads_off: true }), true);
  assert.equal(leadsOffFromMe({ id: 1, email: 'a@b', leads_off: false }), false);
  assert.equal(leadsOffFromMe({ id: 1, email: 'a@b' }), false, 'flag off: nobody is covered');
  assert.equal(leadsOffFromMe({ data: { leads_off: true } }), true);
  assert.equal(leadsOffFromMe({ detail: 'Invalid token.' }), null);
  assert.equal(leadsOffFromMe('nope'), null);
  assert.equal(leadsOffFromMe({ id: 1, leads_off: 'yes' }), null);
});

test('narrowToolsForLeadsOff leaves the full list untouched', () => {
  const full = [
    { name: 'search_leads', description: 'x', inputSchema: { type: 'object', properties: {} } },
    {
      name: 'generate_email',
      description: 'with lead_id',
      inputSchema: { type: 'object', properties: { lead_id: { type: 'string' }, first_name: { type: 'string' } } },
    },
  ];
  const snapshot = structuredClone(full);
  const narrowed = narrowToolsForLeadsOff(full);
  assert.deepEqual(full, snapshot, 'the SDK list is not mutated');
  assert.deepEqual(
    narrowed.map(t => t.name),
    ['generate_email'],
  );
  assert.match(narrowed[0].description, /first name, last name and company domain/);
  assert.equal(narrowed[0].inputSchema.properties.lead_id, undefined);
});
