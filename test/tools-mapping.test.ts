import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { registerTools } from '../src/tools.ts';
import { registerResources } from '../src/resources.ts';
import { createMcpServer } from '../src/mcp-server.ts';
import { ctxWith } from './helpers-ctx.ts';
import { resetPriceBookCache, listPrice, type Operation } from '../src/pricing.ts';
import { TOOL_META, TOOL_ORDER } from '../src/tool-meta.ts';
import { DESCRIPTION_SEARCH_ACCESS_PATH } from '../src/access.ts';

// A client checks every successful result against the JSON Schema that tools/list publishes, and
// that schema has additionalProperties: false on every object, nested ones included. A key the
// schema does not list is a protocol error in Claude, and on a paid call the API has already
// charged. z.strictObject(shape) is strict at the top level only, so it let a stray key inside `cost`
// through (PRO-2027's not_billed_probably_valid, found on 03.12). This checks the way the SDK
// client does: the published schema, the client's own validator.
let publishedOutputSchemas: Promise<Map<string, any>> | undefined;
async function clientRejects(name: string, structuredContent: unknown): Promise<string | null> {
  publishedOutputSchemas ??= (async () => {
    // An account that has everything: the people data (users/me fails, so the list stays whole)
    // and the company search by description.
    const api = (async (url: string) =>
      String(url).endsWith(DESCRIPTION_SEARCH_ACCESS_PATH)
        ? new Response('{"data": {"available": true}}')
        : new Response('{}', { status: 500 })) as unknown as typeof fetch;
    const server = createMcpServer(api, 'https://api.example.test', 'k');
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'output-schema-test', version: '0' });
    await client.connect(b);
    const { tools } = await client.listTools();
    await client.close();
    return new Map(tools.map(t => [t.name, t.outputSchema]));
  })();
  const schema = (await publishedOutputSchemas).get(name);
  assert.ok(schema, `${name} publishes no outputSchema`);
  const verdict = new AjvJsonSchemaValidator().getValidator(schema)(structuredContent);
  return verdict.valid ? null : (verdict.errorMessage ?? 'does not match');
}

// Register the tools against a fake McpServer that captures handlers, and a fake
// fetcher driven by URL matchers. This exercises the real args -> Generect-API
// mapping (URL, body shape, mode routing, cost reporting) end to end.
// `respond` (optional) answers per request body — for a server that treats the
// same URL differently depending on what was sent.
type Route = { match: RegExp; status?: number; body?: any; respond?: (body: any) => { status?: number; body: any } };

const TIER = {
  current_tier: {
    name: '3',
    service_prices: {
      api_cached: 0.01,
      api_realtime: 0.04,
      api_preview: 0.002,
      api_email_finder: 0.02,
      api_email_validation: 0.005,
      phones: 0.4,
    },
  },
};

function harness(routes: Route[]) {
  resetPriceBookCache();
  const calls: Array<{ url: string; method: string; body: any; headers: Record<string, string> }> = [];
  const fetcher = async (url: string, init: any = {}) => {
    let body: any = null;
    try {
      body = init.body ? JSON.parse(init.body) : null;
    } catch {
      body = init.body;
    }
    calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers ?? {} });
    const route = routes.find(r => r.match.test(url));
    const answer = route?.respond ? route.respond(body) : null;
    const payload = answer ? answer.body : route ? route.body : { data: {}, meta: { amount_charged: 0 } };
    return new Response(JSON.stringify(payload), {
      status: answer?.status ?? route?.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const tools: Record<string, Function> = {};
  const server: any = { registerTool: (name: string, _c: any, handler: Function) => (tools[name] = handler) };
  registerTools(server, fetcher as any, 'https://api.test', '');
  return { tools, calls };
}

const EXTRA = ctxWith('Token test-key');
const TIER_ROUTE: Route = { match: /tiers\/my-tier/, body: TIER };
const out = (r: any) => r.structuredContent;

const UNSUPPORTED = (field: string) => ({
  status: 400,
  body: {
    status: 'error',
    status_code: 400,
    detail: { [field]: `\`${field}\` filter is not supported in database mode for leads. Use realtime endpoint.` },
  },
});

// ---------------------------------------------------------------------------
// Free pre-flight
// ---------------------------------------------------------------------------

test('count_leads: uses the FREE database count endpoint and reports zero cost', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 1240 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'], locations: ['Germany'] }, EXTRA));
  const call = calls.find(c => /count/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/search/database/leads/count/');
  assert.deepEqual(call.body, { job_titles: ['CEO'], locations: ['Germany'] });
  assert.equal(r.results_count, 1240);
  assert.equal(r.mode, 'database');
  assert.equal(r.cost.amount_charged_usd, 0);
});

test('count_leads: quotes the next step at the ACCOUNT tier price, not the list price', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 300 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.equal(r.next_step_estimate.search_usd_per_row, 0.01, 'api_cached from the tier endpoint');
  assert.equal(r.next_step_estimate.search_cost_for['25_rows'], 0.25);
  assert.equal(r.next_step_estimate.all_matches_would_cost_usd, 3);
  assert.match(r.next_step_estimate.priced_at, /account tier 3/);
});

// PRO-2340: the API's own reason for a short or empty list reaches the caller, in a field that every client's schema
// already has.
const REGION_NOTICE = {
  code: 'location_is_a_region',
  location: 'Exampletown metroplex, Texas, United States',
  cities: ['Exampletown, Texas, United States', 'Sampleville, Texas, United States'],
  message: 'Exampletown metroplex, Texas, United States is a region. Search Exampletown instead.',
};
const REGION_TEXT = `${REGION_NOTICE.message} Location names to use: Exampletown, Texas, United States; Sampleville, Texas, United States.`;
const LEGAL_NOTICE = { code: 'california_hidden', count: null, message: 'People in California are not shown.' };
const FREE = { amount_charged: 0 };
const NOTICE_CASES: Array<[string, object, RegExp, any, 'advice' | 'note']> = [
  ['count_leads', {}, /database\/leads\/count/, { results_count: 0 }, 'advice'],
  ['count_leads', { mode: 'realtime' }, /realtime\/leads\/count/, { results_count: 0 }, 'advice'],
  ['count_companies', {}, /database\/companies\/count/, { results_count: 0 }, 'advice'],
  ['count_companies', { mode: 'realtime' }, /realtime\/companies\/count/, { results_count: 0 }, 'advice'],
  ['search_leads', {}, /database\/leads\/$/, { leads: [], results_count: 0 }, 'note'],
  ['search_companies', {}, /database\/companies\/$/, { companies: [], results_count: 0 }, 'note'],
  ['preview_leads', {}, /preview\/leads\/$/, { leads: [] }, 'note'],
  ['preview_leads', { count_only: true }, /preview\/leads\/count/, { count: 0 }, 'note'],
];
for (const [tool, args, match, data, field] of NOTICE_CASES) {
  test(`${tool} ${JSON.stringify(args)}: the API's reason is in ${field}, and nothing else changes`, async () => {
    const run = async (notices: object) => {
      const { tools } = harness([TIER_ROUTE, { match, body: { data, meta: FREE, ...notices } }]);
      const answer = out(await tools[tool]({ locations: [REGION_NOTICE.location], ...args }, EXTRA));
      assert.equal(await clientRejects(tool, answer), null, `${tool} does not match its outputSchema`);
      return answer;
    };
    const told = await run({ search_notices: [REGION_NOTICE], legal_notices: [LEGAL_NOTICE] });
    const plain = await run({});
    assert.ok(told[field].endsWith(`${LEGAL_NOTICE.message} ${REGION_TEXT}`), told[field]);
    assert.deepEqual({ ...told, [field]: null }, { ...plain, [field]: null });
    assert.deepEqual(await run({ search_notices: [], legal_notices: [null, { code: 'x' }] }), plain);
  });
}

test('count_leads: a reason stands beside a count above zero too, and the general advice only at an unexplained zero', async () => {
  const advice = async (count: number, notices: object) => {
    const body = { data: { results_count: count }, meta: FREE, ...notices };
    const { tools } = harness([TIER_ROUTE, { match: /database\/leads\/count/, body }]);
    return out(await tools.count_leads({ job_titles: ['CEO'] }, EXTRA)).advice;
  };
  assert.equal(await advice(7, { legal_notices: [LEGAL_NOTICE] }), LEGAL_NOTICE.message);
  assert.equal(await advice(7, {}), undefined);
  assert.equal(await advice(0, { search_notices: [REGION_NOTICE] }), `Zero matches. ${REGION_TEXT}`);
  assert.match(await advice(0, {}), /Loosen a filter/);
});

test('preview_leads: the trimmed-rows note and the reason share one line', async () => {
  const leads = [{ id: 'a' }, { id: 'b' }];
  const body = { data: { leads }, meta: FREE, legal_notices: [LEGAL_NOTICE] };
  const { tools } = harness([TIER_ROUTE, { match: /preview\/leads\/$/, body }]);
  const r = out(await tools.preview_leads({ job_titles: ['CEO'], limit_by: 1 }, EXTRA));
  assert.equal(r.note, `Extra rows were trimmed locally. ${LEGAL_NOTICE.message}`);
});

test('count_leads: a realtime-only filter never triggers a paid count implicitly', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, ...UNSUPPORTED('keywords') },
    { match: /search\/realtime\/leads\/count/, body: { data: { results_count: 5 }, meta: { amount_charged: 0.02 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'], keywords: ['fintech'] }, EXTRA));
  assert.deepEqual(r.needs_realtime, ['keywords']);
  assert.equal(r.results_count, null);
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.ok(!calls.some(c => /realtime/.test(c.url)), 'must NOT spend on a live count without being asked');
});

test('count_leads: mode realtime is honoured when asked for explicitly', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/realtime\/leads\/count/, body: { data: { results_count: 77 }, meta: { amount_charged: 0.02 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'], mode: 'realtime' }, EXTRA));
  assert.equal(r.results_count, 77);
  assert.equal(r.cost.amount_charged_usd, 0.02);
  assert.ok(!calls.some(c => /database/.test(c.url)));
});

test('count_leads: company_filters switch to the two-level company-leads count', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/company-leads\/count/,
      body: { data: { results_count: 42 }, meta: { amount_charged: 0 } },
    },
  ]);
  await tools.count_leads({ job_titles: ['CEO'], company_filters: { industries: ['Software Development'] } }, EXTRA);
  const call = calls.find(c => /count/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/search/database/company-leads/count/');
  assert.deepEqual(call.body, {
    company_search_criteria: { industries: ['Software Development'] },
    lead_search_criteria: { job_titles: ['CEO'] },
  });
});

test('count_leads: zero matches carry an explicit "do not run a paid search" instruction', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 0 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['Nobody'] }, EXTRA));
  assert.match(r.advice, /Do NOT run a paid search/);
});

// ---------------------------------------------------------------------------
// Paid search
// ---------------------------------------------------------------------------

const LEAD_ROW = {
  id: 'ACwAAA1',
  full_name: 'Jordan Ellis',
  first_name: 'Jordan',
  last_name: 'Ellis',
  job_title: 'CEO',
  company_name: 'Stripe',
  company_website: 'http://www.stripe.com/',
  industry: 'Software Development',
  location: 'Berlin',
  linkedin_url: 'https://linkedin.com/in/jordan',
  skills: ['a', 'b'],
};

test('search_leads: cheap database endpoint, default row cap, compact projection keeps id + domain', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      body: { data: { leads: [LEAD_ROW], results_count: 900 }, meta: { amount_charged: 0.01 } },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], locations: ['Germany'] }, EXTRA));
  const call = calls.find(c => /search/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/search/database/leads/');
  assert.equal(call.body.limit_by, 25, 'unbounded pulls are never sent to a per-row billed endpoint');
  assert.equal(r.mode, 'database');
  assert.equal(r.cost.amount_charged_usd, 0.01);
  assert.deepEqual(r.leads[0], {
    id: 'ACwAAA1',
    full_name: 'Jordan Ellis',
    first_name: 'Jordan',
    last_name: 'Ellis',
    job_title: 'CEO',
    company_name: 'Stripe',
    company_domain: 'stripe.com',
    industry: 'Software Development',
    location: 'Berlin',
    linkedin_url: 'https://linkedin.com/in/jordan',
  });
});

test('search_leads: limit alias maps to limit_by and is clamped to the max', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database/, body: { data: { leads: [] }, meta: {} } },
  ]);
  await tools.search_leads({ job_titles: ['CEO'], limit: 5000 }, EXTRA);
  assert.equal(calls.find(c => /search/.test(c.url))!.body.limit_by, 100);
  assert.ok(!('limit' in calls.find(c => /search/.test(c.url))!.body), 'control alias is not forwarded raw');
});

test('search_leads: auto mode escalates to realtime only when the API says the filter needs it', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, ...UNSUPPORTED('changed_jobs') },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], changed_jobs: true }, EXTRA));
  assert.equal(r.mode, 'realtime');
  assert.deepEqual(r.escalated_to_realtime_because, ['changed_jobs']);
  assert.equal(r.cost.amount_charged_usd, 0.04);
  assert.equal(calls.filter(c => /search/.test(c.url)).length, 2, 'cheap attempt first, then live');
});

