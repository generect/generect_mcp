import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../src/mcp-server.ts';
import { resetPriceBookCache } from '../src/pricing.ts';
import { AI_SEARCH_PROMPTS, DESCRIPTION_SEARCH_PATH, PEOPLE_PROMPTS, resetAccountAccessCache } from '../src/access.ts';
import { TOOL_ORDER } from '../src/tool-meta.ts';
import { audienceView } from '../ui/views.ts';

// PVP-96: asked for "logistics companies in Spain", a model took the industry filter of search_companies in four
// requests of ten, and the person got companies without a website or a reason. An account of the new product (no people
// data) now has one company search, the one in words. Accounts with people data have work built on the old tools:
// theirs stay as they were, and the new one is only listed before the ones about companies.

const AI = 'ai_company_search';
const OLD = 'search_companies';

/** new: no people data; old: with people data. ai: the search in words is open (true), is not (false), or unknown. */
async function connect({ people, ai }: { people: boolean; ai: boolean | 'unknown' }) {
  const urls: string[] = [];
  const api = (async (url: string) => {
    urls.push(String(url));
    const reply = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (/\/users\/me\/$/.test(url)) return reply(200, { id: 1, email: 'someone@acme.test', leads_off: !people });
    // the question whether the search is open, however it is asked
    if (String(url).includes(DESCRIPTION_SEARCH_PATH))
      return ai === 'unknown'
        ? reply(500, {})
        : /access\/$/.test(url)
          ? reply(200, { data: { available: ai } })
          : reply(ai ? 405 : 404, {});
    return reply(200, { data: { results_count: 42, companies: [{ id: '1', name: 'Acme' }] }, meta: { amount_charged: 0 } });
  }) as unknown as typeof fetch;
  const server = createMcpServer(api, 'https://api.test', 'Token someone');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'company-search-first', version: '0' });
  await client.connect(b);
  return { client, urls };
}

async function withAccount<T>(account: Parameters<typeof connect>[0], work: (client: Client, urls: string[]) => Promise<T>) {
  const { client, urls } = await connect(account);
  try {
    return await work(client, urls);
  } finally {
    await client.close();
    resetAccountAccessCache();
  }
}
const listed = (account: Parameters<typeof connect>[0]) =>
  withAccount(account, async client => (await client.listTools()).tools as any[]);
const prompts = (account: Parameters<typeof connect>[0]) =>
  withAccount(account, async client => (await client.listPrompts()).prompts.map(p => p.name));
const names = (tools: any[]) => tools.map(t => t.name);

beforeEach(() => {
  resetPriceBookCache();
  resetAccountAccessCache();
});

test('a new account has one company search, first in its list, and no text names the other', async () => {
  const tools = await listed({ people: false, ai: true });
  assert.equal(tools[0].name, AI);
  assert.ok(!names(tools).includes(OLD));
  assert.ok(!JSON.stringify(tools).includes(OLD), 'a text names a tool the account does not see');
  // nothing else is gone
  const before = await listed({ people: false, ai: false });
  assert.deepEqual(names(tools).slice(1), names(before).filter(n => n !== OLD));
});

test('a new account whose search in words is not open, or cannot be asked about, keeps the filters', async () => {
  for (const ai of [false, 'unknown'] as const) {
    const have = names(await listed({ people: false, ai }));
    assert.ok(have.includes(OLD), String(ai));
    assert.ok(!have.includes(AI), String(ai));
  }
});

test('a client that still has search_companies in its cached list gets its companies', async () => {
  await withAccount({ people: false, ai: true }, async client => {
    const r: any = await client.callTool({ name: OLD, arguments: { industries: ['Software Development'] } });
    assert.notEqual(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).companies[0].name, 'Acme');
  });
});

test('an account with people data keeps every tool it had, word for word, and has the new one before the company tools', async () => {
  const without = await listed({ people: true, ai: false });
  const having = await listed({ people: true, ai: true });
  assert.deepEqual(having.filter(t => t.name !== AI), without);
  // a request for people meets a people tool first, one for companies meets the search in words first
  assert.deepEqual(names(having).slice(0, 3), ['count_leads', AI, 'count_companies']);
  assert.match(having[1].description, /companies and never people.*search_leads/);
  assert.deepEqual(names(without), TOOL_ORDER.filter(n => n !== AI));
  assert.ok(names(without).includes(OLD));
});

