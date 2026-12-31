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
    companies: [
      company('1', 'Ovens'),
      company('2', 'Quiet'),
      company('3', 'Chevre'),
      company('4', 'Maybe'),
      company('5', 'Tomme'),
    ],
    has_more: false,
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
/** What the API says of the saved search, and whether it takes the number of one alone (pvp-97). */
let saved: Answer;
let numberAlone: 'taken' | 'refused';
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
    if (method === 'GET' && String(url).endsWith('/req-1/')) return json(saved.status, saved.body);
    if (method === 'GET') return json(405, { detail: 'Method "GET" not allowed.' });
    if (numberAlone === 'refused' && !String(url).endsWith('/check/') && !JSON.parse(init.body).query)
      return json(400, { status: 'error', status_code: 400, detail: { query: ['Describe the companies.'] } });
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
  saved = { status: 200, body: { data: { ...FOUND.data, query: 'cheese' } } };
  numberAlone = 'taken';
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
/** What was sent; how long a check may take depends on the clock and is looked at on its own. */
const sent = () =>
  posts().map(p => {
    const { seconds, ...body } = p.body;
    assert.equal(p.url.endsWith('/check/'), seconds >= 40 && seconds <= 45, `${p.url} ${seconds}`);
    return [p.url, body];
  });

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

test('an API without the access path is asked the old way, and not asked for the path again with every account', async () => {
  hasAccessPath = false;
  assert.ok((await names('open-1')).includes(TOOL));
  assert.deepEqual(await names('other-1'), [...LISTED_TOOLS]);
  assert.ok((await names('open-2')).includes(TOOL));
  // One answer more than before 0.19.1 in the log of the API, not one with every connection.
  assert.deepEqual(
    seen.filter(s => s.url === ACCESS || s.url === SEARCH).map(s => [s.key, s.method, s.url]),
    [
      ['open-1', 'GET', ACCESS],
      ['open-1', 'GET', SEARCH],
      ['other-1', 'GET', SEARCH],
      ['open-2', 'GET', SEARCH],
    ],
  );
});

