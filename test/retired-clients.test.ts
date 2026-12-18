import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { clearAuthEnv, VALID_TOKEN_KEY } from './helpers.ts';

// PRO-2468: Generect Prospector, our Chrome extension, was withdrawn. Installed
// copies keep running and would sign in again and get a fresh API key, so its
// callbacks (https://<extension-id>.chromiumapp.org/) are refused at
// registration, at authorize (GET and POST), at the broker, and at the token
// endpoint for both grants. Its clients registered long before this change, so
// they are preloaded into the client store on disk, as on the production host.
// Everyone else, other chromiumapp.org extensions included, must be unaffected.

const STORE = `/tmp/retired-${process.pid}-${Date.now()}`;
const PROSPECTOR_STORE_CB = 'https://jbhiodfokcgbbhmdddadfllcbhijgpfn.chromiumapp.org/';
const PROSPECTOR_DEV_CB = 'https://ccoeocpajcfpooneapmgjoedgeicjoni.chromiumapp.org/';
const OTHER_EXTENSION_CB = 'https://mnopmnopmnopmnopmnopmnopmnopmnop.chromiumapp.org/';
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const PROSPECTOR_CIMD_ID = 'https://prospector.example.test/client.json';
const CONSENT_URL = 'https://app.example.test/authorize/mcp';
const API_BASE = 'https://api.example.test';

const preloaded = [
  { id: 'prospector-store-client', cb: PROSPECTOR_STORE_CB },
  { id: 'prospector-dev-client', cb: PROSPECTOR_DEV_CB },
  { id: PROSPECTOR_CIMD_ID, cb: PROSPECTOR_STORE_CB, metadataUrl: PROSPECTOR_CIMD_ID },
];
writeFileSync(
  `${STORE}-clients.json`,
  JSON.stringify(
    preloaded.map(p => ({
      clientId: p.id,
      clientName: 'Generect Prospector (Chrome extension)',
      redirectUris: [p.cb],
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      metadataUrl: p.metadataUrl,
      createdAt: Date.parse('2026-09-17T15:41:00Z'),
    })),
  ),
);

clearAuthEnv();
process.env.JWT_SIGNING_KEY = 'a-strong-non-default-signing-secret';
process.env.TOKEN_ENCRYPTION_KEY = VALID_TOKEN_KEY;
process.env.OAUTH_BASE_URL = 'https://mcp.example.test';
process.env.MCP_CLIENT_STORE_PATH = `${STORE}-clients.json`;
process.env.MCP_REFRESH_STORE_PATH = `${STORE}-refresh.json`;
process.env.MCP_CONSENT_URL = CONSENT_URL; // production hands consent to the product UI
process.env.GENERECT_API_BASE = API_BASE;
delete process.env.MCP_REDIRECT_POLICY; // the default, open, is what production runs
delete process.env.MCP_ALLOW_ANY_HTTPS_REDIRECT;
delete process.env.GENERECT_API_KEY;

const { createApp } = await import('../src/app.ts');
const storage = await import('../src/auth/storage.ts');
const redirect = await import('../src/auth/redirect.ts');

// Upstream Generect calls the OAuth server makes (token validation, login, key
// minting) go through the global fetch: answer them here and record them, so a
// test can prove a refused client never reached that far.
const upstream: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(API_BASE)) return realFetch(input, init);
  upstream.push(url.slice(API_BASE.length));
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url.includes('/api/auth/users/me/')) return json({ id: 1 });
  if (url.includes('/api/auth/jwt/create/')) return json({ access: 'session-jwt' });
  if (url.includes('/api/auth/api_tokens/') && (init?.method ?? 'GET') === 'GET') return json({ results: [] });
  if (url.includes('/api/auth/api_tokens/')) return json({ token: 'minted-key' }, 201);
  return json({}, 404);
}) as typeof fetch;

let server: Server;
let base: string;

before(async () => {
  const api = (async () =>
    new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  server = createApp(api).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>(r => server.close(() => r()));
  for (const p of [`${STORE}-clients.json`, `${STORE}-refresh.json`]) {
    try {
      unlinkSync(p);
    } catch {}
  }
});

const WITHDRAWN = /Generect Prospector.*withdrawn on 16 December 2026.*app\.generect\.com/s;

async function register(redirectUris: string[]) {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test', redirect_uris: redirectUris }),
  });
  return { status: res.status, body: await res.json() };
}

async function registered(redirectUri: string): Promise<string> {
  const r = await register([redirectUri]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.client_id as string;
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorizeUrl(clientId: string, redirectUri: string) {
  const u = new URL(`${base}/oauth/authorize`);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state: 's',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

async function authorizePost(clientId: string, redirectUri: string, fields: Record<string, string>) {
  const res = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: 's',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      scope: 'generect:api',
      ...fields,
    }).toString(),
  });
  return { status: res.status, text: await res.text() };
}

