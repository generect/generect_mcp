import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createMcpServer } from '../src/mcp-server.ts';
import { resetPriceBookCache } from '../src/pricing.ts';
import { DESCRIPTION_SEARCH_ACCESS_PATH, DESCRIPTION_SEARCH_PATH, resetAccountAccessCache } from '../src/access.ts';
import { accountMoney } from '../src/account-money.ts';

// PVP-137: what a model reads about Generect on an account of the new app, and what it can
// therefore tell the person who has just connected. On 25.12.2026 that first answer named a
// phone lookup that did not exist, a "pricier live mode", a $5 ceiling and "a $0 wallet".

const SEARCH_PLAN = {
  family: 'search',
  plan: 'free',
  plan_name: 'Free',
  trial: false,
  credits_per_month: 1250,
  credits_spent: 40,
  credits_remaining: 1210,
  renews_at: '2027-01-01T00:00:00Z',
  costs: { match: 10, listed: 2, answer: 2 },
  pays_for_api: false,
};

type Call = { url: string; body: any };
interface Setup {
  leadsOff?: boolean;
  /** accounts/me `credits.plan_credits`. */
  plan?: unknown;
  /** Answers of the API by URL, before the ones below. */
  answer?: (url: string, body: any) => { status?: number; body: unknown } | undefined;
}

const price = (usd: number) => ({ price: usd, list_price: usd });

async function connect({ leadsOff = true, plan = null, answer }: Setup = {}) {
  const calls: Call[] = [];
  const api = (async (url: string, init: any = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), body });
    const reply = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const own = answer?.(String(url), body);
    if (own) return reply(own.status ?? 200, own.body);
    if (/\/users\/me\/$/.test(url)) return reply(200, { id: 1, email: 'new@account.test', leads_off: leadsOff });
    if (String(url).endsWith(DESCRIPTION_SEARCH_ACCESS_PATH)) return reply(200, { data: { available: leadsOff } });
    if (/tiers\/my-tier/.test(url))
      return reply(200, {
        current_tier: { name: 'Tier 0', service_prices: {} },
        api_prices: {
          database: price(0.02),
          realtime: price(0.04),
          enrich_database: price(0.02),
          enrich_realtime: price(0.04),
          email_finder: price(0.02),
          email_validation: price(0.005),
          phones: price(0.4), // the API still sends it
          preview: price(0.002),
          profile_resolve: price(0.0005),
        },
      });
    if (/accounts\/me\/$/.test(url))
      return reply(200, {
        data: {
          email: 'new@account.test',
          credits: { balance: 0, wallet_usd: 0, perk_usd: 9.91, plan_usd: 0, used_this_month: 0, plan_credits: plan },
          preview_tier: false,
        },
      });
    return reply(200, { data: { results_count: 42 }, meta: { amount_charged: 0 } });
  }) as unknown as typeof fetch;
  const server = createMcpServer(api, 'https://api.test', 'Token new-account');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'new-account-test', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let body: any = r.structuredContent;
    if (!body) {
      try {
        body = JSON.parse(r.content[0].text);
      } catch {
        body = r.content[0].text;
      }
    }
    return { isError: r.isError === true, body };
  };
  return { client, calls, call, close: () => client.close() };
}

beforeEach(() => {
  resetPriceBookCache();
  resetAccountAccessCache();
});

/** Every text of a listed tool a model reads: title, description, input descriptions. */
function toolTexts(tool: any): string {
  const texts: string[] = [tool.title, tool.annotations?.title, tool.description];
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries<any>(node)) {
      if (k === 'description' && typeof v === 'string') texts.push(v);
      else walk(v);
    }
  };
  walk(tool.inputSchema);
  return texts.join('\n');
}

test('a new account: the search by description comes first, and no text sells what the account does not have', async () => {
  const { client, close } = await connect();
  try {
    const { tools } = await client.listTools();
    assert.equal(tools[0].name, 'ai_company_search');
    assert.equal(tools.length, 14, 'the fifteen of the Claude directory listing, less search_companies (PVP-96)');
    const misleading =
      /phone|realtime|real-time|\blive\b|people data|people access|confirm_spend|ceiling|\btier\b|wallet|negotiated|grants?\b|DEPRECATED|Alias for|most expensive/i;
    for (const tool of tools as any[]) {
      const hit = toolTexts(tool).match(misleading);
      assert.equal(hit, null, `${tool.name} says "${hit?.[0]}"`);
      assert.equal(tool.title, tool.annotations.title);
      const inputs = Object.keys(tool.inputSchema.properties ?? {});
      for (const hidden of ['mode', 'confirm_spend_usd']) assert.ok(!inputs.includes(hidden), `${tool.name}.${hidden}`);
      for (const [name, prop] of Object.entries<any>(tool.inputSchema.properties ?? {}))
        assert.ok(prop.description || tool.name.includes('webhook'), `${tool.name}.${name} has a description`);
      for (const name of tool.inputSchema.required ?? []) assert.ok(inputs.includes(name), `${tool.name}: ${name}`);
    }
  } finally {
    await close();
  }
});