test('search_leads: an explicit database request is never upgraded to the pricier endpoint', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, ...UNSUPPORTED('keywords') },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'], keywords: ['ai'], mode: 'database' }, EXTRA);
  assert.equal(r.isError, true);
  assert.ok(!calls.some(c => /realtime/.test(c.url)), 'no silent upgrade');
});

test('search_leads: a non-filter error is not mistaken for a mode problem', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      status: 400,
      body: { status: 'error', status_code: 400, detail: 'Insufficient funds in the account.' },
    },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'] }, EXTRA);
  assert.equal(r.isError, true);
  assert.match(out(r).next_step, /out of credits/);
  assert.ok(!calls.some(c => /realtime/.test(c.url)), 'never retry a funding error on a pricier endpoint');
});

test('search_companies: compact projection exposes the domain used by the email finder', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/companies\//,
      body: {
        data: {
          companies: [
            {
              id: '1035',
              name: 'Marsig',
              website: 'http://www.marsig.com',
              domain: 'marsig.com',
              industry: 'Software Development',
              headcount_range: '11-50',
              headcount_exact: 12,
              location: 'Germany',
              linkedin_link: 'https://linkedin.com/company/marsig',
              description: 'x',
            },
          ],
          results_count: 3,
        },
        meta: { amount_charged: 0.01 },
      },
    },
  ]);
  const r = out(await tools.search_companies({ industries: ['Software Development'] }, EXTRA));
  assert.equal(r.companies[0].domain, 'marsig.com');
  assert.equal(r.companies[0].id, '1035');
  assert.equal(r.cost.amount_charged_usd, 0.01);
});

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

test('preview_leads: limit_by is nested inside lead_search_criteria (top level is ignored by the API)', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /preview\/leads/, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.002 } } },
  ]);
  await tools.preview_leads({ job_titles: ['CEO'], limit_by: 5 }, EXTRA);
  const call = calls.find(c => /preview/.test(c.url))!;
  assert.deepEqual(call.body, { lead_search_criteria: { job_titles: ['CEO'], limit_by: 5 } });
});

test('preview_leads: rows the API returns beyond the cap are trimmed and flagged', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ ...LEAD_ROW, id: `id-${i}` }));
  const { tools } = harness([
    TIER_ROUTE,
    { match: /preview\/leads/, body: { data: { leads: many }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.preview_leads({ job_titles: ['CEO'], limit_by: 5 }, EXTRA));
  assert.equal(r.returned, 5);
  assert.equal(r.api_returned_more_than_requested, 100);
});

// ---------------------------------------------------------------------------
// Contact data
// ---------------------------------------------------------------------------

test('generate_email: single lookup by lead_id and cost is summed from the API receipt', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\//, body: { data: { email: 'a@b.com', status: 'valid' }, meta: { amount_charged: 0.02 } } },
  ]);
  const r = out(await tools.generate_email({ lead_id: 'ACwAAA1' }, EXTRA));
  assert.deepEqual(calls.find(c => /email\/find/.test(c.url))!.body, { lead_id: 'ACwAAA1' });
  assert.equal(r.cost.amount_charged_usd, 0.02);
  assert.equal(r.results[0].email, 'a@b.com');
});

test('generate_email: a "Probably valid" address is passed through, free, and the receipt says why (PRO-2027)', async () => {
  const fetcher = async (url: string, init: any = {}) => {
    if (/tiers/.test(url)) return new Response(JSON.stringify(TIER), { status: 200 });
    const body =
      JSON.parse(init.body).lead_id === 'a'
        ? {
            data: { valid_email: 'a@b.com', exist: 'yes', email_status: 'catchall_unverified' },
            meta: { amount_charged: 0 },
          }
        : { data: { valid_email: 'c@d.com', exist: 'yes', email_status: 'verified' }, meta: { amount_charged: 0.02 } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  resetPriceBookCache();
  const tools: Record<string, Function> = {};
  const server: any = { registerTool: (name: string, _c: any, h: Function) => (tools[name] = h) };
  registerTools(server, fetcher as any, 'https://api.test', '');
  const r = out(await tools.generate_email({ candidates: [{ lead_id: 'a' }, { lead_id: 'b' }] }, EXTRA));
  assert.equal(r.cost.amount_charged_usd, 0.02);
  assert.equal(r.cost.not_billed_probably_valid, 1);
  assert.match(r.cost.billed, /Probably valid/);
  assert.equal(r.results[0].email_status, 'catchall_unverified');
  assert.equal(r.results[0].amount_charged_usd, 0);
});

test('generate_email: without email_status from the API the receipt keeps the old rule (PRO-2027 not on)', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /email\/find\//,
      body: { data: { valid_email: 'a@b.com', exist: 'yes' }, meta: { amount_charged: 0.02 } },
    },
  ]);
  const r = out(await tools.generate_email({ lead_id: 'ACwAAA1' }, EXTRA));
  assert.equal(r.cost.billed, 'per valid email found (a miss is free)');
  assert.equal('not_billed_probably_valid' in r.cost, false);
});

test('generate_email: name+domain form is accepted and middle_name is forwarded', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\//, body: { data: { email: 'j@stripe.com' }, meta: { amount_charged: 0.02 } } },
  ]);
  await tools.generate_email(
    { first_name: 'Jordan', last_name: 'Ellis', domain: 'stripe.com', middle_name: 'Q' },
    EXTRA,
  );
  assert.deepEqual(calls.find(c => /email\/find/.test(c.url))!.body, {
    first_name: 'Jordan',
    last_name: 'Ellis',
    domain: 'stripe.com',
    middle_name: 'Q',
  });
});

test('generate_email: a large batch goes to the async bulk endpoint instead of N live calls', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk\//, body: { data: null, meta: { job_id: 'job-1', status: 'pending' } } },
  ]);
  const candidates = Array.from({ length: 12 }, (_, i) => ({ lead_id: `id-${i}` }));
  const r = out(await tools.generate_email({ candidates }, EXTRA));
  assert.equal(r.mode, 'bulk');
  assert.equal(r.submitted, 12);
  assert.equal(calls.filter(c => /email\/find/.test(c.url)).length, 1, 'one bulk submit, not twelve lookups');
  assert.equal(calls.find(c => /bulk/.test(c.url))!.body.leads.length, 12);
});

test('generate_email: one failed candidate does not lose the successful ones', async () => {
  let n = 0;
  const fetcher = async (url: string, init: any = {}) => {
    if (/tiers/.test(url)) return new Response(JSON.stringify(TIER), { status: 200 });
    n += 1;
    if (n === 1) return new Response(JSON.stringify({ detail: 'boom' }), { status: 500 });
    return new Response(JSON.stringify({ data: { email: 'ok@b.com' }, meta: { amount_charged: 0.02 } }), {
      status: 200,
    });
  };
  resetPriceBookCache();
  const tools: Record<string, Function> = {};
  const server: any = { registerTool: (name: string, _c: any, h: Function) => (tools[name] = h) };
  registerTools(server, fetcher as any, 'https://api.test', '');
  const r = out(await tools.generate_email({ candidates: [{ lead_id: 'a' }, { lead_id: 'b' }] }, EXTRA));
  assert.equal(r.results.length, 2);
  assert.ok(r.results.some((x: any) => x.error));
  assert.ok(r.results.some((x: any) => x.email === 'ok@b.com'));
});

test('validate_email: rejects an empty list before spending anything', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const r = await tools.validate_email({ emails: ['not-an-email'] }, EXTRA);
  assert.equal(r.isError, true);
  assert.ok(!calls.some(c => /validate/.test(c.url)));
});

test('enrich_lead: exactly one identifier is required', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const both = await tools.enrich_lead({ id: 'x', email: 'a@b.com' }, EXTRA);
  assert.equal(both.isError, true);
  const none = await tools.enrich_lead({}, EXTRA);
  assert.equal(none.isError, true);
  assert.ok(!calls.some(c => /enrich/.test(c.url)));
});

test('get_lead_by_url: still works and now routes to the v1 enrich endpoint', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /enrich\/database\/lead/, body: { data: LEAD_ROW, meta: { amount_charged: 0.01 } } },
  ]);
  const r = out(await tools.get_lead_by_url({ url: 'https://linkedin.com/in/jordan' }, EXTRA));
  assert.equal(calls.find(c => /enrich/.test(c.url))!.url, 'https://api.test/api/v1/enrich/database/lead/');
  assert.deepEqual(calls.find(c => /enrich/.test(c.url))!.body, { linkedin_url: 'https://linkedin.com/in/jordan' });
  assert.equal(r.found, true);
  assert.equal(r.lead.id, 'ACwAAA1');
});

// ---------------------------------------------------------------------------
// Account, bulk, webhooks, health
// ---------------------------------------------------------------------------

test('get_balance: returns balance plus the account-specific price book', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /accounts\/me/,
      body: { data: { email: 'a@b.com', credits: { balance: 12.4, used_this_month: 3 }, preview_tier: true } },
    },
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.balance_usd, 12.4);
  assert.equal(r.your_prices_usd.search_database, 0.01);
  assert.equal(r.your_prices_usd.count_database, 0);
  assert.match(r.prices_source, /account tier 3/);
});

test('get_balance: the wallet to the cent, grants beside it (PRO-1749)', async () => {
  // A sign-up bonus account: the whole-dollar wallet read $0 and the grant was nowhere.
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /accounts\/me/,
      body: {
        data: {
          email: 'a@b.com',
          credits: { balance: 0, used_this_month: 0, wallet_usd: 0.25, perk_usd: 5, plan_usd: 1.5 },
        },
      },
    },
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.balance_usd, 0.25);
  assert.equal(r.grants_usd, 6.5);
});

test('get_balance: an API without the split still reports its balance', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /accounts\/me/, body: { data: { email: 'a@b.com', credits: { balance: 7 } } } },
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.balance_usd, 7);
  assert.equal(r.grants_usd, null);
});

test('health: reports the wallet to the cent, grants not added in', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /accounts\/me/,
      body: {
        data: {
          email: 'a@b.com',
          credits: { balance: 3, wallet_usd: 3.5, perk_usd: 1.5, plan_usd: 2 },
        },
      },
    },
  ]);
  assert.equal(out(await tools.health({}, EXTRA)).balance_usd, 3.5);
});

test('start_bulk_job: caps at 50, reserves a worst case, and points at the poll tool', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk/, body: { data: null, meta: { job_id: 'job-9', status: 'pending' } } },
  ]);
  const items = Array.from({ length: 60 }, (_, i) => ({ lead_id: `id-${i}` }));
  const r = out(await tools.start_bulk_job({ job_type: 'email_find', items }, EXTRA));
  assert.equal(r.submitted, 50);
  assert.equal(r.dropped, 10);
  assert.equal(r.reserved_worst_case_usd, 1, '50 x $0.02 at this tier');
  assert.equal(calls.find(c => /bulk/.test(c.url))!.body.leads.length, 50);
  assert.match(r.next_step, /get_bulk_job/);
});

test('start_bulk_job: enrich jobs pick the mode path and the right payload key', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /enrich\/realtime\/leads\/bulk/, body: { data: null, meta: { job_id: 'j' } } },
  ]);
  await tools.start_bulk_job({ job_type: 'enrich_leads', mode: 'realtime', items: [{ id: 'a' }] }, EXTRA);
  const call = calls.find(c => /bulk/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/enrich/realtime/leads/bulk/');
  assert.deepEqual(call.body, { leads: [{ id: 'a' }] });
});

test('get_bulk_job: polling is free and hits the shared status path', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk\/job-9/, body: { data: [{ email: 'a@b.com' }], meta: { status: 'completed' } } },
  ]);
  const r = out(await tools.get_bulk_job({ job_type: 'email_find', job_id: 'job-9' }, EXTRA));
  assert.equal(calls.find(c => /bulk/.test(c.url))!.url, 'https://api.test/api/v1/email/find/bulk/job-9/');
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.equal(r.job.status, 'completed');
});

// PRO-2278: an email job reports processed only when it ends; an agent that saw `processed: 0` for 12 s
// took it for stuck and looked the same 30 people up live, so the plan paid twice.
async function withFastPolls<T>(work: () => Promise<T>): Promise<T> {
  const before = process.env.MCP_BULK_POLL_MS;
  process.env.MCP_BULK_POLL_MS = '20';
  try {
    return await work();
  } finally {
    if (before === undefined) delete process.env.MCP_BULK_POLL_MS;
    else process.env.MCP_BULK_POLL_MS = before;
  }
}

test('get_bulk_job: a running job is waited for, and the answer is the finished job', async () => {
  let polls = 0;
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /email\/find\/bulk\/job-9/,
      respond: () =>
        ++polls < 3
          ? { body: { data: null, meta: { job_id: 'job-9', status: 'processing', total: 30, processed: 0 } } }
          : {
              body: {
                data: [{ email: 'a@b.com' }],
                meta: { job_id: 'job-9', status: 'completed', total: 30, processed: 30 },
              },
            },
    },
  ]);
  const r = out(await withFastPolls(() => tools.get_bulk_job({ job_type: 'email_find', job_id: 'job-9' }, EXTRA)));
  assert.equal(calls.filter(c => /bulk/.test(c.url)).length, 3);
  assert.equal(r.job.status, 'completed');
  assert.deepEqual(r.results, [{ email: 'a@b.com' }]);
  assert.equal(r.still_running, undefined);
  assert.equal(r.next_step, undefined);
  assert.equal(await clientRejects('get_bulk_job', r), null);
});