async function token(params: Record<string, string>) {
  const res = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: await res.json() };
}

/** A code as /oauth/broker would mint it after the user approved in the product UI. */
function issueCode(clientId: string, redirectUri: string) {
  const { verifier, challenge } = pkce();
  const code = storage.createAuthCode({
    clientId,
    redirectUri,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    apiToken: 'user-key',
    userId: 'user-1',
  });
  return { code, verifier };
}

// --- The list itself ------------------------------------------------------------

test('the deny list names the store and dev extension IDs and nothing else on chromiumapp.org', () => {
  for (const cb of [
    PROSPECTOR_STORE_CB,
    PROSPECTOR_DEV_CB,
    'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/',
    'https://JBHIODFOKCGBBHMDDDADFLLCBHIJGPFN.chromiumapp.org/callback?x=1',
    'https://jbhiodfokcgbbhmdddadfllcbhijgpfn.chromiumapp.org./',
  ]) {
    assert.match(redirect.retiredRedirectReason(cb) ?? '', WITHDRAWN, cb);
  }
  for (const cb of [
    OTHER_EXTENSION_CB,
    'https://chromiumapp.org/',
    'https://jbhiodfokcgbbhmdddadfllcbhijgpfn.example.com/',
    CLAUDE_CB,
    'https://linear.app/connect/mcp/callback',
    'https://oauth-redirect.googleusercontent.com/r/generect',
    'http://127.0.0.1:8080/cb',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'not a url',
    '',
  ]) {
    assert.equal(redirect.retiredRedirectReason(cb), null, cb);
  }
  assert.equal(redirect.retiredRedirectReason(undefined), null);
  assert.equal(redirect.retiredRedirectReason(42), null);
});

test('the message is plain: no long dashes, says when and where to go', () => {
  for (const reason of new Set(redirect.RETIRED_REDIRECT_HOSTS.values())) {
    assert.match(reason, WITHDRAWN);
    assert.doesNotMatch(reason, /[\u2013\u2014]/);
  }
});

test('isValidRedirectUri refuses Prospector under both policies; other extensions keep the open policy', () => {
  const prev = process.env.MCP_REDIRECT_POLICY;
  try {
    for (const policy of ['open', 'strict']) {
      process.env.MCP_REDIRECT_POLICY = policy;
      assert.equal(redirect.isValidRedirectUri(PROSPECTOR_STORE_CB), false, policy);
      assert.equal(redirect.isValidRedirectUri(PROSPECTOR_DEV_CB), false, policy);
      assert.equal(redirect.isValidRedirectUri(CLAUDE_CB), true, policy);
    }
    process.env.MCP_REDIRECT_POLICY = 'open';
    assert.equal(redirect.isValidRedirectUri(OTHER_EXTENSION_CB), true);
  } finally {
    if (prev === undefined) delete process.env.MCP_REDIRECT_POLICY;
    else process.env.MCP_REDIRECT_POLICY = prev;
  }
});

test('a stored client is withdrawn when any of its redirect URIs is', () => {
  assert.match(redirect.retiredClientReason({ redirectUris: [CLAUDE_CB, PROSPECTOR_DEV_CB] }) ?? '', WITHDRAWN);
  assert.equal(redirect.retiredClientReason({ redirectUris: [CLAUDE_CB, OTHER_EXTENSION_CB] }), null);
  assert.equal(redirect.retiredClientReason({ redirectUris: [] }), null);
  assert.equal(redirect.retiredClientReason(undefined), null);
});

// --- Registration ---------------------------------------------------------------

test('registration: Prospector callbacks are refused with the withdrawal message', async () => {
  for (const uris of [[PROSPECTOR_STORE_CB], [PROSPECTOR_DEV_CB], [CLAUDE_CB, PROSPECTOR_STORE_CB]]) {
    const r = await register(uris);
    assert.equal(r.status, 400, JSON.stringify(uris));
    assert.equal(r.body.error, 'invalid_redirect_uri');
    assert.match(r.body.error_description, WITHDRAWN);
  }
});

test('registration: another chromiumapp.org extension and claude.ai still register', async () => {
  for (const cb of [OTHER_EXTENSION_CB, CLAUDE_CB]) {
    const r = await register([cb]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.redirect_uris, [cb]);
  }
});

// --- Authorize ------------------------------------------------------------------

test('authorize GET: a Prospector client already in storage gets the withdrawal page, no hand-off', async () => {
  for (const p of preloaded) {
    assert.ok(storage.getClient(p.id), `${p.id} was restored from disk`);
    const res = await fetch(authorizeUrl(p.id, p.cb), { redirect: 'manual' });
    assert.equal(res.status, 403, p.id);
    assert.equal(res.headers.get('location'), null, 'not sent to the consent page');
    assert.match(await res.text(), WITHDRAWN);
  }
});

