import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { setEnv, withEnv } from './helpers.ts';

// PVP-91: the company search at /companies, on the production Express app, for an agent
// whose person has no account. The API here counts the searches of a person like the real
// one: 3 a day, then 429 guest_limit.

const OURS = 'ours-key';
const CONSENT = 'https://app.example/authorize/mcp';
const MCP_BASE = 'https://mcp.example';
const TOOL = 'ai_company_search';
const SEARCH = '/api/v1/search/ai/companies/';

setEnv({
  MCP_GUEST_API_KEY: OURS,
  MCP_CONSENT_URL: CONSENT,
  OAUTH_BASE_URL: MCP_BASE,
  MCP_LOG: '0',
  MCP_AUTHORIZE_RATE_MAX: '1000',
});
const { createApp } = await import('../src/app.ts');
const { GuestDesk, clientNameOf, OPENAI_NETWORKS_URL } = await import('../src/guest.ts');

type Call = { method: string; path: string; key: string; person: string | null; body: any };
const seen: Call[] = [];
let used: Map<string, number>;
let owners: Map<string, string>;
let closed: boolean;
let dayFull: boolean;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const api = (async (url: string, init: any = {}) => {
  if (String(url) === OPENAI_NETWORKS_URL)
    return json(200, { prefixes: [{ ipv4Prefix: '203.0.113.0/28' }, { ipv6Prefix: '2001:db8:aaaa::/48' }] });
  const path = new URL(url).pathname;
  const headers = new Headers(init.headers ?? {});
  const key = (headers.get('authorization') ?? '').replace(/^Token /, '');
  const person = headers.get('x-generect-person');
  const body = init.body ? JSON.parse(init.body) : null;
  seen.push({ method: init.method ?? 'GET', path, key, person, body });
  if (path === '/api/auth/users/me/')
    return key.startsWith('bad') ? json(401, {}) : json(200, { id: 1, email: 'a@b.test' });
  if (!path.startsWith(SEARCH)) return json(200, { data: {}, meta: { amount_charged: 0 } });
  const rest = path.slice(SEARCH.length);
  const claim = /^guest\/([^/]+)\/claim\/$/.exec(rest);
  if (claim) {
    if (key.startsWith('closed')) return json(404, { detail: 'Not found.' });
    if (key.startsWith('broken')) return json(500, { detail: 'boom' });
    let searches = 0;
    for (const [id, owner] of owners) if (owner === `guest:${claim[1]}`) (owners.set(id, key), (searches += 1));
    return json(200, { data: { searches } });
  }
  const check = /^([^/]+)\/check\/$/.exec(rest);
  if (check) return json(200, { data: [{ company_id: '1', verdict: 'match', probability: 0.9 }] });
  let meta: any = { amount_charged: 0 };
  const guest = /^guest\/([0-9a-f-]{36})\/$/.exec(rest)?.[1];
  if (guest) {
    if (key !== OURS || closed) return json(404, { detail: 'Not found.' });
    if (dayFull)
      return json(429, { detail: "You have reached today's limit for the AI company search.", code: 'daily_limit' });
    const count = (used.get(String(person)) ?? 0) + 1;
    if (count > 3)
      return json(429, {
        status: 'error',
        detail: 'The 3 free searches of today are used up. Sign in to keep searching.',
        code: 'guest_limit',
        resets_at: '2026-12-24T00:00:00Z',
      });
    used.set(String(person), count);
    meta = { ...meta, guest: { searches_left: 3 - count, resets_at: '2026-12-24T00:00:00Z' } };
  } else if (key.startsWith('closed')) return json(404, { detail: 'Not found.' });
  const id = `req-${owners.size + 1}`;
  owners.set(id, guest ? `guest:${guest}` : key);
  return json(200, {
    data: {
      request_id: id,
      status: 'ok',
      companies: [{ id: '1', name: 'Ovens' }],
      has_more: Boolean(guest),
      filters: {},
    },
    meta,
  });
}) as unknown as typeof fetch;