test('get_bulk_job: a job still running says it is not stuck, already paid, and not to be repeated', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /email\/find\/bulk\/job-9/,
      body: { data: null, meta: { job_id: 'job-9', status: 'processing', total: 30, processed: 0 } },
    },
  ]);
  const r = out(
    await withFastPolls(() => tools.get_bulk_job({ job_type: 'email_find', job_id: 'job-9', wait_seconds: 1 }, EXTRA)),
  );
  assert.equal(r.still_running, true);
  assert.equal(r.job.processed, 0);
  assert.match(r.next_step, /not stuck/);
  assert.match(r.next_step, /charges them a second time/);
  assert.match(r.next_step, /get_bulk_job/);
  assert.equal(await clientRejects('get_bulk_job', r), null);
});

test('get_bulk_job: wait_seconds 0 answers at once', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk\/job-7/, body: { data: null, meta: { job_id: 'job-7', status: 'pending' } } },
  ]);
  const r = out(await tools.get_bulk_job({ job_type: 'email_find', job_id: 'job-7', wait_seconds: 0 }, EXTRA));
  assert.equal(calls.filter(c => /bulk/.test(c.url)).length, 1);
  assert.equal(r.still_running, true);
  assert.equal(r.waited_seconds, 0);
});

test('get_bulk_job: a job that failed is returned at once, without a wait', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /email\/find\/bulk\/job-9/,
      body: { data: null, meta: { job_id: 'job-9', status: 'error', error: 'Insufficient funds in the account.' } },
    },
  ]);
  const r = out(await tools.get_bulk_job({ job_type: 'email_find', job_id: 'job-9' }, EXTRA));
  assert.equal(calls.filter(c => /bulk/.test(c.url)).length, 1);
  assert.equal(r.job.status, 'error');
  assert.equal(r.still_running, undefined);
});

test('start_bulk_job and the bulk branch of generate_email warn against looking the same people up again', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk/, body: { data: null, meta: { job_id: 'job-9', status: 'pending' } } },
  ]);
  const started = out(await tools.start_bulk_job({ job_type: 'email_find', items: [{ lead_id: 'a' }] }, EXTRA));
  assert.match(started.next_step, /charges them twice/);
  const candidates = Array.from({ length: 11 }, (_, i) => ({ lead_id: `id-${i}` }));
  const viaEmail = out(await tools.generate_email({ candidates }, EXTRA));
  assert.equal(viaEmail.mode, 'bulk');
  assert.match(viaEmail.next_step, /charges them twice/);
  assert.equal(await clientRejects('start_bulk_job', started), null);
  assert.equal(await clientRejects('generate_email', viaEmail), null);
});

test('webhooks: one tool per operation, each hitting its own method and path', async () => {
  const { tools, calls } = harness([TIER_ROUTE, { match: /webhooks/, body: { data: { id: 'wh_1' } } }]);
  // Validation happens before anything is sent.
  assert.equal((await tools.create_webhook({ url: 'https://x.test/hook' }, EXTRA)).isError, true);
  assert.equal((await tools.delete_webhook({}, EXTRA)).isError, true);
  assert.equal((await tools.update_webhook({ id: 'wh_1' }, EXTRA)).isError, true, 'an empty update is refused');
  // The API refuses an empty event list (allow_empty=False), so it is never sent.
  const noEvents = await tools.update_webhook({ id: 'wh_1', events: [] }, EXTRA);
  assert.equal(noEvents.isError, true, 'an empty event list is refused');
  assert.match(String(out(noEvents).error), /events/);
  assert.equal(calls.filter(c => /webhooks/.test(c.url)).length, 0);

  const expect: Array<[string, any, string, RegExp, any]> = [
    ['list_webhooks', {}, 'GET', /\/webhooks\/$/, null],
    [
      'create_webhook',
      { url: 'https://x.test/hook', events: ['email.find.bulk.completed'], secret: 's' },
      'POST',
      /\/webhooks\/$/,
      { url: 'https://x.test/hook', events: ['email.find.bulk.completed'], secret: 's' },
    ],
    [
      'update_webhook',
      { id: 'wh_1', url: 'https://y.test/hook' },
      'PATCH',
      /\/webhooks\/wh_1\/$/,
      { url: 'https://y.test/hook' },
    ],
    ['delete_webhook', { id: 'wh_1' }, 'DELETE', /\/webhooks\/wh_1\/$/, null],
    ['test_webhook', { id: 'wh_1' }, 'POST', /\/webhooks\/wh_1\/test\/$/, {}],
  ];
  for (const [name, args, method, path, body] of expect) {
    calls.length = 0;
    const r = out(await tools[name](args, EXTRA));
    const call = calls.find(c => /webhooks/.test(c.url))!;
    assert.equal(call.method, method, name);
    assert.match(call.url, path, name);
    assert.deepEqual(call.body, body, name);
    assert.equal(r.cost.amount_charged_usd, 0, `${name} is free`);
  }
});

test('health: verifies the credential on a FREE endpoint, never a data endpoint', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /accounts\/me/, body: { data: { email: 'a@b.com', credits: { balance: 5 } } } },
  ]);
  const r = out(await tools.health({}, EXTRA));
  assert.equal(r.ok, true);
  assert.equal(r.credential_valid, true);
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.ok(
    calls.every(c => /accounts\/me/.test(c.url)),
    'health must not touch search/enrich/email endpoints',
  );
});

test('health: a dead credential is reported as not-ok instead of throwing', async () => {
  const { tools } = harness([TIER_ROUTE, { match: /accounts\/me/, status: 401, body: { detail: 'Invalid token.' } }]);
  const r = out(await tools.health({}, EXTRA));
  assert.equal(r.ok, false);
  assert.equal(r.credential_valid, false);
  assert.equal(r.credential_error.status, 401);
});

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

test('every API call identifies itself as the MCP server', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 1 }, meta: { amount_charged: 0 } } },
  ]);
  await tools.count_leads({ job_titles: ['CEO'] }, EXTRA);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.match(call.headers['X-Generect-Client'], /^generect-mcp\/\d+\.\d+\.\d+/, call.url);
    assert.match(call.headers['User-Agent'], /^generect-mcp\//, call.url);
    assert.equal(call.headers.Authorization, 'Token test-key');
  }
});

// ---------------------------------------------------------------------------
// Backwards compatibility with the pre-v1 argument names
// ---------------------------------------------------------------------------

test('legacy job_title (singular) is still honoured, not silently dropped', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 5 }, meta: { amount_charged: 0 } } },
  ]);
  await tools.count_leads({ job_title: 'CEO', locations: ['Germany'] }, EXTRA);
  const call = calls.find(c => /count/.test(c.url))!;
  assert.deepEqual(call.body, { locations: ['Germany'], job_titles: ['CEO'] });
  assert.ok(!('job_title' in call.body), 'the alias itself is not forwarded');
});

test('legacy job_title merges into an explicit job_titles list without duplicating', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads/, body: { data: { leads: [] }, meta: { amount_charged: 0 } } },
  ]);
  await tools.search_leads({ job_title: 'CEO', job_titles: ['Founder'] }, EXTRA);
  assert.deepEqual(calls.find(c => /search/.test(c.url))!.body.job_titles, ['Founder', 'CEO']);
});

test('removed by_icp flags are reported as ignored instead of vanishing', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 5 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(
    await tools.count_leads(
      { job_titles: ['CEO'], without_company: true, get_max_leads: true, lead_industries: ['Banking'] },
      EXTRA,
    ),
  );
  assert.deepEqual(Object.keys(r.deprecated_params_ignored).sort(), [
    'get_max_leads',
    'lead_industries',
    'without_company',
  ]);
  const body = calls.find(c => /count/.test(c.url))!.body;
  for (const k of ['without_company', 'get_max_leads', 'lead_industries']) {
    assert.ok(!(k in body), `${k} must not reach the API as a filter`);
  }
});

test('a call with no deprecated params carries no deprecation noise', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 5 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.equal(r.deprecated_params_ignored, undefined);
});

test('get_lead_by_url still accepts the old profile-section toggles', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /enrich\/database\/lead/, body: { data: LEAD_ROW, meta: { amount_charged: 0.01 } } },
  ]);
  const r = out(
    await tools.get_lead_by_url({ url: 'https://linkedin.com/in/jordan', posts: true, comments: true }, EXTRA),
  );
  assert.deepEqual(calls.find(c => /enrich/.test(c.url))!.body, { linkedin_url: 'https://linkedin.com/in/jordan' });
  assert.deepEqual(Object.keys(r.deprecated_params_ignored).sort(), ['comments', 'posts']);
});

test('search_companies reports the removed fallback_from_leads flag', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/companies/, body: { data: { companies: [] }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(
    await tools.search_companies({ industries: ['Software Development'], fallback_from_leads: true }, EXTRA),
  );
  assert.deepEqual(Object.keys(r.deprecated_params_ignored), ['fallback_from_leads']);
  assert.ok(!('fallback_from_leads' in calls.find(c => /search/.test(c.url))!.body));
});

// ---------------------------------------------------------------------------
// normalize_profile_url (resolve_profile until 0.15.0): a Sales Navigator or internal-id link to the standard profile URL
// ---------------------------------------------------------------------------

const RESOLVED = {
  first_name: 'Oleg',
  middle_name: '',
  last_name: 'Zaremba',
  full_name: 'Oleg Zaremba',
  unformatted_full_name: 'Oleg Zaremba',
  sales_id: 'ACoAAA0pmqQBAI1iA7ykCT0a',
  id: 'ACoAAA0pmqQBAI1iA7ykCT0a',
  public_identifier: 'oleg-zaremba',
  linkedin_url: 'https://www.linkedin.com/in/oleg-zaremba',
  linkedin_id: '220830372',
  headline: 'CTO & Co-founder',
  profile_photo: 'https://media.licdn.com/dms/image/photo?e=1789603200',
  background_photo: 'https://media.licdn.com/dms/image/bg?e=1789603200',
  is_memorialized: false,
  input: 'https://www.linkedin.com/in/ACwAAA0pmqQBms',
};

const RESOLVE_ONE: Route = {
  match: /\/profile\/resolve\/$/,
  body: { data: RESOLVED, meta: { amount_charged: 0.0005 } },
};

test('normalize_profile_url: posts the reference to the single endpoint and reports the API charge', async () => {
  const { tools, calls } = harness([TIER_ROUTE, RESOLVE_ONE]);
  const r = out(await tools.normalize_profile_url({ url: 'https://www.linkedin.com/in/ACwAAA0pmqQBms' }, EXTRA));
  const call = calls.find(c => /profile\/resolve/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/profile/resolve/');
  assert.deepEqual(call.body, { linkedin_url: 'https://www.linkedin.com/in/ACwAAA0pmqQBms' });
  assert.equal(r.found, true);
  assert.equal(r.profile.linkedin_url, 'https://www.linkedin.com/in/oleg-zaremba');
  assert.equal(r.profile.linkedin_id, '220830372');
  assert.equal(r.cost.amount_charged_usd, 0.0005);
  assert.equal(r.cost.operation, 'profile_resolve');
});

test('normalize_profile_url: `id` is an alias for `url`, not a separate field the API sees', async () => {
  const { tools, calls } = harness([TIER_ROUTE, RESOLVE_ONE]);
  await tools.normalize_profile_url({ id: 'oleg-zaremba' }, EXTRA);
  const call = calls.find(c => /profile\/resolve/.test(c.url))!;
  assert.deepEqual(call.body, { linkedin_url: 'oleg-zaremba' });
});

test('normalize_profile_url: compact drops the expiring photo URLs; compact false keeps the raw record', async () => {
  const { tools } = harness([TIER_ROUTE, RESOLVE_ONE]);
  const compact = out(await tools.normalize_profile_url({ url: 'x' }, EXTRA));
  assert.ok(!('profile_photo' in compact.profile), 'signed photo URLs expire — not worth the tokens by default');
  assert.ok(!('sales_id' in compact.profile), 'duplicate of id');

  const { tools: tools2 } = harness([TIER_ROUTE, RESOLVE_ONE]);
  const raw = out(await tools2.normalize_profile_url({ url: 'x', compact: false }, EXTRA));
  assert.equal(raw.profile.profile_photo, RESOLVED.profile_photo);
});

test('normalize_profile_url: a batch goes to the bulk endpoint and keeps error rows in place', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /\/profile\/resolve\/bulk\//,
      body: {
        data: [RESOLVED, { input: 'not a linkedin reference', error: 'Not a LinkedIn profile URL or id.' }],
        meta: { total: 2, resolved: 1, amount_charged: 0.0005 },
      },
    },
  ]);
  const r = out(
    await tools.normalize_profile_url(
      { profiles: ['https://www.linkedin.com/in/ACwAAA0pmqQBms', 'not a linkedin reference'] },
      EXTRA,
    ),
  );
  const call = calls.find(c => /bulk/.test(c.url))!;
  assert.equal(call.url, 'https://api.test/api/v1/profile/resolve/bulk/');
  assert.deepEqual(call.body, { profiles: ['https://www.linkedin.com/in/ACwAAA0pmqQBms', 'not a linkedin reference'] });
  // Counts come from the API, because `resolved` is exactly what was billed.
  assert.equal(r.total, 2);
  assert.equal(r.resolved, 1);
  assert.equal(r.cost.amount_charged_usd, 0.0005);
  assert.equal(r.profiles.length, 2);
  assert.equal(r.profiles[0].public_identifier, 'oleg-zaremba');
  assert.deepEqual(r.profiles[1], { input: 'not a linkedin reference', error: 'Not a LinkedIn profile URL or id.' });
});