test('authorize GET: a Prospector callback is refused even under an unknown client_id', async () => {
  const res = await fetch(authorizeUrl('no-such-client', PROSPECTOR_DEV_CB), { redirect: 'manual' });
  assert.equal(res.status, 403);
  assert.match(await res.text(), WITHDRAWN);
});

test('authorize GET: another extension and claude.ai are handed to the consent page as before', async () => {
  for (const cb of [OTHER_EXTENSION_CB, CLAUDE_CB]) {
    const clientId = await registered(cb);
    const res = await fetch(authorizeUrl(clientId, cb), { redirect: 'manual' });
    assert.equal(res.status, 302, cb);
    assert.ok(res.headers.get('location')?.startsWith(`${CONSENT_URL}?handoff=`), cb);
  }
});

test('authorize POST: Prospector is refused before any login, token check or key minting', async () => {
  upstream.length = 0;
  for (const fields of [{ email: 'user@example.com', password: 'pw' }, { api_token: 'pasted-key' }]) {
    const r = await authorizePost('prospector-store-client', PROSPECTOR_STORE_CB, fields);
    assert.equal(r.status, 403);
    assert.match(r.text, WITHDRAWN);
    assert.doesNotMatch(r.text, /code=/);
  }
  assert.deepEqual(upstream, [], 'no call reached Generect');
});

test('authorize POST: claude.ai and another extension still sign in and get a code', async () => {
  for (const cb of [CLAUDE_CB, OTHER_EXTENSION_CB]) {
    upstream.length = 0;
    const clientId = await registered(cb);
    const r = await authorizePost(clientId, cb, { email: `user-${cb.length}@example.com`, password: 'pw' });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.match(r.text, /code=/);
    assert.ok(
      upstream.some(u => u.startsWith('/api/auth/api_tokens/')),
      'the key was minted as before',
    );
  }
});

// --- Broker (product-UI consent) ------------------------------------------------

test('broker: no code for a Prospector hand-off, a claude.ai hand-off still completes', async () => {
  const handoff = (clientId: string, redirectUri: string) =>
    storage.createHandoff({
      clientId,
      clientName: 'x',
      redirectUri,
      codeChallenge: pkce().challenge,
      codeChallengeMethod: 'S256',
      scope: 'generect:api',
      state: 's',
    });
  const broker = async (id: string) => {
    const res = await fetch(`${base}/oauth/broker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handoff: id, api_token: 'consent-minted-key' }),
    });
    return { status: res.status, body: await res.json() };
  };

  const refused = await broker(handoff('prospector-dev-client', PROSPECTOR_DEV_CB));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'unauthorized_client');
  assert.match(refused.body.error_description, WITHDRAWN);

  const clientId = await registered(CLAUDE_CB);
  const ok = await broker(handoff(clientId, CLAUDE_CB));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(new URL(ok.body.redirect_url).searchParams.get('code'));
});

// --- Token endpoint -------------------------------------------------------------

test('token, authorization_code: refused for Prospector clients', async () => {
  for (const p of preloaded.slice(0, 2)) {
    const { code, verifier } = issueCode(p.id, p.cb);
    const r = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: p.cb,
      client_id: p.id,
    });
    assert.equal(r.status, 400, p.id);
    assert.equal(r.body.error, 'unauthorized_client');
    assert.match(r.body.error_description, WITHDRAWN);
    assert.equal(r.body.access_token, undefined);
  }
});

test('token, authorization_code: another extension and claude.ai still get tokens', async () => {
  for (const cb of [OTHER_EXTENSION_CB, CLAUDE_CB]) {
    const clientId = await registered(cb);
    const { code, verifier } = issueCode(clientId, cb);
    const r = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: cb,
      client_id: clientId,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.access_token && r.body.refresh_token);
  }
});

test('token, refresh_token: live Prospector refresh tokens stop yielding access tokens', async () => {
  for (const p of preloaded.slice(0, 2)) {
    const refresh = storage.createRefreshToken({ clientId: p.id, userId: 'u', apiToken: 'user-key' });
    for (let i = 0; i < 2; i++) {
      const r = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: p.id });
      assert.equal(r.status, 400, `${p.id} attempt ${i + 1}`);
      assert.equal(r.body.error, 'unauthorized_client');
      assert.match(r.body.error_description, WITHDRAWN);
      assert.equal(r.body.access_token, undefined);
    }
  }
});

test('token, refresh_token: another extension and claude.ai still refresh and rotate', async () => {
  for (const cb of [OTHER_EXTENSION_CB, CLAUDE_CB]) {
    const clientId = await registered(cb);
    const refresh = storage.createRefreshToken({ clientId, userId: 'u', apiToken: 'user-key' });
    const r = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.access_token);
    assert.notEqual(r.body.refresh_token, refresh, 'rotated as before');
  }
});