let server: Server;
let base: string;
const realFetch = globalThis.fetch;
before(async () => {
  // The OAuth routes ask the API with the global fetch.
  globalThis.fetch = ((url: any, init: any) =>
    new URL(String(url)).origin === 'https://api.generect.com' ? api(url, init) : realFetch(url, init)) as typeof fetch;
  server = createApp(api).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  globalThis.fetch = realFetch;
  return new Promise<void>(r => server.close(() => r()));
});
beforeEach(() => {
  seen.length = 0;
  used = new Map();
  owners = new Map();
  closed = false;
  dayFull = false;
});

type Options = { path?: string; mode?: any; ip?: string; name?: string; headers?: Record<string, string> };
async function connect({
  path = '/companies',
  mode = 'legacy',
  ip = '198.51.100.7',
  name = 'claude-code',
  headers,
}: Options = {}) {
  const client = new Client({ name, version: '1' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + path), {
      requestInit: { headers: { 'x-forwarded-for': ip, ...headers } },
    }),
  );
  return client;
}
const MODERN = { pin: '2026-07-28' };
const search = async (client: Client, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
  (await client.callTool({
    name: TOOL,
    arguments: { query: 'cheese makers', ...args },
    ...(meta ? { _meta: meta } : {}),
  })) as any;
const GUEST = /^\/api\/v1\/search\/ai\/companies\/(guest\/([^/]+)\/)?$/;
const searches = () => seen.filter(call => GUEST.test(call.path));

/** The person opens the link and presses Approve (or Cancel) on the app's consent page. */
async function approve(link: string, apiKey: string | null) {
  assert.ok(link.startsWith(`${MCP_BASE}/connect/`), link);
  const opened = await realFetch(link.replace(MCP_BASE, base), { redirect: 'manual' });
  assert.equal(opened.status, 302);
  const consent = new URL(opened.headers.get('location')!);
  assert.equal(consent.origin + consent.pathname, CONSENT);
  assert.equal(consent.searchParams.get('mcp'), MCP_BASE);
  const handoff = consent.searchParams.get('handoff')!;
  const info: any = await (await realFetch(`${base}/oauth/handoff/${handoff}`)).json();
  const answer = await realFetch(`${base}/oauth/broker`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://app.example' },
    body: JSON.stringify(apiKey === null ? { handoff, deny: true } : { handoff, api_token: apiKey }),
  });
  return { info, status: answer.status, body: (await answer.json()) as any };
}

for (const [era, mode] of [
  ['2025', 'legacy'],
  ['2026-07-28', MODERN],
] as const) {
  test(`${era}: an agent without a key sees one tool and searches at once`, async () => {
    const client = await connect({ mode });
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(tool => tool.name),
      [TOOL],
    );
    assert.match(tools[0].description!, /No account, key or payment is needed/);
    assert.equal('session' in (tools[0].inputSchema.properties as any), mode !== 'legacy');
    const found = await search(client);
    assert.ok(!found.isError);
    const { guest, companies } = found.structuredContent;
    assert.equal(companies[0].verdict, 'match');
    assert.deepEqual([guest.signed_in, guest.searches_left, guest.resets_at], [false, 2, '2026-12-24T00:00:00Z']);
    assert.ok(guest.sign_in_url.startsWith(`${MCP_BASE}/connect/`));
    assert.equal('session' in guest, mode !== 'legacy');
    assert.deepEqual(new Set(seen.map(call => call.key)), new Set([OURS]));
    await client.close();
  });

  test(`${era}: after three searches the agent gets the link, and the approved account takes over`, async () => {
    const client = await connect({ mode });
    let session: string | undefined;
    const next = () => search(client, session ? { session } : {});
    for (const left of [2, 1, 0]) {
      const { guest } = (await next()).structuredContent;
      assert.equal(guest.searches_left, left);
      session = guest.session;
    }
    const refused = await next();
    assert.equal(refused.isError, true);
    const { code, error, sign_in_url, next_step, resets_at } = refused.structuredContent;
    assert.deepEqual([code, resets_at], ['guest_limit', '2026-12-24T00:00:00Z']);
    assert.match(error, /3 free searches/);
    assert.match(next_step, /repeat this same call/);

    const { info, body } = await approve(sign_in_url, 'ann-key');
    assert.equal(info.client_name, 'Claude Code');
    assert.equal(info.redirect_host, 'your chat with Claude Code');
    assert.equal(body.redirect_url, `${MCP_BASE}/connect/done?result=connected`);
    assert.deepEqual([...owners.values()], ['ann-key', 'ann-key', 'ann-key']);

    seen.length = 0;
    const found = await next();
    assert.deepEqual(
      [found.structuredContent.guest.signed_in, found.structuredContent.guest.searches_moved_to_account],
      [true, 3],
    );
    assert.match(found.structuredContent.guest.note, /https:\/\/mcp\.example\/mcp/);
    assert.deepEqual(
      searches().map(call => [call.path, call.key, call.person]),
      [[SEARCH, 'ann-key', null]],
    );
    await client.close();
  });
}