test('normalize_profile_url: with no reference at all it asks, without spending a request', async () => {
  const { tools, calls } = harness([TIER_ROUTE, RESOLVE_ONE]);
  const r = await tools.normalize_profile_url({}, EXTRA);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /profiles/);
  assert.ok(!calls.some(c => /profile\/resolve/.test(c.url)), 'must not call the API without a reference');
});

test('normalize_profile_url: an empty batch is not silently sent as a batch', async () => {
  const { tools, calls } = harness([TIER_ROUTE, RESOLVE_ONE]);
  const r = await tools.normalize_profile_url({ profiles: [] }, EXTRA);
  assert.equal(r.isError, true);
  assert.ok(!calls.some(c => /bulk/.test(c.url)));
});

test('normalize_profile_url: the price survives a tier that does not list this service type', async () => {
  // The backend seeds no ServicePrice row for api_profile_resolve, so the tier
  // endpoint has no field for it — the list price must still be the real one.
  const { tools } = harness([
    TIER_ROUTE,
    { match: /\/profile\/resolve\/$/, body: { data: RESOLVED, meta: { amount_charged: 0.0005 } } },
  ]);
  const r = out(await tools.normalize_profile_url({ url: 'x' }, EXTRA));
  assert.equal(r.cost.amount_charged_usd, 0.0005, 'the receipt always quotes the biller, never our arithmetic');
  assert.match(r.cost.billed, /per resolved profile/i);
});

test('resolve_profile: still works as an alias, with the same request, result and price (PRO-2469)', async () => {
  const one = harness([TIER_ROUTE, RESOLVE_ONE]);
  const viaNew = out(await one.tools.normalize_profile_url({ url: 'https://www.linkedin.com/in/ACwAAA0pmqQBms' }, EXTRA));
  const two = harness([TIER_ROUTE, RESOLVE_ONE]);
  const viaOld = out(await two.tools.resolve_profile({ url: 'https://www.linkedin.com/in/ACwAAA0pmqQBms' }, EXTRA));
  assert.deepEqual(viaOld, viaNew);
  const oldCall = two.calls.find(c => /profile\/resolve/.test(c.url))!;
  const newCall = one.calls.find(c => /profile\/resolve/.test(c.url))!;
  assert.equal(oldCall.url, newCall.url);
  assert.deepEqual(oldCall.body, newCall.body);
});

test('normalize_profile_url and its alias publish the same input schema, and neither describes de-anonymising anyone', () => {
  const configs: Record<string, any> = {};
  const server: any = { registerTool: (name: string, config: any) => (configs[name] = config) };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  const shape = (n: string) => Object.keys(configs[n].inputSchema.shape ?? configs[n].inputSchema).sort();
  assert.deepEqual(shape('resolve_profile'), shape('normalize_profile_url'));
  assert.match(configs.normalize_profile_url.description, /^Converts a Sales Navigator link or an internal LinkedIn ID link/);
  assert.match(configs.resolve_profile.description, /^Alias of normalize_profile_url/);
  for (const name of ['normalize_profile_url', 'resolve_profile']) {
    const text = [configs[name].description, configs[name].title, JSON.stringify(configs[name].inputSchema)].join(' ');
    assert.doesNotMatch(text, /reveal|anonymous|obfuscated|who is behind|live LinkedIn/i, name);
  }
});

// ---------------------------------------------------------------------------
// Vocabulary gate — the API does not validate industries or seniorities
// ---------------------------------------------------------------------------

test('count_leads: an unknown industry is refused locally with suggestions, nothing is sent', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'], company_industries: ['Fintech'] }, EXTRA));
  assert.equal(r.status, 'not_sent');
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.equal(r.blocked_by_vocabulary.length, 1);
  assert.equal(r.blocked_by_vocabulary[0].field, 'company_industries');
  assert.ok(r.blocked_by_vocabulary[0].did_you_mean.includes('Financial Services'));
  assert.ok(!calls.some(c => /search/.test(c.url)), 'no API call for a value the API would answer with a silent 0');
});

test('count_leads: allow_unlisted_values overrides the guard', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 3 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(
    await tools.count_leads(
      { job_titles: ['CEO'], company_industries: ['Fintech'], allow_unlisted_values: true },
      EXTRA,
    ),
  );
  assert.equal(r.results_count, 3);
  assert.deepEqual(calls.find(c => /count/.test(c.url))!.body.company_industries, ['Fintech']);
});

test('search_leads: a mis-spelled industry is corrected to the canonical name, not sent as typed', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads/, body: { data: { leads: [] }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], company_industries: ['software development'] }, EXTRA));
  assert.deepEqual(
    calls.find(c => /search/.test(c.url))!.body.company_industries,
    ['Software Development'],
    'exact matching means the typed casing would have returned 0',
  );
  assert.equal(r.vocabulary_warnings.length, 1);
  assert.equal(r.vocabulary_warnings[0].canonical, 'Software Development');
});

test('search_leads: an unknown seniority is a warning, not a refusal (the engine matches loosely)', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads/, body: { data: { leads: [] }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], seniorities: ['Owner'] }, EXTRA));
  assert.ok(
    calls.some(c => /search/.test(c.url)),
    'the call still goes out',
  );
  assert.equal(r.vocabulary_warnings[0].field, 'seniorities');
  assert.ok(r.vocabulary_warnings[0].did_you_mean.includes('Owner / Partner'));
});

// PVP-50: the company database search reads a name written another way, or names the three closest
const NO_SUCH_INDUSTRY = (said: string) => ({
  status: 400,
  body: { status: 'error', status_code: 400, detail: { industries: [`Object with name=${said}`] } },
});
const COMPANY_TOOLS = ['count_companies', 'search_companies'];

for (const tool of COMPANY_TOOLS) {
  test(`${tool}: an industry written another way is the API's to read, and its words come back`, async () => {
    const message = '"Medical Device" is not in our list of industries, so it was read as "Medical Devices".';
    const answer = {
      data: { results_count: 7, companies: [] },
      meta: { amount_charged: 0 },
      search_notices: [{ code: 'industry_read_as', industry: 'Medical Device', read_as: ['Medical Devices'], message }],
    };
    const { tools, calls } = harness([TIER_ROUTE, { match: /search\/database\/companies/, body: answer }]);
    const r = out(await tools[tool]({ industries: ['Medical Device'], exclude_industries: ['Fintech'] }, EXTRA));
    const sent = calls.find(c => /search/.test(c.url))!.body;
    assert.deepEqual([sent.industries, sent.exclude_industries], [['Medical Device'], ['Fintech']]);
    assert.equal(r.results_count, 7);
    assert.equal(r.advice ?? r.note, message);
    assert.equal(r.vocabulary_warnings, undefined);
  });

  test(`${tool}: a name the API cannot read comes back with its three closest ones`, async () => {
    const said = 'Fintech does not exist. Closest names: "Financial Services", "Banking", "Software Development".';
    const { tools } = harness([TIER_ROUTE, { match: /search\/database\/companies/, ...NO_SUCH_INDUSTRY(said) }]);
    const r = await tools[tool]({ industries: ['Fintech'] }, EXTRA);
    assert.equal(r.isError, true);
    assert.deepEqual(out(r).detail, { industries: [`Object with name=${said}`] });
  });

  test(`${tool}: an API that names none leaves the hints to this server`, async () => {
    const { tools } = harness([
      TIER_ROUTE,
      { match: /search\/database\/companies/, ...NO_SUCH_INDUSTRY('Fintech does not exist.') },
    ]);
    const r = out(await tools[tool]({ industries: ['Fintech'] }, EXTRA));
    assert.equal(r.status, 'not_sent');
    assert.ok(r.blocked_by_vocabulary[0].did_you_mean.includes('Financial Services'));
  });

  test(`${tool}: the live search takes listed industries only, and a bad size is refused beside a readable industry`, async () => {
    const { tools, calls } = harness([TIER_ROUTE]);
    const live = out(await tools[tool]({ industries: ['Fintech'], mode: 'realtime' }, EXTRA));
    const size = out(await tools[tool]({ industries: ['Medical Device'], headcounts: ['50-200'] }, EXTRA));
    assert.deepEqual(
      [live, size].map(r => r.blocked_by_vocabulary.map((p: any) => p.value)),
      [['Fintech'], ['50-200']],
    );
    assert.ok(!calls.some(c => /search/.test(c.url)));
  });
}

test('count_companies: a listed industry in other letters is still corrected beside one the API reads', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /companies\/count/, body: { data: { results_count: 1 }, meta: { amount_charged: 0 } } },
  ]);
  await tools.count_companies({ industries: ['software development', 'Medical Device'] }, EXTRA);
  assert.deepEqual(calls.find(c => /count/.test(c.url))!.body.industries, ['Software Development', 'Medical Device']);
});

test('count_companies: a bad headcount bucket is caught locally instead of costing a 400 round trip', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const r = out(await tools.count_companies({ industries: ['Software Development'], headcounts: ['50-200'] }, EXTRA));
  assert.equal(r.status, 'not_sent');
  assert.ok(r.blocked_by_vocabulary[0].did_you_mean.includes('51-200'));
  assert.ok(!calls.some(c => /count/.test(c.url)));
});

// ---------------------------------------------------------------------------
// Spend ceiling
// ---------------------------------------------------------------------------

// No list price reaches the ceiling in one call since phone lookup is gone (PVP-137); an account with
// prices of its own can.
const DEAR_ROUTE: Route = {
  match: /tiers\/my-tier/,
  body: { ...TIER, api_prices: { enrich_realtime: { price: 0.4, list_price: 0.04 } } },
};
const DEAR_JOB = {
  job_type: 'enrich_companies',
  mode: 'realtime',
  items: Array.from({ length: 50 }, (_, i) => ({ domain: `company-${i}.test` })),
};

test('start_bulk_job: a job of 50 is refused above the per-call ceiling, before the job exists', async () => {
  const { tools, calls } = harness([
    DEAR_ROUTE,
    { match: /companies\/bulk/, body: { data: null, meta: { job_id: 'j' } } },
  ]);
  const r = out(await tools.start_bulk_job(DEAR_JOB, EXTRA));
  assert.equal(r.status, 'not_sent');
  assert.equal(r.spend_guard.worst_case_usd, 20, '50 x $0.40');
  assert.ok(!calls.some(c => /bulk/.test(c.url)), 'the cost is reserved at submit time — there is nothing to undo');
});

test('start_bulk_job: explicit confirm_spend_usd lets the same job through', async () => {
  const { tools, calls } = harness([
    DEAR_ROUTE,
    { match: /companies\/bulk/, body: { data: null, meta: { job_id: 'j' } } },
  ]);
  const r = out(await tools.start_bulk_job({ ...DEAR_JOB, confirm_spend_usd: 20 }, EXTRA));
  assert.equal(r.submitted, 50);
  assert.ok(calls.some(c => /bulk/.test(c.url)));
});

// ---------------------------------------------------------------------------
// Endpoint coverage added in 0.8.x
// ---------------------------------------------------------------------------

test('count_leads: a realtime two-level count is explained, not requested (the endpoint does not exist)', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const r = out(
    await tools.count_leads(
      { job_titles: ['CEO'], company_filters: { industries: ['Software Development'] }, mode: 'realtime' },
      EXTRA,
    ),
  );
  assert.equal(r.mode, 'none');
  assert.match(r.why, /does not exist in the API/);
  assert.ok(!calls.some(c => /company-leads/.test(c.url)));
});

test('preview_leads: count_only uses the free preview count endpoint', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /preview\/leads\/count/, body: { data: { count: 49846 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.preview_leads({ job_titles: ['CEO'], count_only: true }, EXTRA));
  assert.equal(calls.find(c => /preview/.test(c.url))!.url, 'https://api.test/api/v1/preview/leads/count/');
  assert.equal(r.results_count, 49846);
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.ok(!('count_only' in calls.find(c => /preview/.test(c.url))!.body.lead_search_criteria));
});

test('get_balance: usage and token analytics are fetched only when asked for', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /accounts\/me/, body: { data: { email: 'a@b.com', credits: { balance: 1 } } } },
    { match: /accounts\/usage/, body: { data: { period: '2026-09', total_credits: 10 } } },
    { match: /tokens\/analytics/, body: { data: { total_requests: 42, tokens: [] } } },
  ]);
  const plain = out(await tools.get_balance({}, EXTRA));
  assert.equal(plain.usage, undefined);
  assert.ok(!calls.some(c => /usage|analytics/.test(c.url)));

  const full = out(await tools.get_balance({ include_usage: true, include_token_analytics: true }, EXTRA));
  assert.equal(full.usage.total_credits, 10);
  assert.equal(full.token_analytics.total_requests, 42);
});

test('search_leads: next_page_args accumulates the ids already seen', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads/,
      body: {
        data: {
          leads: [
            { ...LEAD_ROW, id: 'a' },
            { ...LEAD_ROW, id: 'b' },
          ],
        },
        meta: { amount_charged: 0.02 },
      },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], exclude_ids: ['seen-1'] }, EXTRA));
  assert.deepEqual(r.next_page_args.exclude_ids, ['seen-1', 'a', 'b']);
});

