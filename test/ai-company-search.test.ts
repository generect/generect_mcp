import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.ts';
import {
  createDescriptionSearchAccess,
  DESCRIPTION_SEARCH_ACCESS_PATH,
  DESCRIPTION_SEARCH_PATH,
  resetAccountAccessCache,
} from '../src/access.ts';
import { LISTED_TOOLS } from './helpers.ts';

// PVP-20: ai_company_search, on the production Express app. The API opens
// this search account by account, and only those accounts may see the tool. The key
// names the account: open-… has it, covered-… has it and no people data, broken-…
// gets a 500, the rest do not have it.

const TOOL = 'ai_company_search';
const SEARCH = `https://api.generect.com${DESCRIPTION_SEARCH_PATH}`;
const ACCESS = `https://api.generect.com${DESCRIPTION_SEARCH_ACCESS_PATH}`;

const company = (id: string, name: string) => ({
  id,
  name,
  domain: `${name.toLowerCase()}.example`,
  industry: 'Dairy Product Manufacturing',
  headcount_range: '11-50',
  hq_city: 'Lyon',
  hq_country: 'France',
  fit: 'yes',
});
const FOUND = {
  data: {
    request_id: 'req-1',
    status: 'ok',
    message: '',
    companies: [company('1', 'Ovens'), company('2', 'Quiet'), company('3', 'Chevre'), company('4', 'Maybe'), company('5', 'Tomme')],
    has_more: true,
    filters: { description: 'Makes cheese', countries: ['France'] },
    not_applied: ['export to CSV'],
    warnings: [],
  },
  meta: { amount_charged: 0 },
};
const check = (id: string, verdict: string, probability: number | null, more = {}) => ({
  company_id: id,
  verdict,
  probability,
  site: 'ok',
  line: '',
  quote: '',
  english: '',
  source: null,
  source_url: null,
  ...more,
});
// In the order the websites were read, not the order of the search.
const CHECKED = {
  data: [
    check('5', 'match', 0.8),
    check('1', 'no', 0.03),
    check('3', 'match', 0.98, {
      line: 'Makes goat cheese from its own herd',
      quote: 'Nous fabriquons des fromages de chèvre.',
      english: 'We make goat cheeses.',
      source_url: 'https://chevre.example/',
    }),
    check('2', 'unknown', null),
    check('4', 'unsure', 0.5),
  ],
  meta: { amount_charged: 0 },
};

type Answer = { status: number; body: unknown };
let search: Answer;
let checks: Answer;
/** Does the API have the access path (PVP-87)? Before it, a GET of the search told. */
let hasAccessPath: boolean;
const seen: Array<{ method: string; url: string; key: string; body: any }> = [];

const api = (async (url: string, init: any = {}) => {
  const key = (new Headers(init.headers ?? {}).get('authorization') ?? '').replace(/^Token /, '');
  const method = init.method ?? 'GET';
  seen.push({ method, url: String(url), key, body: init.body ? JSON.parse(init.body) : null });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (String(url).endsWith('/api/auth/users/me/'))
    return json(200, { id: 1, email: 'a@b.test', leads_off: key.startsWith('covered') });
  if (String(url).includes(DESCRIPTION_SEARCH_PATH)) {
    if (key.startsWith('broken')) return json(500, { detail: 'boom' });
    const open = /^(open|covered)/.test(key);
    if (hasAccessPath && String(url) === ACCESS) return json(200, { data: { available: open } });
    if (!open || String(url) === ACCESS) return json(404, { detail: 'Not found.' });
    if (method === 'GET') return json(405, { detail: 'Method "GET" not allowed.' });
    const { status, body } = String(url).endsWith('/check/') ? checks : search;
    return json(status, body);
  }
  return json(200, { data: {}, meta: { amount_charged: 0 } });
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
  resetAccountAccessCache();
  seen.length = 0;
  hasAccessPath = true;
  search = { status: 200, body: FOUND };
  checks = { status: 200, body: CHECKED };
});