test('2026-07-28: a call reads one page for a guest, and the next one goes on with the same search and session', async () => {
  const client = await connect({ mode: MODERN });
  const { guest, next_page_args } = (await search(client, { matches: 10 })).structuredContent;
  assert.equal(guest.searches_left, 2);
  assert.deepEqual(next_page_args, { search_id: 'req-1', matches: 9, session: guest.session });
  const more = (await client.callTool({ name: TOOL, arguments: next_page_args })) as any;
  assert.equal(more.structuredContent.guest.searches_left, 1);
  assert.deepEqual(
    searches().map(call => [call.path, call.body.more_of]),
    [undefined, 'req-1'].map(id => [`${SEARCH}guest/${guest.session}/`, id]),
  );
  await client.close();
});

test('2026-07-28: without the session the searches are other conversations of the same person', async () => {
  const client = await connect({ mode: MODERN });
  const first = (await search(client)).structuredContent.guest;
  const second = (await search(client)).structuredContent.guest;
  assert.notEqual(first.session, second.session);
  assert.equal(second.searches_left, 1);
  const { next_page_args } = (await search(client, { session: first.session })).structuredContent;
  assert.equal(next_page_args.session, first.session);
  await client.close();
});

test('2026-07-28: a session this server does not know, as after a restart, goes on; nonsense starts a new one', async () => {
  const client = await connect({ mode: MODERN });
  const session = '3f2b8a52-6a35-4b52-9c0e-0a3c1f1c7d11';
  assert.equal((await search(client, { session })).structuredContent.guest.session, session);
  assert.notEqual((await search(client, { session: '../../claim' })).structuredContent.guest.session, '../../claim');
  assert.equal(searches().length, 2);
  assert.ok(searches().every(call => /^[0-9a-f-]{36}$/.test(GUEST.exec(call.path)![2])));
  await client.close();
});

test('an approval opens that one conversation only', async () => {
  const [ann, bob] = [await connect(), await connect()];
  const link = (await search(ann)).structuredContent.guest.sign_in_url;
  const bobs = (await search(bob)).structuredContent.guest.sign_in_url;
  assert.notEqual(link, bobs);
  await approve(link, 'ann-key');
  assert.equal((await search(ann)).structuredContent.guest.signed_in, true);
  assert.equal((await search(bob)).structuredContent.guest.signed_in, false);
  assert.deepEqual([...owners.values()].filter(owner => owner === 'ann-key').length, 2);
  await ann.close();
  await bob.close();
});

test('the link works until it is used, then says so', async () => {
  const client = await connect();
  const link = (await search(client)).structuredContent.guest.sign_in_url;
  const cancelled = await approve(link, null);
  assert.equal(cancelled.body.redirect_url, `${MCP_BASE}/connect/done?result=cancelled`);
  assert.equal((await search(client)).structuredContent.guest.signed_in, false);
  const refused = await approve(link, 'bad-key');
  assert.deepEqual([refused.status, refused.body.error], [400, 'invalid_token']);
  await approve(link, 'ann-key');
  const again = await realFetch(link.replace(MCP_BASE, base), { redirect: 'manual' });
  assert.equal(again.status, 404);
  assert.match(await again.text(), /This link does not work any more/);
  await client.close();
});