// ---------------------------------------------------------------------------
// Protocol surface
// ---------------------------------------------------------------------------

test('tools are registered in the documented deterministic order', async () => {
  const order: string[] = [];
  const server: any = {
    registerTool: (name: string) => order.push(name),
  };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  assert.deepEqual(order, [...TOOL_ORDER], 'tools/list order must be stable for client + prompt caching');
});

test('every tool declares a title, annotations and an output schema', () => {
  for (const name of TOOL_ORDER) {
    const meta = TOOL_META[name];
    assert.ok(meta, `${name} has no metadata`);
    assert.ok(meta.title.length > 0, `${name} has no title`);
    assert.equal(typeof meta.annotations.openWorldHint, 'boolean', `${name} openWorldHint`);
    assert.ok(Object.keys(meta.outputSchema).length > 0, `${name} has an empty output schema`);
  }
});

test('every tool that can charge asks first; only webhook management is destructive', () => {
  // Hosts run read-only tools without asking, so a tool that can spend the
  // balance must not claim readOnlyHint. count_* is the documented exception
  // (free unless mode:"realtime" is passed on purpose).
  const free = ['count_leads', 'count_companies', 'get_balance', 'get_bulk_job', 'health', 'list_webhooks'];
  for (const n of TOOL_ORDER) {
    const a = TOOL_META[n].annotations;
    if (free.includes(n)) assert.equal(a.readOnlyHint, true, `${n} is free and should be read-only`);
    else assert.equal(a.readOnlyHint, false, `${n} can charge or write, so the host must ask`);
    // The directory needs an explicit hint either way.
    assert.equal(typeof (a.readOnlyHint === false ? a.destructiveHint : a.readOnlyHint), 'boolean', `${n} hint`);
  }
  // Bulk-job completion events carry the results (emails, records) in their body,
  // so creating or redirecting a webhook decides where paid data is sent: Claude
  // confirms every such call. Only the test event (no data) stays a plain write.
  const destructive = TOOL_ORDER.filter(n => TOOL_META[n].annotations.destructiveHint === true);
  assert.deepEqual(destructive, ['create_webhook', 'update_webhook', 'delete_webhook']);
});

test('idempotency is only claimed for tools that cannot charge', () => {
  const idempotent = TOOL_ORDER.filter(n => TOOL_META[n].annotations.idempotentHint === true);
  assert.deepEqual(idempotent.sort(), [
    'count_companies',
    'count_leads',
    'get_balance',
    'get_bulk_job',
    'health',
    'list_webhooks',
  ]);
});

test("every successful payload validates against the tool's own output schema", async () => {
  // The SDK validates structuredContent against outputSchema on every call and
  // turns a mismatch into a hard protocol error, so a schema that is wrong
  // breaks a working tool. This asserts the two agree.
  const GENERIC = [
    TIER_ROUTE,
    { match: /accounts\/me/, body: { data: { email: 'a@b.com', credits: { balance: 5 }, preview_tier: true } } },
    { match: /accounts\/usage/, body: { data: { period: '2026-09' } } },
    { match: /tokens\/analytics/, body: { data: { total_requests: 0, tokens: [] } } },
    { match: /count/, body: { data: { results_count: 5, count: 5 }, meta: { amount_charged: 0 } } },
    { match: /preview\/leads/, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.002 } } },
    {
      match: /search\/database\/companies/,
      body: { data: { companies: [{ id: '1', name: 'X' }] }, meta: { amount_charged: 0.01 } },
    },
    {
      match: /search\/database/,
      body: { data: { leads: [LEAD_ROW], results_count: 9 }, meta: { amount_charged: 0.01 } },
    },
    { match: /enrich\//, body: { data: LEAD_ROW, meta: { amount_charged: 0.01 } } },
    {
      match: /email\/validate/,
      body: { data: [{ email: 'a@b.com', result: 'valid' }], meta: { amount_charged: 0.005 } },
    },
    { match: /email\/find\/bulk/, body: { data: null, meta: { job_id: 'j', status: 'pending' } } },
    { match: /email\/find/, body: { data: { email: 'a@b.com' }, meta: { amount_charged: 0.02 } } },
    { match: /profile\/resolve/, body: { data: { id: 'ACwAAA1' }, meta: { amount_charged: 0.0005 } } },
    { match: /webhooks/, body: { data: [] } },
    { match: /bulk\//, body: { data: [], meta: { status: 'completed' } } },
  ];
  const ARGS: Record<string, any> = {
    count_leads: { job_titles: ['CEO'] },
    count_companies: { industries: ['Software Development'] },
    get_balance: { include_usage: true, include_token_analytics: true, include_transactions: 5 },
    health: {},
    preview_leads: { job_titles: ['CEO'] },
    search_leads: { job_titles: ['CEO'] },
    search_companies: { industries: ['Software Development'] },
    ai_company_search: { query: 'cheese makers in France' },
    normalize_profile_url: { url: 'https://www.linkedin.com/in/ACwAAA1' },
    resolve_profile: { url: 'https://www.linkedin.com/in/ACwAAA1' },
    enrich_lead: { id: 'ACwAAA1' },
    enrich_company: { domain: 'stripe.com' },
    get_lead_by_url: { url: 'https://linkedin.com/in/x' },
    generate_email: { lead_id: 'ACwAAA1' },
    validate_email: { emails: ['a@b.com'] },
    start_bulk_job: { job_type: 'email_find', items: [{ lead_id: 'a' }] },
    get_bulk_job: { job_type: 'email_find', job_id: 'j', wait_seconds: 0 },
    list_webhooks: {},
    create_webhook: { url: 'https://x.test/hook', events: ['email.find.bulk.completed'] },
    update_webhook: { id: 'wh_1', url: 'https://x.test/hook' },
    delete_webhook: { id: 'wh_1' },
    test_webhook: { id: 'wh_1' },
  };
  const { tools } = harness(GENERIC as any);
  for (const name of TOOL_ORDER) {
    assert.ok(ARGS[name], `no probe args for ${name}`);
    const res: any = await tools[name](ARGS[name], EXTRA);
    if (res?.isError) continue; // the SDK skips validation on error results
    const rejected = await clientRejects(name, res.structuredContent);
    assert.equal(rejected, null, `${name} payload does not match its outputSchema`);
  }
});

test('a realtime search sends progress heartbeats when the client asked for them', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/realtime\/leads/, body: { data: { leads: [] }, meta: { amount_charged: 0 } } },
  ]);
  const sent: any[] = [];
  const extra = ctxWith('Token test-key', {
    _meta: { progressToken: 'tok-1' },
    notify: async (n: any) => {
      sent.push(n);
    },
  });
  await tools.search_leads({ job_titles: ['CEO'], mode: 'realtime' }, extra);
  assert.ok(sent.length >= 1, 'expected at least a "started" progress notification');
  assert.equal(sent[0].method, 'notifications/progress');
  assert.equal(sent[0].params.progressToken, 'tok-1');
});

test('no progress notifications without a progress token', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/realtime\/leads/, body: { data: { leads: [] }, meta: { amount_charged: 0 } } },
  ]);
  const sent: any[] = [];
  const extra = ctxWith('Token test-key', { notify: async (n: any) => void sent.push(n) });
  await tools.search_leads({ job_titles: ['CEO'], mode: 'realtime' }, extra);
  assert.equal(sent.length, 0);
});

// ---------------------------------------------------------------------------
// Free thin database search (api_parser search.v1.free_tier)
// ---------------------------------------------------------------------------

const THIN_LEAD = {
  id: 'ACwAAT1',
  first_name: 'Ada',
  last_name: 'Byron',
  full_name: 'Ada Byron',
  job_title: 'CTO',
  seniority: 'CXO',
  location_name: 'London, United Kingdom',
  location_country: 'United Kingdom',
  location_city: 'London',
  company_name: 'Analytical',
  linkedin_company_id: '42',
  company_industry: 'Software Development',
  company_location_country: 'United Kingdom',
  updated_at: '2026-09-01T00:00:00Z',
};
const FREE_TIER = { detail: 'thin', daily_rows: 2000, rows_used_today: 1, rows_left_today: 1999 };

test('search_leads: database search is thin and free by default, and says so', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      body: { data: { leads: [THIN_LEAD], results_count: 1 }, meta: { amount_charged: 0, free_tier: FREE_TIER } },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CTO'] }, EXTRA));
  const call = calls.find(c => /search/.test(c.url))!;
  assert.equal(call.body.detail, 'thin');
  assert.equal(r.cost.operation, 'search_thin');
  assert.equal(r.cost.amount_charged_usd, 0);
  assert.deepEqual(r.free_tier, FREE_TIER);
  assert.equal(r.detail, 'thin');
  assert.equal(r.leads[0].location, 'London, United Kingdom', 'thin rows carry location_name, not location');
  assert.equal(r.leads[0].linkedin_url, null);
});

test('search_leads: detail "full" sends no detail key and is billed as before', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.01 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], detail: 'full' }, EXTRA));
  assert.ok(!('detail' in calls.find(c => /search/.test(c.url))!.body));
  assert.equal(r.cost.operation, 'search_database');
  assert.equal(r.free_tier, undefined);
});

test('search_leads: an auto escalation drops detail — the live endpoint rejects it', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, ...UNSUPPORTED('changed_jobs') },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], changed_jobs: true }, EXTRA));
  const [db, rt] = calls.filter(c => /search/.test(c.url));
  assert.equal(db.body.detail, 'thin');
  assert.ok(!('detail' in rt.body), 'realtime body must not carry detail');
  assert.equal(r.mode, 'realtime');
  assert.equal(r.cost.operation, 'search_realtime');
  assert.equal(r.free_tier, undefined);
});

test('search_leads: thin + realtime is refused locally, nothing is sent', async () => {
  const { tools, calls } = harness([TIER_ROUTE]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], mode: 'realtime', detail: 'thin' }, EXTRA));
  assert.equal(r.status, 'not_sent');
  assert.ok(!calls.some(c => /search/.test(c.url)));
});

test('search_leads: realtime without an explicit detail stays full and billed', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  await tools.search_leads({ job_titles: ['CEO'], mode: 'realtime' }, EXTRA);
  assert.ok(!('detail' in calls.find(c => /search/.test(c.url))!.body));
});

test('search_leads: a two-level search is thin and free by default too (api_parser PRO-2230)', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/company-leads\//,
      body: { data: { leads: [THIN_LEAD], results_count: 1 }, meta: { amount_charged: 0, free_tier: FREE_TIER } },
    },
  ]);
  const r = out(
    await tools.search_leads(
      { job_titles: ['CTO'], company_filters: { company_names: ['Stripe', 'Revolut', 'Wise'] } },
      EXTRA,
    ),
  );
  const call = calls.find(c => /company-leads/.test(c.url))!;
  assert.equal(call.body.detail, 'thin');
  assert.deepEqual(call.body.company_search_criteria, { company_names: ['Stripe', 'Revolut', 'Wise'] });
  assert.equal(r.cost.operation, 'search_thin');
  assert.equal(r.detail, 'thin');
});

test('search_leads: company-leads without the thin tier falls back to full rows, as before', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/company-leads\//,
      respond: body =>
        body?.detail === 'thin'
          ? {
              status: 400,
              body: {
                status: 'error',
                status_code: 400,
                detail: { detail: ['`detail` is not a supported field for database company-leads search.'] },
              },
            }
          : { body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.01 } } },
    },
  ]);
  const r = out(
    await tools.search_leads({ job_titles: ['CEO'], company_filters: { industries: ['Software Development'] } }, EXTRA),
  );
  const [thin, full] = calls.filter(c => /company-leads/.test(c.url));
  assert.equal(thin.body.detail, 'thin');
  assert.ok(!('detail' in full.body));
  assert.equal(r.thin_unavailable, 'not_supported');
  assert.ok(!calls.some(c => /realtime/.test(c.url)), 'never escalated because of detail');
});

test('search_leads: full rows free on a credit plan carry the week', async () => {
  const week = { limit: 50000, used: 30, left: 49970, resets_at: '2026-12-07T00:00:00+00:00' };
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0, weekly_search_rows: week } },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], detail: 'full' }, EXTRA));
  assert.deepEqual(r.weekly_search_rows, week);
  assert.equal(r.cost.amount_charged_usd, 0);
});

const QUOTA_SPENT = {
  status: 429,
  body: {
    status: 'error',
    status_code: 429,
    detail: 'Daily free search quota reached (2000 thin rows). It resets at 00:00 UTC.',
  },
};

test('search_leads: a spent quota on a DEFAULT search continues billed, as 0.9.0 did, and says so', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      respond: body =>
        body?.detail === 'thin'
          ? QUOTA_SPENT
          : { body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.01 } } },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.equal(r.thin_unavailable, 'quota_exhausted');
  assert.equal(r.cost.operation, 'search_database');
  assert.match(r.thin_note, /resets at 00:00 UTC/);
  assert.equal(calls.filter(c => /search/.test(c.url)).length, 2);
});