test('a new account: vocabularies of people filters are not listed', async () => {
  const open = await connect({ leadsOff: false });
  const all = (await open.client.listResources()).resources.map(r => r.uri);
  await open.close();
  resetAccountAccessCache();
  const { client, close } = await connect();
  try {
    const uris = (await client.listResources()).resources.map(r => r.uri);
    const gone = all.filter(uri => !uris.includes(uri));
    assert.deepEqual(gone.sort(), [
      'generect://vocabulary/follower-ranges',
      'generect://vocabulary/functions',
      'generect://vocabulary/seniorities',
    ]);
    assert.ok(uris.includes('generect://vocabulary/industries'));
  } finally {
    await close();
  }
});

test('an account with people data keeps the realtime mode, its filters and its texts', async () => {
  const { client, close } = await connect({ leadsOff: false });
  try {
    const { tools } = await client.listTools();
    const search: any = tools.find(t => t.name === 'search_companies');
    for (const input of ['mode', 'confirm_spend_usd']) assert.ok(search.inputSchema.properties[input], input);
    assert.match(toolTexts(search), /Realtime only/);
    assert.ok(tools.some(t => t.name === 'search_leads'));
    for (const tool of tools as any[]) assert.doesNotMatch(toolTexts(tool), /phone/i, tool.name);
  } finally {
    await close();
  }
});

for (const leadsOff of [true, false]) {
  test(`find_phone is gone for an account ${leadsOff ? 'without' : 'with'} people data: a plain answer, no API call`, async () => {
    const { client, call, calls, close } = await connect({ leadsOff });
    try {
      assert.ok(!(await client.listTools()).tools.some(t => t.name === 'find_phone'));
      const before = calls.length;
      const r = await call('find_phone', { lead_id: 'x' });
      assert.equal(r.isError, true);
      assert.match(r.body, /no longer finds phone numbers/);
      assert.match(r.body, /nothing was charged/);
      assert.equal(calls.length, before);
    } finally {
      await close();
    }
  });
}

test('get_balance on a new account: plan credits, one balance, only the prices it can pay', async () => {
  const { call, close } = await connect({ plan: SEARCH_PLAN });
  try {
    const { body, isError } = await call('get_balance');
    assert.equal(isError, false);
    assert.deepEqual(body.plan_credits, {
      plan: 'Free',
      credits_left: 1210,
      credits_per_month: 1250,
      renews_at: '2027-01-01T00:00:00Z',
      credits_per_matching_company: 10,
    });
    assert.equal(body.balance_usd, 9.91);
    for (const key of ['grants_usd', 'preview_tier']) assert.ok(!(key in body), key);
    assert.deepEqual(body.your_prices_usd, {
      search_database: 0.02,
      enrich_database: 0.02,
      email_find: 0.02,
      email_validate: 0.005,
    });
    assert.equal(body.prices_source, 'account prices');
    assert.equal((await call('health')).body.balance_usd, 9.91);
  } finally {
    await close();
  }
});

test('get_balance on a new account: an API that does not send the plan leaves it out', async () => {
  const { call, close } = await connect({ plan: null });
  try {
    const { body } = await call('get_balance');
    assert.ok(!('plan_credits' in body));
    assert.equal(body.balance_usd, 9.91);
  } finally {
    await close();
  }
});

test('get_balance on an account with people data is what it was, without the phone price', async () => {
  const { call, close } = await connect({ leadsOff: false, plan: null });
  try {
    const { body } = await call('get_balance');
    assert.equal(body.balance_usd, 0);
    assert.equal(body.grants_usd, 9.91);
    assert.equal(body.preview_tier, false);
    assert.equal(body.plan_credits, null);
    assert.equal(body.your_prices_usd.search_realtime, 0.04);
    assert.equal(body.your_prices_usd.preview, 0.002);
    assert.ok(!('phone_find' in body.your_prices_usd));
    assert.match(body.prices_source, /^account tier/);
    assert.equal((await call('health')).body.balance_usd, 0);
  } finally {
    await close();
  }
});

test('the account resources say the same as get_balance', async () => {
  const { client, close } = await connect({ plan: SEARCH_PLAN });
  try {
    const read = async (uri: string) => JSON.parse(((await client.readResource({ uri })).contents[0] as any).text);
    const prices = await read('generect://account/pricing');
    assert.deepEqual(Object.keys(prices.prices_usd).sort(), [
      'email_find',
      'email_validate',
      'enrich_database',
      'search_database',
    ]);
    assert.ok(!('tier' in prices));
    const balance = await read('generect://account/balance');
    assert.equal(balance.balance_usd, 9.91);
    assert.equal(balance.plan_credits.credits_left, 1210);
    assert.ok(!('credits' in balance));
  } finally {
    await close();
  }
});