test('two approvals of one link: the first account stays', async () => {
  const desk = new GuestDesk({ key: OURS, apiBase: 'https://api.generect.com', baseUrl: MCP_BASE, fetcher: api });
  const caller = desk.caller('198.51.100.7', 'codex', false);
  const code = String(caller.visit(undefined, undefined).receipt({}).sign_in_url).split('/').pop()!;
  const guest = desk.byCode(code)!;
  await desk.signIn(guest, 'ann-key');
  await desk.signIn(guest, 'eve-key');
  assert.equal(caller.visit(undefined, undefined).authorization, 'Token ann-key');
});

test('an account without this search is not taken: the free searches stay', async () => {
  const client = await connect();
  const link = (await search(client)).structuredContent.guest.sign_in_url;
  const { body } = await approve(link, 'closed-key');
  assert.equal(body.redirect_url, `${MCP_BASE}/connect/done?result=closed`);
  assert.equal((await search(client)).structuredContent.guest.searches_left, 1);
  await client.close();
});

test('the searches could not be moved: the account is connected all the same and nothing is promised', async () => {
  const client = await connect();
  await approve((await search(client)).structuredContent.guest.sign_in_url, 'broken-key');
  const { guest } = (await search(client)).structuredContent;
  assert.deepEqual([guest.signed_in, 'searches_moved_to_account' in guest], [true, false]);
  await client.close();
});

test('when the free search is closed the agent is sent to the address with a sign-in', async () => {
  closed = true;
  const client = await connect();
  const refused = await search(client);
  assert.equal(refused.isError, true);
  assert.match(refused.structuredContent.next_step, /https:\/\/mcp\.example\/mcp/);
  await client.close();
});

test('a limit of all the guests together: the person is offered a sign-in, not a limit of theirs', async () => {
  dayFull = true;
  const client = await connect();
  const refused = await search(client);
  assert.equal(refused.isError, true);
  assert.match(refused.structuredContent.error, /^Other people have used up/);
  const { sign_in_url } = refused.structuredContent;
  await approve(sign_in_url, 'ann-key');
  assert.equal((await search(client)).structuredContent.guest.signed_in, true);
  await client.close();
});

test('nothing but the company search answers without an account, and our key stays inside', async () => {
  const client = await connect();
  for (const name of ['search_leads', 'find_phone', 'get_balance', 'create_webhook'])
    await assert.rejects(async () => {
      const answer: any = await client.callTool({ name, arguments: {} });
      if (answer.isError) throw new Error(answer.content[0].text);
    }, /not found|unknown/i);
  assert.deepEqual(seen, []);
  assert.ok(!JSON.stringify(await search(client)).includes(OURS));
  assert.deepEqual((await client.listTools()).tools.length, 1);
  await client.close();
});

test('a client cannot say who the person is', async () => {
  const client = await connect({ headers: { 'x-generect-person': 'f'.repeat(32) } });
  await search(client, { person: 'e'.repeat(32), guest: 'x' }, { 'openai/subject': 'somebody-else' });
  await search(client, {}, { 'openai/subject': 'and-another' });
  const people = new Set(searches().map(call => String(call.person)));
  assert.equal(people.size, 1);
  assert.ok(![...people].some(person => /^(e+|f+)$/.test(person)));
  assert.match([...people][0], /^[0-9a-f]{32}$/);
  await client.close();
});