test('search_leads: a spent quota on an EXPLICIT thin search asks before paying', async () => {
  const { tools, calls } = harness([TIER_ROUTE, { match: /search\/database\/leads\//, ...QUOTA_SPENT }]);
  const r = await tools.search_leads({ job_titles: ['CEO'], detail: 'thin' }, EXTRA);
  assert.equal(r.isError, true);
  assert.match(out(r).next_step, /resets at 00:00 UTC/);
  assert.match(out(r).next_step, /ask the user/);
  assert.equal(calls.filter(c => /search/.test(c.url)).length, 1);
});

test('search_leads: an API without the thin tier (detail = unknown filter) is NOT escalated to realtime', async () => {
  // Prod answer on 2026-09-24, before the backend shipped thin.
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      respond: body =>
        body?.detail === 'thin'
          ? UNSUPPORTED('detail')
          : { body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.01 } } },
    },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.ok(!calls.some(c => /realtime/.test(c.url)), 'must not pay realtime because the API does not know `detail`');
  assert.equal(r.mode, 'database');
  assert.equal(r.thin_unavailable, 'not_supported');
  assert.equal(r.cost.operation, 'search_database');
});

test('search_leads: an EXPLICIT thin against an API without the tier is an error, never realtime', async () => {
  for (const tool of ['search_leads', 'search_companies'] as const) {
    const { tools, calls } = harness([
      TIER_ROUTE,
      { match: /search\/database\//, ...UNSUPPORTED('detail') },
      {
        match: /search\/realtime\//,
        body: { data: { leads: [LEAD_ROW], companies: [] }, meta: { amount_charged: 0.04 } },
      },
    ]);
    const args =
      tool === 'search_leads'
        ? { job_titles: ['CEO'], detail: 'thin' }
        : { industries: ['Software Development'], detail: 'thin' };
    const r = await tools[tool](args, EXTRA);
    assert.equal(r.isError, true, tool);
    assert.ok(!calls.some(c => /realtime/.test(c.url)), `${tool} escalated to realtime over \`detail\``);
    assert.match(out(r).next_step, /Free rows .* are not available for this account/, tool);
  }
});

test('search_leads: an EXPLICIT thin with a realtime-only filter is an error, never a billed escalation', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, ...UNSUPPORTED('changed_jobs') },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'], changed_jobs: true, detail: 'thin' }, EXTRA);
  assert.equal(r.isError, true);
  assert.ok(!calls.some(c => /realtime/.test(c.url)));
});

test('search_leads: rows are labelled free only when the API confirms thin (meta.free_tier)', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.01 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.equal(r.cost.operation, 'search_database', 'billed rows must not be reported as search_thin');
  assert.equal(r.free_tier, undefined);
});

const THIN_REFUSED = (message: string) => ({
  status: 400,
  body: { status: 'error', status_code: 400, detail: { detail: [message] } },
});

for (const [reason, message] of [
  ['not_enabled', '"thin" search is not enabled. Omit "detail" (or send "full") for billed full rows.'],
  ['custom_contract', '"thin" search is not available on custom-contract accounts; search is priced by your contract.'],
] as const) {
  test(`search_leads: a defaulted thin refused as ${reason} falls back to the 0.9.0 full request`, async () => {
    const { tools, calls } = harness([
      TIER_ROUTE,
      {
        match: /search\/database\/leads\//,
        respond: body =>
          body?.detail === 'thin'
            ? THIN_REFUSED(message)
            : { body: { data: { leads: [LEAD_ROW], results_count: 1 }, meta: { amount_charged: 0.01 } } },
      },
    ]);
    const r = await tools.search_leads({ job_titles: ['CEO'] }, EXTRA);
    assert.notEqual(r.isError, true);
    const sent = calls.filter(c => /search\/database/.test(c.url));
    assert.equal(sent.length, 2);
    assert.equal(sent[0].body.detail, 'thin');
    assert.ok(!('detail' in sent[1].body), 'the retry is exactly the 0.9.0 body');
    assert.equal(out(r).thin_unavailable, reason);
    assert.equal(out(r).cost.operation, 'search_database');
    assert.equal(out(r).cost.amount_charged_usd, 0.01);
    assert.match(out(r).thin_note, /billed/);
  });
}

test('search_leads: an EXPLICIT thin that is refused is an error, never a full-price retry', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\//, ...THIN_REFUSED('"thin" search is not enabled. Omit "detail".') },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'], detail: 'thin' }, EXTRA);
  assert.equal(r.isError, true);
  assert.match(out(r).next_step, /Free rows .* are not available for this account/);
  assert.equal(calls.filter(c => /search/.test(c.url)).length, 1);
});

test('search_leads: thin refused, then a realtime-only filter — auto still escalates as before', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      respond: body =>
        body?.detail === 'thin'
          ? THIN_REFUSED('"thin" search is not available on custom-contract accounts.')
          : UNSUPPORTED('changed_jobs'),
    },
    { match: /search\/realtime\/leads\//, body: { data: { leads: [LEAD_ROW] }, meta: { amount_charged: 0.04 } } },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'], changed_jobs: true }, EXTRA));
  assert.equal(r.mode, 'realtime');
  assert.deepEqual(r.escalated_to_realtime_because, ['changed_jobs']);
  assert.equal(r.thin_unavailable, 'custom_contract');
  assert.equal(calls.filter(c => /search/.test(c.url)).length, 3, 'thin, full, live');
  assert.ok(!('detail' in calls.find(c => /realtime/.test(c.url))!.body));
});

test('search_leads: a thin row with an empty location_name still shows city/country', async () => {
  const row = { ...THIN_LEAD, location_name: null, location_city: null, location_country: 'Germany' };
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      body: {
        data: { leads: [row, { ...row, location_city: 'Dusseldorf' }] },
        meta: { amount_charged: 0, free_tier: FREE_TIER },
      },
    },
  ]);
  const r = out(await tools.search_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.equal(r.leads[0].location, 'Germany');
  assert.equal(r.leads[1].location, 'Dusseldorf, Germany');
});

test('search_companies: thin by default; compact location is built from the HQ fields', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/companies\//,
      body: {
        data: {
          companies: [
            {
              id: '9',
              name: 'Analytical',
              industry: 'Software Development',
              headcount_range: '11-50',
              hq_country: 'United Kingdom',
              hq_city: 'London',
              company_type: 'Privately Held',
              founded_year: 1843,
            },
          ],
          results_count: 1,
        },
        meta: { amount_charged: 0, free_tier: FREE_TIER },
      },
    },
  ]);
  const r = out(await tools.search_companies({ industries: ['Software Development'] }, EXTRA));
  assert.equal(calls.find(c => /search/.test(c.url))!.body.detail, 'thin');
  assert.equal(r.companies[0].location, 'London, United Kingdom');
  assert.equal(r.companies[0].domain, null);
  assert.equal(r.cost.operation, 'search_thin');
});

test('search_leads / search_companies: every thin outcome validates against the strict output schema', async () => {
  // PRO-1717: thinFacts() added detail/free_tier/thin_note/thin_unavailable that
  // SEARCH_OUTPUT did not list, and clients reject extra keys — so the DEFAULT
  // search failed for every account while detail "full" worked.
  const THIN_COMPANY = { id: '9', name: 'Analytical', hq_country: 'United Kingdom' };
  const served = { meta: { amount_charged: 0, free_tier: FREE_TIER } };
  const routesFor = (outcome: 'served' | 'refused') => [
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      respond: (body: any) =>
        body?.detail === 'thin' && outcome === 'refused'
          ? QUOTA_SPENT
          : {
              body:
                body?.detail === 'thin'
                  ? { ...served, data: { leads: [THIN_LEAD], results_count: 1 } }
                  : { data: { leads: [LEAD_ROW], results_count: 1 }, meta: { amount_charged: 0.01 } },
            },
    },
    {
      match: /search\/database\/companies\//,
      respond: (body: any) =>
        body?.detail === 'thin' && outcome === 'refused'
          ? QUOTA_SPENT
          : {
              body:
                body?.detail === 'thin'
                  ? { ...served, data: { companies: [THIN_COMPANY], results_count: 1 } }
                  : { data: { companies: [THIN_COMPANY], results_count: 1 }, meta: { amount_charged: 0.01 } },
            },
    },
  ];
  const CASES: Array<[string, 'served' | 'refused', Record<string, unknown>, string | undefined]> = [
    ['default, thin served', 'served', {}, 'thin'],
    ['explicit thin', 'served', { detail: 'thin' }, 'thin'],
    ['explicit full', 'served', { detail: 'full' }, undefined],
    ['default, quota spent -> full', 'refused', {}, 'full'],
  ];
  for (const tool of ['search_leads', 'search_companies'] as const) {
    const filters = tool === 'search_leads' ? { job_titles: ['CEO'] } : { industries: ['Software Development'] };
    for (const [label, outcome, extra, detail] of CASES) {
      const { tools } = harness(routesFor(outcome) as Route[]);
      const res: any = await tools[tool]({ ...filters, ...extra }, EXTRA);
      assert.notEqual(res.isError, true, `${tool} ${label}: ${JSON.stringify(res.structuredContent)}`);
      assert.equal(res.structuredContent.returned, 1, `${tool} ${label}: rows must come back`);
      assert.equal(res.structuredContent.detail, detail, `${tool} ${label}: the case must reach its thin branch`);
      const rejected = await clientRejects(tool, res.structuredContent);
      assert.equal(rejected, null, `${tool} ${label} does not match its outputSchema`);
    }
  }
});

test('count_leads: the next-step estimate mentions the free thin search', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/count/, body: { data: { results_count: 50 }, meta: { amount_charged: 0 } } },
  ]);
  const r = out(await tools.count_leads({ job_titles: ['CEO'] }, EXTRA));
  assert.match(r.next_step_estimate.thin_search, /free/);
});

test('tool metadata meets the Claude directory rules', async () => {
  // claude.com/docs/connectors/building/review-criteria: a title and an explicit
  // readOnlyHint or destructiveHint on every tool, names of 64 characters or
  // fewer, no tool that mixes reads and writes, and descriptions that say what
  // the tool does rather than tell the model how to behave.
  const descriptions: Record<string, string> = {};
  const server: any = {
    registerTool: (name: string, config: any) => (descriptions[name] = String(config.description ?? '')),
  };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  for (const name of TOOL_ORDER) {
    const a = TOOL_META[name].annotations;
    assert.ok(name.length <= 64, `${name} is longer than 64 characters`);
    assert.ok(TOOL_META[name].title.length > 0, `${name} has no title`);
    assert.ok(a.readOnlyHint === true || typeof a.destructiveHint === 'boolean', `${name} needs an explicit hint`);
    const d = descriptions[name];
    assert.ok(d.length > 0, `${name} has no description`);
    for (const banned of [
      /\bALWAYS\b/,
      /\bNEVER\b/,
      /\bDo not\b/,
      /\bYou must\b/i,
      /\bconfirm with the user\b/i,
      /—/,
    ]) {
      assert.ok(!banned.test(d), `${name} description matches ${banned}: ${d}`);
    }
  }
  assert.ok(!TOOL_ORDER.includes('manage_webhooks'), 'the mixed read/write webhook tool is gone');
});

test('list prices are the backend base prices, and descriptions quote them', async () => {
  // PriceSetting on prod, read 2026-10-16 (docs.generect.com/billing/pricing
  // publishes the same). Until 0.13.0 the fallback said $0.02 realtime and
  // $0.0067 cached, so an agent without the account tier quoted too little.
  const expected: Partial<Record<Operation, number>> = {
    count_realtime: 0.04,
    search_realtime: 0.04,
    enrich_realtime: 0.04,
    search_database: 0.02,
    enrich_database: 0.02,
    preview: 0.002,
    email_find: 0.02,
    email_validate: 0.005,
    profile_resolve: 0.0005,
  };
  for (const [op, usd] of Object.entries(expected)) assert.equal(listPrice(op as Operation), usd, op);
  const descriptions: Record<string, string> = {};
  const server: any = {
    registerTool: (name: string, config: any) => (descriptions[name] = String(config.description ?? '')),
  };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  for (const name of ['count_leads', 'count_companies']) {
    assert.match(descriptions[name], /realtime count[^.]*\$0\.04/, name);
  }
  for (const [name, d] of Object.entries(descriptions)) {
    assert.ok(!/\$0\.0067/.test(d), `${name} still quotes the old cached price`);
  }
});

test('webhook input schemas accept what the API accepts, and say so', async () => {
  // The API (webhooks/v1/serializers.py) takes an http or https URL whose host is
  // public, and refuses an empty event list. The schemas and the text must agree.
  const configs: Record<string, any> = {};
  const server: any = { registerTool: (name: string, config: any) => (configs[name] = config) };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  const EVENT = ['email.find.bulk.completed'];
  const ok = (name: string, args: any) => configs[name].inputSchema.safeParse(args).success;
  assert.equal(ok('update_webhook', { id: 'wh_1', events: [] }), false, 'an empty event list is refused');
  assert.equal(ok('update_webhook', { id: 'wh_1', events: EVENT }), true);
  assert.equal(ok('create_webhook', { url: 'https://x.test/hook', events: [] }), false);
  assert.equal(ok('create_webhook', { url: 'http://x.test/hook', events: EVENT }), true, 'http is accepted');
  for (const name of ['create_webhook', 'update_webhook']) {
    const url = z.toJSONSchema(configs[name].inputSchema).properties.url as any;
    assert.match(url.description, /http or https/, `${name} url says which schemes work`);
    assert.doesNotMatch(configs[name].description, /HTTPS/, `${name} does not claim HTTPS only`);
  }
});

// ---------------------------------------------------------------------------
// PRO-1666 QA (Claude connector, 09.11.2026)
// ---------------------------------------------------------------------------