test('the prompts about companies go with the search in words, the ones about people with people data', async () => {
  const ai = [...AI_SEARCH_PROMPTS];
  const people = [...PEOPLE_PROMPTS];
  assert.deepEqual(await prompts({ people: false, ai: true }), [...ai, 'spend_report']);
  assert.deepEqual(await prompts({ people: false, ai: false }), ['spend_report']);
  assert.deepEqual(await prompts({ people: true, ai: false }), [...people, 'spend_report']);
  assert.deepEqual(await prompts({ people: true, ai: true }), [...ai, ...people, 'spend_report']);
});

test('the prompts about companies hand over the words of the person and name only what the account has', async () => {
  await withAccount({ people: false, ai: true }, async client => {
    const tools = names((await client.listTools()).tools);
    const text = async (name: string, args: Record<string, string>) =>
      String(((await client.getPrompt({ name, arguments: args })).messages[0].content as any).text);
    const who = 'обсмажувальники кави в Техасі, які продають офісам';
    const found = await text('find_companies', { who, count: '20' });
    assert.match(found, new RegExp(`^Find 20 companies: ${who}$`, 'm'));
    assert.match(found, /Stop at 20 matches/);
    assert.match(await text('find_companies', { who }), /^Find 10 companies: /);
    const customers = await text('find_my_customers', { product: 'accounting software for dentists', where: 'Germany' });
    assert.match(customers, /accounting software for dentists/);
    assert.match(customers, /^Where: Germany$/m);
    assert.doesNotMatch(await text('find_my_customers', { product: 'x' }), /Where:/);
    for (const t of [found, customers]) {
      assert.match(t, /Call ai_company_search/);
      for (const m of t.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g))
        if (TOOL_ORDER.includes(m[0])) assert.ok(tools.includes(m[0]), `${m[0]} is not listed to the account`);
    }
  });
});

test('a count says what the next step costs in the search the account has', async () => {
  const estimate = (account: Parameters<typeof connect>[0]) =>
    withAccount(account, async client => {
      await client.listTools(); // the client then validates the answer against the published schema
      const r: any = await client.callTool({ name: 'count_companies', arguments: { industries: ['Software Development'] } });
      assert.notEqual(r.isError, true);
      return r.structuredContent.next_step_estimate;
    });
  const fresh = await estimate({ people: false, ai: true });
  assert.match(fresh.ai_company_search, /^free without the website check .* 10 for each company that matches/);
  assert.equal(typeof fresh.email_usd_per_valid_email, 'number');
  for (const key of ['thin_search', 'search_usd_per_row', 'search_cost_for', 'all_matches_would_cost_usd'])
    assert.ok(!(key in fresh), `${key} is a price of search_companies`);
  for (const account of [{ people: false, ai: false }, { people: true, ai: true }] as const) {
    const rows = await estimate(account);
    assert.equal(typeof rows.search_usd_per_row, 'number');
    assert.ok(!('ai_company_search' in rows));
  }
});

test('an account with people data is not asked about the search in words by a count', async () => {
  await withAccount({ people: true, ai: true }, async (client, urls) => {
    await client.callTool({ name: 'count_companies', arguments: { industries: ['Software Development'] } });
    assert.ok(!urls.some(url => url.includes(DESCRIPTION_SEARCH_PATH)));
  });
});

test('the count card of a new account says that the first companies are free', () => {
  const card = (next_step_estimate: unknown) =>
    audienceView('count_companies', {}, { results_count: 42, mode: 'database', next_step_estimate });
  assert.match(card({ ai_company_search: 'free without the website check' }), /First 25 companies<\/div><div class="v">Free/);
  assert.match(card({ thin_search: 'free' }), /First 25 companies<\/div><div class="v">Free/);
});