async function withClient<T>(key: string, work: (client: Client) => Promise<T>, mode: any = 'legacy'): Promise<T> {
  const client = new Client({ name: 'description-search-test', version: '0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
  try {
    return await work(client);
  } finally {
    await client.close();
  }
}
const names = (key: string, mode?: any) =>
  withClient(key, async client => (await client.listTools()).tools.map(t => t.name), mode);
// The client lists the tools first, so it validates the answer against the published output schema.
const call = (args: Record<string, unknown>, key = 'open-1') =>
  withClient(key, async client => {
    await client.listTools();
    return (await client.callTool({ name: TOOL, arguments: args })) as any;
  });
const posts = () => seen.filter(s => s.method === 'POST' && s.url.includes(DESCRIPTION_SEARCH_PATH));

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
  const era = typeof mode === 'string' ? '2025-11-25' : mode.pin;
  test(`${era}: only an account that has the search sees the tool`, async () => {
    assert.ok((await names('open-1', mode)).includes(TOOL));
    for (const key of ['other-1', 'broken-1']) assert.deepEqual(await names(key, mode), [...LISTED_TOOLS], key);
    // the question searches and costs nothing, and "no" is an answer, not an error of the API
    assert.equal(posts().length, 0);
    assert.ok(!seen.some(s => s.url === SEARCH));
  });
}

test('an API without the access path is asked the old way', async () => {
  hasAccessPath = false;
  assert.ok((await names('open-1')).includes(TOOL));
  assert.deepEqual(await names('other-1'), [...LISTED_TOOLS]);
  assert.deepEqual(
    seen.filter(s => s.url === ACCESS || s.url === SEARCH).map(s => [s.key, s.method, s.url]),
    [
      ['open-1', 'GET', ACCESS],
      ['open-1', 'GET', SEARCH],
      ['other-1', 'GET', ACCESS],
      ['other-1', 'GET', SEARCH],
    ],
  );
});

test('an account without people data can have it too', async () => {
  const listed = await names('covered-1');
  assert.ok(listed.includes(TOOL));
  assert.ok(!listed.includes('search_leads'));
});

test('the API is asked once per account, and one account never gets the answer of another', async () => {
  for (const key of ['open-1', 'other-1', 'open-1', 'other-1']) {
    assert.equal((await names(key)).includes(TOOL), key === 'open-1', key);
  }
  const asked = seen.filter(s => s.url === ACCESS).map(s => s.key);
  assert.deepEqual(asked.sort(), ['open-1', 'other-1']);
});

test('an API that does not answer keeps the tool hidden, and is asked again soon', async () => {
  let clock = 0;
  // What the access path answers, and a GET of the search behind it.
  let access: Response | null = null;
  let old: number | null = null;
  const flaky = (async (url: string) => {
    if (String(url).endsWith(DESCRIPTION_SEARCH_ACCESS_PATH)) {
      if (access) return access;
    } else if (old) return new Response('{}', { status: old });
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const { isOpen } = createDescriptionSearchAccess(flaky, 'https://api.test', { now: () => clock });
  assert.equal(await isOpen('Token k'), null);
  for (const [status, body, behind, open] of [
    [401, '{}', 405, null],
    [429, '{}', 405, null],
    [500, '{"data": {"available": true}}', 405, null],
    [200, '{"data": {"available": true}}', null, true],
    [200, '{"data": {"available": false}}', 405, false],
    [200, '{"data": {"available": "yes"}}', null, null],
    [200, '{}', null, null],
    [200, 'null', null, null],
    [200, '<html>', null, null],
    [404, '{}', 405, true],
    [404, '{}', 404, false],
    [404, '{}', 429, null],
    [404, '{}', null, null],
  ] as const) {
    clock += 10 * 60 * 1000;
    access = new Response(body, { status });
    old = behind;
    assert.equal(await isOpen('Token k'), open, `${status} ${body}, then ${behind}`);
  }
});

test('the likeliest company first, each with what its website says', async () => {
  const r = await call({ query: 'small companies in France that make cheese' });
  assert.notEqual(r.isError, true, JSON.stringify(r.content));
  const out = r.structuredContent;
  assert.deepEqual(
    out.companies.map((c: any) => [c.name, c.verdict]),
    [
      ['Chevre', 'match'],
      ['Tomme', 'match'],
      ['Maybe', 'unsure'],
      ['Quiet', 'unknown'],
      ['Ovens', 'no'],
    ],
  );
  const { probability, line, quote, quote_in_english, source_url, domain, location } = out.companies[0];
  assert.deepEqual(
    { probability, line, quote, quote_in_english, source_url, domain, location },
    {
      probability: 0.98,
      line: 'Makes goat cheese from its own herd',
      quote: 'Nous fabriquons des fromages de chèvre.',
      quote_in_english: 'We make goat cheeses.',
      source_url: 'https://chevre.example/',
      domain: 'chevre.example',
      location: 'Lyon, France',
    },
  );
  assert.deepEqual(out.filters, { description: 'Makes cheese', countries: ['France'] });
  assert.deepEqual(out.not_applied, ['export to CSV']);
  assert.equal(out.cost.amount_charged_usd, 0);
  assert.deepEqual(
    posts().map(p => [p.url, p.body]),
    [
      [SEARCH, { query: 'small companies in France that make cheese', limit_by: 10, offset_by: 0 }],
      [`${SEARCH}req-1/check/`, { company_ids: ['1', '2', '3', '4', '5'] }],
    ],
  );
});

test('the next page carries everything the first one was asked with', async () => {
  const filters = { description: 'Makes cheese', countries: ['France'], some_new_filter: ['x'] };
  const args = { query: 'cheese', limit_by: 5, offset_by: 5, filters, check_websites: false };
  const r = await call(args);
  assert.deepEqual(posts()[0].body, { query: 'cheese', limit_by: 5, offset_by: 5, filters });
  assert.equal(posts().length, 1, 'no website is read');
  assert.deepEqual(r.structuredContent.next_page_args, { ...args, offset_by: 10 });
  assert.equal(r.structuredContent.companies[0].name, 'Ovens', "the API's own order");
  assert.equal('verdict' in r.structuredContent.companies[0], false);
});

test('what the API charges is reported, the search and the check together', async () => {
  search = { status: 200, body: { ...FOUND, meta: { amount_charged: 0.01 } } };
  checks = { status: 200, body: { ...CHECKED, meta: { amount_charged: 0.25 } } };
  assert.equal((await call({ query: 'cheese' })).structuredContent.cost.amount_charged_usd, 0.26);
});

test('a check that fails leaves the companies, without verdicts', async () => {
  checks = { status: 503, body: { detail: 'Try again in a minute.' } };
  const out = (await call({ query: 'cheese' })).structuredContent;
  assert.equal(out.returned, 5);
  assert.equal(out.not_checked, 'Try again in a minute.');
  assert.equal(out.cost.amount_charged_usd, 0);
  checks = { status: 404, body: { detail: 'Not found.' } }; // the check is released apart from the search
  const later = (await call({ query: 'cheese' })).structuredContent;
  assert.equal(later.returned, 5);
  assert.match(later.not_checked, /could not be checked/);
});

test('a request that is not a company search is answered with why, and nothing is checked', async () => {
  const declined = { request_id: 'req-2', status: 'declined', message: 'Describe companies.', companies: [], has_more: false, filters: {} };
  search = { status: 200, body: { data: declined, meta: { amount_charged: 0 } } };
  const out = (await call({ query: 'verify my emails' })).structuredContent;
  assert.deepEqual([out.status, out.message, out.returned], ['declined', 'Describe companies.', 0]);
  assert.equal(posts().length, 1);
});

test('an account without it that calls it anyway is told so, not "nothing found"', async () => {
  const r = await call({ query: 'cheese' }, 'other-1');
  assert.equal(r.isError, true);
  assert.match(JSON.parse(r.content[0].text).error, /not available on this account/);
});

test('a refusal for want of money keeps its own words', async () => {
  search = { status: 402, body: { detail: 'Insufficient funds.' } };
  const r = await call({ query: 'cheese' });
  assert.equal(r.isError, true);
  assert.match(JSON.parse(r.content[0].text).next_step, /out of credits/);
});

// PVM-26: an account of the new plans pays in credits, and the API says so on each row of the check.
test('credits the API took are named in cost, next to the dollars', async () => {
  checks = {
    status: 200,
    body: { ...CHECKED, data: CHECKED.data.map((row, i) => ({ ...row, credits: i === 0 ? 10 : 0 })) },
  };
  const { cost, not_checked } = (await call({ query: 'cheese makers in France' })).structuredContent;
  assert.match(cost.billed, /^10 credits of the plan/);
  assert.equal(cost.amount_charged_usd, 0);
  assert.equal(not_checked, undefined);
});

test('no credits on the rows: cost says nothing about credits', async () => {
  const { cost } = (await call({ query: 'cheese makers in France' })).structuredContent;
  assert.equal(cost.billed, 'as the API reports for the search and the website check');
});

test('companies the API stopped reading are named, with the reason', async () => {
  const [first, ...rest] = CHECKED.data;
  for (const [stopped, reason] of [
    ['credits', /no credits left this month/],
    ['limit', /limit of matches in one search/],
  ] as const) {
    checks = {
      status: 200,
      body: { ...CHECKED, data: [first, ...rest.map(row => ({ company_id: row.company_id, stopped, credits: 0 }))] },
    };
    const { not_checked } = (await call({ query: 'cheese makers in France' })).structuredContent;
    assert.match(not_checked, reason);
    assert.match(not_checked, new RegExp(`^${rest.length} of ${CHECKED.data.length} companies were not checked`));
  }
});