const ACCOUNT_ME: Route = {
  match: /accounts\/me/,
  body: { data: { email: 'a@b.com', credits: { balance: 9.6, used_this_month: 0.4 } } },
};
const apiPrices = (email: number) => ({
  database: { price: 0.005, list_price: 0.02 },
  realtime: { price: 0.03, list_price: 0.04 },
  enrich_database: { price: 0.006, list_price: 0.02 },
  enrich_realtime: { price: 0.035, list_price: 0.04 },
  email_finder: { price: email, list_price: 0.02 },
  email_validation: { price: 0.004, list_price: 0.005 },
  preview: { price: 0.001, list_price: 0.002 },
  profile_resolve: { price: 0.0004, list_price: 0.0005 },
});

test('price book: asks my-tier for api_prices and quotes them over the tier inputs', async () => {
  const { tools, calls } = harness([
    { match: /tiers\/my-tier/, body: { ...TIER, api_prices: apiPrices(0.011) } },
    ACCOUNT_ME,
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.ok(calls.some(c => c.url === 'https://api.test/api/auth/tiers/my-tier/?include=api_prices'));
  // The charge's own number, not tier 3's api_email_finder input (0.02).
  assert.equal(r.your_prices_usd.email_find, 0.011);
  assert.equal(r.your_prices_usd.search_database, 0.005);
  assert.equal(r.your_prices_usd.search_realtime, 0.03);
  assert.equal(r.your_prices_usd.count_realtime, 0.03);
  assert.equal(r.your_prices_usd.enrich_database, 0.006);
  assert.equal(r.your_prices_usd.enrich_realtime, 0.035);
  assert.equal(r.your_prices_usd.profile_resolve, 0.0004);
  assert.equal(r.your_prices_usd.count_database, 0);
  assert.match(r.prices_source, /^account tier 3/);
});

test('price book: a contract account has no tier and is still quoted its own prices', async () => {
  const { tools } = harness([
    { match: /tiers\/my-tier/, body: { current_tier: null, spend_tiers: false, api_prices: apiPrices(0.01) } },
    ACCOUNT_ME,
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.your_prices_usd.email_find, 0.01);
  // Every billable operation is the account's own, enrich included: no list price under that label.
  assert.equal(r.your_prices_usd.enrich_database, 0.006);
  assert.equal(r.your_prices_usd.profile_resolve, 0.0004);
  assert.match(r.prices_source, /^account prices \(negotiated/);
});

test('price book: without a tier, prices that do not cover every operation are list prices, said as such', async () => {
  const partial: any = apiPrices(0.01);
  delete partial.enrich_database;
  const { tools } = harness([
    {
      match: /tiers\/my-tier/,
      body: { current_tier: null, contract: { api_prices: apiPrices(0.009) }, api_prices: partial },
    },
    ACCOUNT_ME,
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.your_prices_usd.email_find, listPrice('email_find'));
  assert.match(r.prices_source, /^published list prices/);
});

test('price book: a null or empty price is no price, never $0', async () => {
  const holes: any = apiPrices(0.01);
  holes.preview = { price: null, list_price: 0.002 };
  const { tools } = harness([{ match: /tiers\/my-tier/, body: { current_tier: null, api_prices: holes } }, ACCOUNT_ME]);
  const r = out(await tools.get_balance({}, EXTRA));
  // Incomplete without a tier: the honest fallback, not a free preview.
  assert.equal(r.your_prices_usd.preview, listPrice('preview'));
  assert.match(r.prices_source, /^published list prices/);
  const tiered = harness([
    {
      match: /tiers\/my-tier/,
      body: { current_tier: { name: '2', service_prices: { api_preview: '' } }, api_prices: holes },
    },
    ACCOUNT_ME,
  ]);
  const t = out(await tiered.tools.get_balance({}, EXTRA));
  assert.equal(t.your_prices_usd.preview, listPrice('preview'));
  assert.equal(t.your_prices_usd.email_find, 0.01);
});

test('price book: a price written as a decimal string still counts, as before 0.13.3', async () => {
  const { tools } = harness([
    {
      match: /tiers\/my-tier/,
      body: {
        current_tier: {
          name: '3',
          service_prices: {
            api_cached: '0.0100',
            api_preview: '1E-3',
            api_email_finder: '.01',
            api_email_validation: '5.',
            api_profile_resolve: 'n/a',
            api_realtime: '0x10',
          },
        },
      },
    },
    ACCOUNT_ME,
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.your_prices_usd.search_database, 0.01);
  assert.equal(r.your_prices_usd.preview, 0.001);
  assert.equal(r.your_prices_usd.email_find, 0.01);
  assert.equal(r.your_prices_usd.email_validate, 5);
  // Not a decimal: the list price, never NaN, $0 or 16.
  assert.equal(r.your_prices_usd.profile_resolve, listPrice('profile_resolve'));
  assert.equal(r.your_prices_usd.search_realtime, listPrice('search_realtime'));
  const strings: any = Object.fromEntries(
    Object.entries(apiPrices(0.01)).map(([key, value]) => [key, { ...value, price: String(value.price) }]),
  );
  const contract = harness([
    { match: /tiers\/my-tier/, body: { current_tier: null, api_prices: strings } },
    ACCOUNT_ME,
  ]);
  const c = out(await contract.tools.get_balance({}, EXTRA));
  assert.equal(c.your_prices_usd.email_find, 0.01);
  assert.match(c.prices_source, /^account prices/);
});

test('price book: a tier without a name is still a tier', async () => {
  const { tools } = harness([
    {
      match: /tiers\/my-tier/,
      body: { current_tier: { name: null, service_prices: TIER.current_tier.service_prices } },
    },
    ACCOUNT_ME,
  ]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.match(r.prices_source, /^account tier \?/);
});

test('price book: a refused my-tier is still list prices, said as such', async () => {
  const { tools } = harness([{ match: /tiers\/my-tier/, status: 401, body: { detail: 'Invalid token.' } }, ACCOUNT_ME]);
  const r = out(await tools.get_balance({}, EXTRA));
  assert.equal(r.your_prices_usd.email_find, listPrice('email_find'));
  assert.match(r.prices_source, /^published list prices/);
});

test('preview_leads: a preview row (first_name, last_name, title) comes back with a full name and a job title', async () => {
  const row = {
    id: 'ACwAAP1',
    first_name: 'Ana',
    last_name: 'Silva',
    title: 'CTO',
    company_name: 'Klarwerk',
    location: 'Berlin, Germany',
  };
  const { tools } = harness([
    TIER_ROUTE,
    { match: /preview\/leads/, body: { data: { leads: [row] }, meta: { amount_charged: 0.002 } } },
  ]);
  const r = out(await tools.preview_leads({ job_titles: ['CTO'], limit_by: 1 }, EXTRA));
  assert.equal(r.leads[0].full_name, 'Ana Silva');
  assert.equal(r.leads[0].job_title, 'CTO');
  assert.equal(r.leads[0].id, 'ACwAAP1');
});

const JOBS = [
  {
    job_title: 'Founder, CEO',
    company_name: 'Generect',
    job_started_on: 'Nov 2021',
    job_ended_on: null,
    job_still_working: true,
    company_description: 'x'.repeat(2000),
    job_description: 'y'.repeat(500),
  },
  {
    job_title: 'Head of Growth',
    company_name: 'Acme',
    job_started_on: 'Mar 2018',
    job_ended_on: 'Oct 2021',
    job_still_working: false,
  },
];

test('enrich_lead: the summary carries a short work history for the profile card', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /enrich\/database\/lead/, body: { data: { ...LEAD_ROW, jobs: JOBS }, meta: { amount_charged: 0.02 } } },
  ]);
  const r = out(await tools.enrich_lead({ linkedin_url: 'https://linkedin.com/in/jordan', mode: 'database' }, EXTRA));
  assert.deepEqual(r.lead.experience, [
    { title: 'Founder, CEO', company_name: 'Generect', started_on: 'Nov 2021', ended_on: null, current: true },
    { title: 'Head of Growth', company_name: 'Acme', started_on: 'Mar 2018', ended_on: 'Oct 2021', current: false },
  ]);
  // Titles and dates only: the descriptions stay out of the model's context.
  assert.ok(!JSON.stringify(r.lead).includes('xxxx'));
  // compact: false is the record as the API sent it.
  const raw = out(await tools.enrich_lead({ id: 'ACwAAA1', mode: 'database', compact: false }, EXTRA));
  assert.equal(raw.lead.jobs.length, 2);
});

test('enrich_lead: a null or a string in jobs is skipped, never an error after the charge', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /enrich\/database\/lead/,
      body: { data: { ...LEAD_ROW, jobs: [null, 'x', JOBS[0]] }, meta: { amount_charged: 0.02 } },
    },
  ]);
  const r = out(await tools.enrich_lead({ linkedin_url: 'https://linkedin.com/in/jordan', mode: 'database' }, EXTRA));
  assert.equal(r.cost.amount_charged_usd, 0.02);
  assert.deepEqual(
    r.lead.experience.map((job: any) => job.title),
    ['Founder, CEO'],
  );
});

test('pricing resource: a contract account reads its negotiated prices, not a tier', async () => {
  const read: Record<string, Function> = {};
  const server: any = {
    registerResource: (name: string, _uri: any, _meta: any, handler: Function) => (read[name] = handler),
  };
  const book = (b: any) => async () => ({ prices: {}, ...b });
  const note = async (b: any) => {
    registerResources(server, {
      fetcher: fetch,
      apiBase: 'https://api.test',
      resolveAuthHeader: async () => 'Token k',
      apiHeaders: () => ({}),
      priceBook: book(b),
      noPeopleData: async () => false,
    });
    const res = await read['generect-pricing'](new URL('generect://account/pricing'), {});
    return JSON.parse(res.contents[0].text).note;
  };
  assert.match(await note({ account_specific: true, tiered: false, tier: null }), /negotiated prices/);
  assert.match(await note({ account_specific: true, tiered: true, tier: '1' }), /account tier/);
  assert.match(await note({ account_specific: false }), /published list prices/);
});

test('get_lead_by_url: the same work history', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /enrich\/(database|realtime)\/lead/,
      body: { data: { ...LEAD_ROW, jobs: JOBS }, meta: { amount_charged: 0.02 } },
    },
  ]);
  const r = out(await tools.get_lead_by_url({ url: 'https://linkedin.com/in/jordan' }, EXTRA));
  assert.equal(r.lead.experience.length, 2);
});

test('filter texts: locations as Generect lists them, sub_industries as the API does it', async () => {
  const shapes: Record<string, any> = {};
  const server: any = { registerTool: (name: string, config: any) => (shapes[name] = config.inputSchema) };
  registerTools(server, (async () => new Response('{}')) as any, 'https://api.test', '');
  // As clients see it: the published JSON Schema.
  const describe = (tool: string, field: string) =>
    String((z.toJSONSchema(shapes[tool]) as any).properties?.[field]?.description ?? '');
  assert.match(describe('count_leads', 'locations'), /"Berlin, Germany"/);
  assert.ok(!/\["United States","Berlin"\]/.test(describe('count_leads', 'locations')));
  assert.match(
    describe('search_companies', 'sub_industries'),
    /Default false: each selected industry also matches its sub-industries/,
  );
  assert.match(describe('search_companies', 'sub_industries'), /true: only the industries named/);
});

// ---------------------------------------------------------------------------
// Credit plans (api_parser PRO-2230)
// ---------------------------------------------------------------------------

const PLAN_CREDITS = {
  plan: 'agency-24k-commit',
  plan_name: 'Agency 24k',
  credits_per_month: 24000,
  credits_spent: 24000,
  credits_remaining: 0,
  renews_at: '2026-12-09T00:24:38+00:00',
  pays_for_api: true,
  weekly_search_rows: { limit: 50000, used: 120, left: 49880, resets_at: '2026-12-07T00:00:00+00:00' },
  extra_usage: false,
};

test('generate_email: a 402 with the plan spent says so, with the plan, and stops', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /email\/find\//,
      status: 402,
      body: {
        status: 'error',
        status_code: 402,
        detail: "Your plan's credits are used up. Turn on extra usage in Billing to keep working from your balance.",
        error: 'extra_usage_off',
        plan_credits: PLAN_CREDITS,
      },
    },
  ]);
  const r = await tools.generate_email({ lead_id: 'ACwAAA1' }, EXTRA);
  const failed = JSON.stringify(out(r));
  assert.match(failed, /extra usage is off/);
  assert.match(failed, /Do not retry/);
  assert.match(failed, /agency-24k-commit/);
});

test('search_leads: any 402 is a funding refusal, whatever its wording', async () => {
  const { tools, calls } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      status: 402,
      body: { status: 'error', status_code: 402, detail: 'NotEnoughCreditsError' },
    },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'], detail: 'full' }, EXTRA);
  assert.equal(r.isError, true);
  assert.match(out(r).next_step, /out of credits/);
  assert.ok(!calls.some(c => /realtime/.test(c.url)));
});