test('search_companies on a new account never goes on with billed rows by itself', async () => {
  const spent = {
    status: 429,
    body: { detail: 'Daily free search quota reached (2000 thin rows). It resets at 00:00 UTC.' },
  };
  for (const leadsOff of [true, false]) {
    resetPriceBookCache();
    resetAccountAccessCache();
    const { call, calls, close } = await connect({
      leadsOff,
      answer: (url, body) => {
        if (!/search\/database\/companies\/$/.test(url)) return undefined;
        return body?.detail === 'thin'
          ? spent
          : { body: { data: { companies: [{ id: 'c' }], results_count: 1 }, meta: { amount_charged: 0.02 } } };
      },
    });
    try {
      const r = await call('search_companies', { industries: ['Software Development'], limit_by: 1 });
      const searches = calls.filter(c => /companies\/$/.test(c.url) && !c.url.endsWith(DESCRIPTION_SEARCH_PATH));
      if (leadsOff) {
        assert.equal(r.isError, true, JSON.stringify(r.body));
        assert.match(r.body.next_step, /free rows .* are used up; nothing was charged/);
        assert.equal(searches.length, 1);
      } else {
        assert.equal(r.isError, false, JSON.stringify(r.body));
        assert.equal(searches.length, 2, 'the old behaviour: goes on with billed rows and says so');
      }
    } finally {
      await close();
    }
  }
});

test('generate_email explains "Probably valid" only beside such an address', async () => {
  const email = (status: string) => ({
    body: {
      data: { email: 'ada@example.test', valid_email: 'ada@example.test', email_status: status },
      meta: { amount_charged: status === 'verified' ? 0.02 : 0 },
    },
  });
  for (const [status, explained] of [
    ['verified', false],
    ['catchall_unverified', true],
  ] as const) {
    resetPriceBookCache();
    const { call, close } = await connect({
      answer: url => (/email\/find\/$/.test(url) ? email(status) : undefined),
    });
    try {
      const { body } = await call('generate_email', {
        first_name: 'Ada',
        last_name: 'Quaxley',
        domain: 'example.test',
      });
      if (explained) assert.match(body.note, /"Probably valid"/);
      else assert.equal(body.note, undefined);
    } finally {
      await close();
    }
  }
});

test('a 402 names what is used up: the balance in dollars, or the credits of the plan', async () => {
  const refusal = (plan: unknown, detail: string) => ({
    status: 402,
    body: { status: 'error', status_code: 402, detail, plan_credits: plan },
  });
  const money = await connect({
    answer: url => (/enrich\//.test(url) ? refusal(SEARCH_PLAN, 'Insufficient funds in the account.') : undefined),
  });
  const company = await money.call('enrich_company', { domain: 'example.test' });
  await money.close();
  assert.equal(company.isError, true);
  assert.match(company.body.next_step, /^The balance in dollars/);
  assert.match(company.body.next_step, /credits of the plan pay only for ai_company_search/);
  assert.equal(company.body.plan_credits.credits_left, 1210);

  resetPriceBookCache();
  resetAccountAccessCache();
  const spent = { ...SEARCH_PLAN, credits_spent: 1250, credits_remaining: 0 };
  const credits = await connect({
    answer: (url, body) =>
      body && String(url).includes('/search/ai/') ? refusal(spent, 'You have no credits left this month.') : undefined,
  });
  const search = await credits.call('ai_company_search', { query: 'bakeries in Lviv' });
  await credits.close();
  assert.equal(search.isError, true);
  assert.match(search.body.next_step, /credits for this month are used up; new ones come on 2027-01-01/);
});

test('accountMoney: unknown amounts stay unknown, a trial is named', () => {
  assert.equal(accountMoney({ credits: {} }, true).balance_usd, null);
  assert.equal(accountMoney({ credits: { balance: 3 } }, true).balance_usd, 3);
  assert.equal(accountMoney({ credits: { wallet_usd: 1.5, perk_usd: 0.25, plan_usd: 0 } }, true).balance_usd, 1.75);
  const trial: any = accountMoney({ credits: { plan_credits: { ...SEARCH_PLAN, trial: true } } }, true);
  assert.equal(trial.plan_credits.trial, true);
  // A plan of another kind is passed on as the API describes it.
  const other = { family: 'web', plan_name: 'Growth' };
  assert.deepEqual((accountMoney({ credits: { plan_credits: other } }, true) as any).plan_credits, other);
});