test('an API that got the access path is asked by it within the hour', async () => {
  let clock = 0;
  let hasPath = false;
  const asked: string[] = [];
  const api = (async (url: string) => {
    asked.push(String(url).replace('https://api.test', ''));
    if (!String(url).endsWith(DESCRIPTION_SEARCH_ACCESS_PATH)) return new Response('{}', { status: 405 });
    return hasPath ? new Response('{"data": {"available": true}}') : new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const { isOpen } = createDescriptionSearchAccess(api, 'https://api.test', { now: () => clock });
  assert.equal(await isOpen('Token a'), true);
  hasPath = true;
  clock += 59 * 60 * 1000;
  assert.equal(await isOpen('Token a'), true);
  clock += 2 * 60 * 1000;
  for (const key of ['Token b', 'Token c']) assert.equal(await isOpen(key), true);
  assert.deepEqual(asked, [
    DESCRIPTION_SEARCH_ACCESS_PATH,
    DESCRIPTION_SEARCH_PATH,
    DESCRIPTION_SEARCH_PATH,
    DESCRIPTION_SEARCH_ACCESS_PATH,
    DESCRIPTION_SEARCH_ACCESS_PATH,
  ]);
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

test('the ones that fit first, each with what its website says; the rest are counted', async () => {
  const r = await call({ query: 'small companies in France that make cheese' });
  assert.notEqual(r.isError, true, JSON.stringify(r.content));
  const out = r.structuredContent;
  assert.deepEqual(
    out.companies.map((c: any) => [c.name, c.verdict]),
    [
      ['Chevre', 'match'],
      ['Tomme', 'match'],
      ['Maybe', 'unsure'],
    ],
  );
  assert.match(out.message, /^2 companies that fit, 5 checked\. There are no more companies to check/);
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
  assert.deepEqual(sent(), [
    [SEARCH, { query: 'small companies in France that make cheese', limit_by: 10, offset_by: 0 }],
    [`${SEARCH}req-1/check/`, { company_ids: ['1', '2', '3', '4', '5'] }],
  ]);
});

test('the unsure ones are a few, and a client with the old list of parameters starts where it asks', async () => {
  const many = Array.from({ length: 20 }, (_, n) => String(n + 1));
  const companies = many.map(id => ({ ...FOUND.data.companies[0], id }));
  search = { status: 200, body: { ...FOUND, data: { ...FOUND.data, companies } } };
  checks = { status: 200, body: { ...CHECKED, data: many.map(id => check(id, 'unsure', 0.5)) } };
  const out = (await call({ query: 'cheese', limit_by: 20, offset_by: 40 })).structuredContent;
  assert.equal(out.returned, 15);
  assert.match(out.message, /^0 companies that fit, 20 checked\./);
  assert.deepEqual(posts()[0].body, { query: 'cheese', limit_by: 20, offset_by: 40 });
});

test('a quick list: no website is read, and the next one is asked for by the number of the search', async () => {
  search = { status: 200, body: { ...FOUND, data: { ...FOUND.data, has_more: true } } };
  const filters = { description: 'Makes cheese', countries: ['France'], some_new_filter: ['x'] };
  // a client that still has the old list of parameters
  const r = await call({ query: 'cheese', limit_by: 5, offset_by: 5, filters, check_websites: false });
  assert.deepEqual(posts()[0].body, { query: 'cheese', limit_by: 5, offset_by: 5, filters });
  assert.equal(posts().length, 1, 'no website is read');
  assert.equal(r.structuredContent.companies[0].name, 'Ovens', "the API's own order");
  assert.equal('verdict' in r.structuredContent.companies[0], false);
  const next = r.structuredContent.next_page_args;
  assert.deepEqual(next, { search_id: 'req-1', matches: 5, check_websites: false });
  const more = (await call(next)).structuredContent;
  assert.deepEqual(posts()[1].body, { more_of: 'req-1', limit_by: 5 });
  assert.equal(more.request_id, 'req-1', 'the number stays the one of the first page');
  await call({ query: 'cheese', matches: 1000, check_websites: false });
  assert.equal(posts()[2].body.limit_by, 100);
});

test('"200 more": the number of the search is all that is sent, and the next answer has it too', async () => {
  const more = {
    data: { ...FOUND.data, request_id: 'req-9', companies: FOUND.data.companies.slice(0, 1), has_more: false },
  };
  search = { status: 200, body: more };
  const out = (await call({ search_id: 'req-1', matches: 200 })).structuredContent;
  assert.deepEqual(sent(), [
    [SEARCH, { more_of: 'req-1', limit_by: 25 }],
    [`${SEARCH}req-9/check/`, { company_ids: ['1'] }],
  ]);
  assert.equal(out.request_id, 'req-1');
  assert.deepEqual([out.matched, out.checked, out.returned], [0, 1, 0]);
  assert.equal('next_page_args' in out, false, 'the search is over');
  search = { status: 200, body: { data: { ...more.data, companies: [] } } };
  const none = (await call({ search_id: 'req-1', matches: 200 })).structuredContent;
  assert.match(none.message, /^No more companies were found/);
  assert.deepEqual([none.returned, 'next_page_args' in none, 'not_checked' in none], [0, false, false]);
});

test('an API that takes no number alone (pvp-97 off) is sent the request of the saved search', async () => {
  numberAlone = 'refused';
  const request = { query: 'cheese', filters: FOUND.data.filters, offset_by: 5, more_of: 'req-1' };
  for (const args of [{ matches: 20 }, { matches: 20, check_websites: false }]) {
    seen.length = 0;
    const r = await call({ search_id: 'req-1', ...args });
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    assert.equal(r.structuredContent.request_id, 'req-1');
    const pages = posts().filter(p => p.url === SEARCH);
    assert.deepEqual(
      pages.map(p => p.body),
      [
        { more_of: 'req-1', limit_by: 20 },
        { ...request, limit_by: 20 },
      ],
    );
  }
  saved = { status: 404, body: { detail: 'Not found.' } };
  const gone = await call({ search_id: 'req-1', matches: 20 });
  assert.equal(gone.isError, true);
  assert.match(gone.content[0].text, /There is no such search on this account/);
});

test('the next call is offered with what is still missing', async () => {
  let clock = 0;
  const real = Date.now;
  Date.now = () => (clock += 25_000);
  try {
    search = { status: 200, body: { ...FOUND, data: { ...FOUND.data, has_more: true } } };
    const out = (await call({ query: 'cheese', matches: 25 })).structuredContent;
    assert.deepEqual(out.next_page_args, { search_id: 'req-1', matches: 23 });
    assert.match(out.message, /The search is not over/);
  } finally {
    Date.now = real;
  }
});

test('the counts are fields only for a client that knows them: a cached output schema refuses others', async () => {
  const old = (await call({ query: 'cheese' })).structuredContent;
  assert.ok(!('matched' in old) && !('checked' in old));
  assert.deepEqual((await call({ query: 'cheese', limit_by: 3 })).structuredContent.matched, undefined);
  const known = (await call({ query: 'cheese', matches: 10 })).structuredContent;
  assert.deepEqual([known.matched, known.checked], [2, 5]);
});

test('neither a request nor a number: nothing is sent', async () => {
  const r = await call({ matches: 5 });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /query is the companies wanted/);
  assert.equal(posts().length, 0);
});

test('a number that is no search of the account is said to be one', async () => {
  search = { status: 404, body: { detail: 'Not found.' } };
  const r = await call({ search_id: 'someone-elses' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /There is no such search on this account/);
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
  assert.equal(out.not_checked, '5 of 5 companies were not checked: Try again in a minute.');
  assert.equal('message' in out, false, 'nothing was checked, and not_checked says so');
  assert.equal(out.cost.amount_charged_usd, 0);
  checks = { status: 404, body: { detail: 'Not found.' } }; // the check is released apart from the search
  const later = (await call({ query: 'cheese' })).structuredContent;
  assert.equal(later.returned, 5);
  assert.equal(later.not_checked, '5 of 5 companies were not checked: their websites could not be read.');
});

test('a website that did not open in time: the company is there, last, and is not counted as checked', async () => {
  checks = {
    status: 200,
    body: { ...CHECKED, data: CHECKED.data.map(row => (row.company_id === '1' ? check('1', 'failed', null) : row)) },
  };
  const out = (await call({ query: 'cheese', matches: 10 })).structuredContent;
  assert.deepEqual([out.matched, out.checked, out.returned], [2, 4, 4]);
  assert.equal(out.companies.at(-1).id, '1');
  assert.equal('verdict' in out.companies.at(-1), false);
  assert.equal(out.not_checked, '1 of 5 companies were not checked: their websites did not open in time.');
});

test('a request that is not a company search is answered with why, and nothing is checked', async () => {
  const declined = {
    request_id: 'req-2',
    status: 'declined',
    message: 'Describe companies.',
    companies: [],
    has_more: false,
    filters: {},
  };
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