test('search_leads: the week of free full rows spent points at thin and the bigger plan', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/leads\//,
      status: 429,
      body: {
        status: 'error',
        status_code: 429,
        detail: "This week's 50,000 free database search rows on Agency 24k are used up.",
        error: 'weekly_search_limit',
        weekly_search_rows: { limit: 50000, used: 50000, left: 0, resets_at: '2026-12-07T00:00:00+00:00' },
        upgrade: { plan: 'agency-34k-monthly', name: 'Agency 34k', weekly_search_rows: 100000 },
      },
    },
  ]);
  const r = await tools.search_leads({ job_titles: ['CEO'], detail: 'full' }, EXTRA);
  assert.equal(r.isError, true);
  const body = out(r);
  assert.equal(body.reason, 'weekly_search_limit');
  assert.match(body.next_step, /detail "thin"/);
  assert.match(body.next_step, /Agency 34k/);
  assert.equal(body.upgrade.plan, 'agency-34k-monthly');
});

test('get_balance: a credit plan is reported in its own credits beside the wallet', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /accounts\/me\//,
      body: {
        data: { email: 'a@b.c', credits: { wallet_usd: 0.03, plan_usd: 0, perk_usd: 0, plan_credits: PLAN_CREDITS } },
      },
    },
  ]);
  const r = out(await tools.get_balance({ include_prices: false }, EXTRA));
  assert.deepEqual(r.plan_credits, PLAN_CREDITS);
  assert.equal(r.balance_usd, 0.03);
});

test('get_balance: off a plan plan_credits is null; an API before it leaves it out', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    { match: /accounts\/me\//, body: { data: { email: 'a@b.c', credits: { wallet_usd: 5, plan_credits: null } } } },
  ]);
  assert.equal(out(await tools.get_balance({ include_prices: false }, EXTRA)).plan_credits, null);
  const old = harness([
    TIER_ROUTE,
    { match: /accounts\/me\//, body: { data: { email: 'a@b.c', credits: { wallet_usd: 5 } } } },
  ]);
  assert.ok(!('plan_credits' in out(await old.tools.get_balance({ include_prices: false }, EXTRA))));
});

test('credit-plan payloads (PRO-2230) validate against the output schemas clients check', async () => {
  // A client validates structuredContent with additionalProperties: false and turns a key the
  // schema does not list into a protocol error. On 03.12 in Claude Code against the sandbox (the
  // api_parser flag on), get_balance failed for an account on a plan and off one, and every full
  // search on Agency 34k failed with "data must NOT have additional properties", so the agent
  // gave up with no leads.
  const strict = async (name: string, res: any) => {
    assert.notEqual(res?.isError, true, `${name}: ${JSON.stringify(res?.structuredContent)}`);
    assert.equal(await clientRejects(name, res.structuredContent), null, name);
  };
  const WEEK = { limit: 100000, used: 15, left: 99985, resets_at: '2026-12-07T00:00:00+00:00' };

  for (const planCredits of [PLAN_CREDITS, null]) {
    const { tools } = harness([
      TIER_ROUTE,
      {
        match: /accounts\/me\//,
        body: { data: { email: 'a@b.c', credits: { wallet_usd: 5, plan_usd: 1, plan_credits: planCredits } } },
      },
    ]);
    const res = await tools.get_balance({}, EXTRA);
    assert.ok('plan_credits' in out(res));
    await strict('get_balance', res);
  }

  const searches = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/companies\//,
      body: {
        data: { companies: [{ id: '1', name: 'X' }], results_count: 1 },
        meta: { amount_charged: 0, weekly_search_rows: WEEK },
      },
    },
    {
      match: /search\/database\/(leads|company-leads)\//,
      body: { data: { leads: [LEAD_ROW], results_count: 9 }, meta: { amount_charged: 0, weekly_search_rows: WEEK } },
    },
  ]);
  const flat = await searches.tools.search_leads({ job_titles: ['CEO'], detail: 'full' }, EXTRA);
  assert.deepEqual(out(flat).weekly_search_rows, WEEK);
  await strict('search_leads', flat);
  const twoLevel = await searches.tools.search_leads(
    { company_filters: { company_names: ['Accenture', 'Devoteam'] }, job_titles: ['CEO'], detail: 'full' },
    EXTRA,
  );
  assert.deepEqual(out(twoLevel).weekly_search_rows, WEEK);
  await strict('search_leads', twoLevel);
  const companies = await searches.tools.search_companies(
    { industries: ['Staffing and Recruiting'], detail: 'full' },
    EXTRA,
  );
  assert.deepEqual(out(companies).weekly_search_rows, WEEK);
  await strict('search_companies', companies);

  const refused = harness([
    TIER_ROUTE,
    {
      match: /email\/find\//,
      status: 402,
      body: {
        status: 'error',
        status_code: 402,
        detail: "Your plan's credits are used up.",
        error: 'extra_usage_off',
        plan_credits: PLAN_CREDITS,
      },
    },
  ]);
  for (const args of [{ lead_id: 'ACwAAA1' }, { candidates: [{ lead_id: 'ACwAAA1' }, { lead_id: 'ACwAAA2' }] }]) {
    const res = await refused.tools.generate_email(args, EXTRA);
    assert.ok(out(res).refused_for_funds >= 1);
    await strict('generate_email', res);
  }
});

test('generate_email: a "Probably valid" address and the 50-lead bulk cap pass the client schema check', async () => {
  // PRO-2027 has been on in production since 01.12: a "Probably valid" address (email_status
  // catchall_unverified) is delivered free, and the receipt counts it in
  // cost.not_billed_probably_valid. The schema did not list that key. On 03.12 in Claude Code
  // every lookup that returned such an address failed with "data/cost must NOT have additional
  // properties": the agent lost the whole batch of 10, the API had charged for the confirmed
  // addresses in it, and the agent paid for them again on its retries.
  const row = (email: string, status: string) => ({ email, valid_email: email, exist: 'yes', email_status: status });
  const { tools } = harness([
    TIER_ROUTE,
    { match: /email\/find\/bulk\//, body: { data: null, meta: { job_id: 'j', status: 'pending' } } },
    {
      match: /email\/find\/$/,
      respond: (body: any) =>
        body?.lead_id === 'ACwAAA2'
          ? { body: { data: row('b@catchall.test', 'catchall_unverified'), meta: { amount_charged: 0 } } }
          : { body: { data: row('a@verified.test', 'verified'), meta: { amount_charged: 0.0117 } } },
    },
  ]);

  const rejected: string[] = [];
  const check = async (label: string, res: any) => {
    const why = await clientRejects('generate_email', out(res));
    if (why) rejected.push(`${label}: ${why}`);
  };

  const one = await tools.generate_email({ lead_id: 'ACwAAA2' }, EXTRA);
  assert.notEqual(one.isError, true, JSON.stringify(out(one)));
  assert.equal(out(one).cost.not_billed_probably_valid, 1);
  await check('one "Probably valid" lookup', one);

  const batch = await tools.generate_email({ candidates: [{ lead_id: 'ACwAAA1' }, { lead_id: 'ACwAAA2' }] }, EXTRA);
  assert.notEqual(batch.isError, true, JSON.stringify(out(batch)));
  assert.equal(out(batch).requested, 2);
  assert.equal(out(batch).cost.amount_charged_usd, 0.0117);
  assert.equal(out(batch).cost.not_billed_probably_valid, 1);
  await check('a batch with one "Probably valid" address', batch);

  const bulk = await tools.generate_email(
    { candidates: Array.from({ length: 51 }, (_, i) => ({ lead_id: `ACwAAA${i}` })) },
    EXTRA,
  );
  assert.notEqual(bulk.isError, true, JSON.stringify(out(bulk)));
  assert.equal(out(bulk).dropped, 1);
  assert.match(out(bulk).note, /max 50/);
  await check('more than 50 candidates', bulk);

  assert.deepEqual(rejected, []);
});

test('answers that are not errors pass the client schema check: refusals, guards, batches', async () => {
  // The client skips the check only on isError results. A refusal that charged nothing (unknown
  // vocabulary, the spend ceiling, a detail/mode conflict) and a batch answer reach it as
  // successes, so a key their schema does not list turns the refusal into a protocol error and
  // the agent never reads why. Found on 03.12 by a pass over every result() in src/tools.ts.
  const { tools } = harness([
    DEAR_ROUTE,
    {
      match: /\/profile\/resolve\/bulk\//,
      body: {
        data: [RESOLVED, { input: 'not a linkedin reference', error: 'Not a LinkedIn profile URL or id.' }],
        meta: { total: 2, resolved: 1, amount_charged: 0.0005 },
      },
    },
  ]);
  const cases: Array<[string, string, any, (r: any) => void]> = [
    [
      'normalize_profile_url',
      'a batch',
      { profiles: ['https://www.linkedin.com/in/ACwAAA0pmqQBms', 'not a linkedin reference'] },
      r => assert.equal(r.total, 2),
    ],
    [
      'resolve_profile',
      'a batch',
      { profiles: ['https://www.linkedin.com/in/ACwAAA0pmqQBms', 'not a linkedin reference'] },
      r => assert.equal(r.total, 2),
    ],
    [
      'search_leads',
      'detail "thin" in realtime mode',
      { job_titles: ['CEO'], detail: 'thin', mode: 'realtime' },
      r => assert.match(r.why, /only in database mode/),
    ],
    [
      'search_companies',
      'detail "thin" in realtime mode',
      { industries: ['Software Development'], detail: 'thin', mode: 'realtime' },
      r => assert.match(r.why, /only in database mode/),
    ],
    [
      'start_bulk_job',
      'a job above the spend ceiling',
      DEAR_JOB,
      r => assert.equal(r.spend_guard.worst_case_usd, 20),
    ],
    [
      'count_leads',
      'an unknown industry',
      { job_titles: ['CEO'], company_industries: ['Fintech'] },
      r => assert.equal(r.blocked_by_vocabulary.length, 1),
    ],
    [
      'count_companies',
      'a bad headcount bucket',
      { industries: ['Software Development'], headcounts: ['50-200'] },
      r => assert.equal(r.blocked_by_vocabulary.length, 1),
    ],
    [
      'search_leads',
      'an unknown industry',
      { job_titles: ['CEO'], company_industries: ['Fintech'] },
      r => assert.equal(r.blocked_by_vocabulary.length, 1),
    ],
  ];
  const rejected: string[] = [];
  for (const [tool, label, args, reached] of cases) {
    const res: any = await tools[tool](args, EXTRA);
    assert.notEqual(res.isError, true, `${tool}, ${label}: ${JSON.stringify(out(res))}`);
    reached(out(res));
    const why = await clientRejects(tool, out(res));
    if (why) rejected.push(`${tool}, ${label}: ${why}`);
  }
  assert.deepEqual(rejected, []);
});

// ---------------------------------------------------------------------------
// Refusals by `code` (PRO-2526)
// ---------------------------------------------------------------------------
// The API's error handler puts newer refusal reasons in `code` and a readable
// `message` beside `detail` (403 leads_off, account_suspended, API-key refusals).
// Until 0.16.0 only `error` was read, so these reached the model as a bare 403.

test('a 403 leads_off on any people tool becomes plain words and a next step, nothing charged', async () => {
  const message =
    'People data is not available on this account. You can search and enrich companies, and find or verify a work email from a first name, a last name and a company domain.';
  const refusal = {
    status: 403,
    body: { status: 'error', status_code: 403, detail: message, code: 'leads_off', message },
  };
  const { tools } = harness([
    TIER_ROUTE,
    { match: /search\/database\/leads\/$/, ...refusal },
    { match: /enrich\/database\/lead\//, ...refusal },
    { match: /profile\/resolve/, ...refusal },
    { match: /preview\/leads/, ...refusal },
  ]);
  for (const [tool, args] of [
    ['search_leads', { job_titles: ['CEO'], detail: 'thin' }],
    ['enrich_lead', { id: '1' }],
    ['normalize_profile_url', { url: 'https://www.linkedin.com/in/x/' }],
    ['preview_leads', { job_titles: ['CEO'] }],
  ] as const) {
    const res: any = await tools[tool](args, EXTRA);
    assert.equal(res.isError, true, tool);
    const r = out(res);
    assert.equal(r.status, 403, tool);
    assert.equal(r.code, 'leads_off', tool);
    assert.equal(r.reason, 'leads_off', tool);
    assert.equal(r.message, message, tool);
    assert.match(r.next_step, /search companies and count them/, tool);
    assert.match(r.next_step, /generate_email from first_name, last_name and the company domain/, tool);
    assert.equal(r.cost.amount_charged_usd, 0, tool);
    // Google Connected Apps reads only the text: the same JSON must be there.
    assert.equal(JSON.parse(res.content[0].text).code, 'leads_off', tool);
  }
});

test('another refusal keeps its shape and now carries the API code and message', async () => {
  const { tools } = harness([
    TIER_ROUTE,
    {
      match: /search\/database\/companies\/$/,
      status: 403,
      body: {
        status: 'error',
        status_code: 403,
        detail: 'This account is suspended.',
        code: 'account_suspended',
        message: 'This account is suspended.',
      },
    },
  ]);
  const res: any = await tools.search_companies({ industries: ['Software Development'], detail: 'thin' }, EXTRA);
  assert.equal(res.isError, true);
  const r = out(res);
  assert.equal(r.error, 'Generect API responded with 403');
  assert.equal(r.detail, 'This account is suspended.');
  assert.equal(r.code, 'account_suspended');
  assert.equal(r.reason, 'account_suspended');
  assert.equal(r.message, 'This account is suspended.');
  assert.equal(r.next_step, undefined, 'no leads_off advice for a different refusal');
});