test('who is one person: an address, an IPv6 network, a user of ChatGPT, a conversation in Claude', async () => {
  const desk = new GuestDesk({ key: OURS, apiBase: '', baseUrl: MCP_BASE, fetcher: api });
  await desk.loadNetworks();
  const same = (a: [string, unknown, string], b: [string, unknown, string]) => desk.person(...a) === desk.person(...b);
  assert.ok(same(['198.51.100.7', undefined, 'g1'], ['::ffff:198.51.100.7', 'x', 'g2']));
  assert.ok(!same(['198.51.100.7', undefined, 'g1'], ['198.51.100.8', undefined, 'g1']));
  assert.ok(same(['2001:db8:1:2::1', undefined, 'g1'], ['2001:db8:1:2:ffff::9', undefined, 'g2']));
  assert.ok(!same(['2001:db8:1:2::1', undefined, 'g1'], ['2001:db8:1:3::1', undefined, 'g1']));
  for (const chatgpt of ['203.0.113.4', '2001:db8:aaaa::5']) {
    assert.ok(same([chatgpt, 'user-1', 'g1'], ['203.0.113.9', 'user-1', 'g2']));
    assert.ok(!same([chatgpt, 'user-1', 'g1'], [chatgpt, 'user-2', 'g1']));
  }
  assert.ok(same(['160.79.104.10', undefined, 'g1'], ['160.79.106.1', undefined, 'g1']));
  assert.ok(!same(['160.79.104.10', undefined, 'g1'], ['160.79.104.10', undefined, 'g2']));
  // A user id that spells an address or another conversation is neither.
  assert.ok(!same(['203.0.113.4', '198.51.100.7', 'g1'], ['198.51.100.7', undefined, 'g1']));
  assert.ok(!same(['203.0.113.4', 'g2', 'g1'], ['203.0.113.4', undefined, 'g2']));
  assert.ok(!desk.person('198.51.100.7', undefined, 'g1').includes('198'));
});

test('one address has 200 requests an hour, the addresses of Claude and ChatGPT and a caller with a key any number', async () => {
  const send = async (ip: string, headers: Record<string, string> = {}) => {
    const res = await realFetch(`${base}/companies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    return { status: res.status, body: await res.text() };
  };
  const many = async (count: number, ip: (n: number) => string) => {
    const statuses = new Set<number>();
    for (let n = 0; n < count; n++) statuses.add((await send(ip(n))).status);
    return [...statuses];
  };
  assert.deepEqual(await many(200, () => '198.51.100.90'), [400]);
  const refused = await send('198.51.100.90');
  assert.equal(refused.status, 429);
  assert.match(refused.body, /mcp\.example\/mcp/);
  assert.notEqual((await send('198.51.100.90', { authorization: 'Bearer ann-key' })).status, 429);
  assert.deepEqual(await many(1, () => '198.51.100.91'), [400]);
  // an IPv6 network is one caller
  assert.deepEqual(await many(200, n => `2001:db8:9:9::${n.toString(16)}`), [400]);
  assert.equal((await send('2001:db8:9:9:ffff::1')).status, 429);
  for (const shared of ['160.79.104.10', '203.0.113.4']) assert.deepEqual(await many(210, () => shared), [400]);
});

test('the ranges of ChatGPT that cannot be read leave the known ones', async () => {
  let answer = json(200, { prefixes: [{ ipv4Prefix: '203.0.113.0/28' }] });
  const desk = new GuestDesk({ key: OURS, apiBase: '', baseUrl: MCP_BASE, fetcher: (async () => answer) as any });
  await desk.loadNetworks();
  for (const bad of [
    json(500, {}),
    json(200, { prefixes: [] }),
    json(200, { prefixes: [{ ipv4Prefix: 'no' }] }),
    new Response('<html>'),
  ]) {
    answer = bad;
    await withEnv({ MCP_LOG: '0' }, () => desk.loadNetworks());
    assert.notEqual(desk.person('203.0.113.4', 'a', 'g'), desk.person('203.0.113.4', 'b', 'g'));
  }
});

test('a guest is forgotten after a day, and there are never too many', () => {
  let now = Date.now();
  const desk = new GuestDesk({ key: OURS, apiBase: '', baseUrl: MCP_BASE, fetcher: api, now: () => now });
  const caller = desk.caller('198.51.100.7', 'cursor-vscode', true);
  const codeOf = (visit: any) => String(visit.receipt({}).sign_in_url).split('/').pop()!;
  const first = caller.visit(undefined, undefined);
  assert.equal(desk.byCode(codeOf(first))!.clientName, 'Cursor');
  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal(desk.byCode(codeOf(first)), null);
  const later = caller.visit(first.session, undefined);
  assert.notEqual(codeOf(later), codeOf(first));
  for (let n = 0; n < 20_050; n++) caller.visit(undefined, undefined);
  assert.equal(desk.byCode(codeOf(later)), null);
  assert.ok((desk as any).guests.size <= 20_000 && (desk as any).codes.size <= 20_000);
});

test('the name on the consent page', () => {
  assert.equal(clientNameOf('claude-code'), 'Claude Code');
  assert.equal(clientNameOf('claude-ai'), 'Claude');
  assert.equal(clientNameOf('openai-mcp'), 'ChatGPT');
  assert.equal(clientNameOf('My Agent 2.0'), 'My Agent 2.0');
  assert.equal(clientNameOf('<img src=x>'), 'img srcx');
  assert.equal(clientNameOf('x'.repeat(100)).length, 40);
  for (const nameless of ['', '   ', '<>', undefined, 7]) assert.equal(clientNameOf(nameless), 'your agent');
});

test('with a key /companies is /mcp', async () => {
  const names = async (path: string) => {
    const client = await connect({ path, headers: { authorization: 'Bearer ann-key' } });
    const { tools } = await client.listTools();
    await client.close();
    return tools.map(tool => tool.name);
  };
  const tools = await names('/companies');
  assert.ok(tools.length > 5);
  assert.deepEqual(tools, await names('/mcp'));
});

test('/mcp still wants a sign-in, and a session of a guest is not one of an account', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const refused = await realFetch(`${base}/mcp`, { method: 'POST', headers, body });
  assert.equal(refused.status, 401);
  assert.match(refused.headers.get('www-authenticate')!, /oauth-protected-resource/);
  const started = await realFetch(`${base}/companies`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'curl', version: '1' } },
    }),
  });
  const session = started.headers.get('mcp-session-id')!;
  assert.match(await started.text(), /no account, key or payment is needed/);
  const at = (path: string, extra: Record<string, string>) =>
    realFetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body });
  assert.equal((await at('/companies', { 'mcp-session-id': session })).status, 200);
  assert.equal((await at('/mcp', { 'mcp-session-id': session, authorization: 'Bearer k' })).status, 400);
  assert.equal((await at('/companies', { 'mcp-session-id': 'gone' })).status, 404);
  assert.equal((await at('/companies', {})).status, 400);
  assert.equal((await realFetch(`${base}/companies`, { headers })).status, 405);
  const ended = await realFetch(`${base}/companies`, {
    method: 'DELETE',
    headers: { ...headers, 'mcp-session-id': session },
  });
  assert.equal(ended.status, 200);
  assert.equal((await at('/companies', { 'mcp-session-id': session })).status, 404);
});

test('the pages after the consent say what happened and nothing from the address', async () => {
  const page = async (query: string) => (await realFetch(`${base}/connect/done${query}`)).text();
  assert.match(await page('?result=connected'), /You are connected/);
  assert.match(await page('?result=cancelled'), /Not connected/);
  assert.match(await page('?result=closed'), /Not open for this account yet/);
  assert.ok(!(await page('?result=<script>')).includes('<script>'));
  assert.match(await page('?result=__proto__'), /You are connected/);
});

test('without the guest key, or without the consent page, there is no such address', async () => {
  for (const missing of ['MCP_GUEST_API_KEY', 'MCP_CONSENT_URL'])
    await withEnv({ [missing]: undefined }, async () => {
      const plain = createApp(api).listen(0, '127.0.0.1');
      await new Promise(r => plain.once('listening', r));
      const at = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
      assert.equal((await realFetch(`${at}/companies`, { method: 'POST' })).status, 404);
      assert.equal((await realFetch(`${at}/connect/done`)).status, 404);
      await new Promise<void>(r => plain.close(() => r()));
    });
});
