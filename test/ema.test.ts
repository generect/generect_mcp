import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SignJWT, generateKeyPair, exportJWK, importJWK, type JWK } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { clearAuthEnv, VALID_TOKEN_KEY } from './helpers.ts';

// Claude auto-connect (Enterprise Managed Auth): the JWT bearer grant against
// https://claude.com/docs/connectors/building/enterprise-managed-auth. One case
// per check in "Validate the identity assertion" and per item of "Cases to
// check before launch". jwt.ts caches its signing key at module scope, so the
// environment is set before anything under src/ is imported.

clearAuthEnv();
process.env.JWT_SIGNING_KEY = 'a-strong-non-default-signing-secret';
process.env.TOKEN_ENCRYPTION_KEY = VALID_TOKEN_KEY;
process.env.OAUTH_BASE_URL = 'https://mcp.example.test';
delete process.env.GENERECT_API_KEY;
delete process.env.MCP_EMA_CLIENT_IDS;
delete process.env.MCP_EMA_ACCESS_TOKEN_TTL_SECONDS;
// Not a number on purpose, see the GenerectEmaDirectory test.
process.env.MCP_UPSTREAM_TIMEOUT_MS = '15s';

const ema = await import('../src/auth/ema.ts');
const { verifyAccessToken, extractApiToken } = await import('../src/auth/jwt.ts');
const { getAuthorizationServerMetadata } = await import('../src/auth/asm.ts');
const { createApp } = await import('../src/app.ts');
const { resetPriceBookCache } = await import('../src/pricing.ts');

const AS_ISSUER = 'https://mcp.example.test';
const RESOURCE = 'https://mcp.example.test/mcp';
const CLAUDE = ema.CLAUDE_PUBLIC_CLIENT_ID;
const ISS = 'https://identity.anthropic.com/issuers/iss_team_a';
const ISS_B = 'https://identity.anthropic.com/issuers/iss_team_b';
const JWKS_URI = 'https://identity.anthropic.com/issuers/iss_team_a/jwks.json';

const es = await generateKeyPair('ES256', { extractable: true });
const rs = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('ES256', { extractable: true });
const esJwk: JWK = { ...(await exportJWK(es.publicKey)), kid: 'es-1', alg: 'ES256', use: 'sig' };
const rsJwk: JWK = { ...(await exportJWK(rs.publicKey)), kid: 'rs-1', alg: 'RS256', use: 'sig' };
const otherJwk: JWK = { ...(await exportJWK(other.publicKey)), kid: 'es-2', alg: 'ES256', use: 'sig' };

// --- fakes -----------------------------------------------------------------

interface World {
  keySets: JWK[][]; // what each successive JWKS fetch returns (last one repeats)
  configIssuer?: string;
  fetches: string[];
  registered: Map<string, string>; // iss -> team id
  memberRefusal?: string;
  resolveCalls: number;
  memberCalls: Array<{ assertion: string; clientId: string }>;
}

let world: World;
let nowMs: number;

function freshWorld(): World {
  return {
    keySets: [[esJwk, rsJwk]],
    fetches: [],
    registered: new Map([[ISS, 'team-a']]),
    resolveCalls: 0,
    memberCalls: [],
  };
}

const fetcher = async (url: string) => {
  world.fetches.push(url);
  if (url.endsWith('/.well-known/openid-configuration')) {
    const iss = url.slice(0, -'/.well-known/openid-configuration'.length);
    return {
      body: { issuer: world.configIssuer ?? iss, jwks_uri: JWKS_URI },
      headers: new Headers({ 'cache-control': 'max-age=300' }),
    };
  }
  const n = world.fetches.filter(u => u === JWKS_URI).length;
  const set = world.keySets[Math.min(n - 1, world.keySets.length - 1)];
  return { body: { keys: set }, headers: new Headers({ 'cache-control': 'public, max-age=600' }) };
};

const directory = {
  async resolveWorkspace(q: { iss: string; audTenant?: string }) {
    world.resolveCalls++;
    const team = world.registered.get(q.iss);
    if (!team) throw new ema.EmaGrantError('invalid_grant', 'No Generect team trusts this issuer.');
    if (q.audTenant && q.audTenant !== team) throw new ema.EmaGrantError('invalid_grant', 'tenant mismatch');
    return { workspaceId: team, trustedIssuers: [q.iss] };
  },
  async memberToken(q: { assertion: string; clientId: string }) {
    world.memberCalls.push(q);
    if (world.memberRefusal) throw new ema.EmaGrantError('access_denied', world.memberRefusal);
    return { apiToken: 'member-api-key', userId: 'user-1', workspaceId: 'team-a' };
  },
};

function deps() {
  return {
    directory,
    keys: new ema.IssuerKeys(fetcher, () => nowMs),
    jtis: new ema.JtiStore(1000, () => nowMs),
    now: () => nowMs,
  };
}

let d: ReturnType<typeof deps>;
beforeEach(() => {
  world = freshWorld();
  nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  d = deps();
  delete process.env.MCP_EMA_CLIENT_IDS;
});

let jtiSeq = 0;
async function assertion(
  over: Record<string, unknown> = {},
  opts: { key?: any; alg?: string; kid?: string; typ?: string | null; header?: Record<string, unknown> } = {},
) {
  const now = Math.floor(nowMs / 1000);
  const claims: Record<string, unknown> = {
    iss: ISS,
    sub: 'abcdefghijklmnopqrstuvwxyz',
    email: 'alex@example.com',
    aud: [AS_ISSUER],
    client_id: CLAUDE,
    scope: 'generect:api',
    iat: now,
    exp: now + 45,
    jti: `jti-${jtiSeq++}`,
    ...over,
  };
  for (const [k, v] of Object.entries(claims)) if (v === undefined) delete claims[k];
  const alg = opts.alg ?? 'ES256';
  const header: Record<string, unknown> = { alg, kid: opts.kid ?? (alg === 'RS256' ? 'rs-1' : 'es-1') };
  if (opts.typ !== null) header.typ = opts.typ ?? 'oauth-id-jag+jwt';
  Object.assign(header, opts.header ?? {});
  return new SignJWT(claims as any)
    .setProtectedHeader(header as any)
    .sign(opts.key ?? (alg === 'RS256' ? rs.privateKey : es.privateKey));
}

async function exchange(a: string, extra: { clientId?: string; resource?: unknown } = {}) {
  return ema.exchangeAssertion(
    { assertion: a, clientId: 'clientId' in extra ? extra.clientId : CLAUDE, resource: extra.resource },
    d,
  );
}

async function refused(p: Promise<unknown>, error: string, match?: RegExp) {
  await assert.rejects(p, (e: any) => {
    assert.ok(e instanceof ema.EmaGrantError, `expected EmaGrantError, got ${e}`);
    assert.equal(e.error, error, e.description);
    if (match) assert.match(e.description, match);
    return true;
  });
}

// --- the happy path ------------------------------------------------------------

test('a registered issuer signs the member in, with resource and without it', async () => {
  for (const resource of [RESOURCE, undefined]) {
    const r = await exchange(await assertion(), { resource });
    assert.equal(r.expiresIn, 3600);
    assert.equal(r.scope, 'generect:api');
    assert.equal(r.workspaceId, 'team-a');
    const p = await verifyAccessToken(r.accessToken);
    assert.ok(p, 'the access token verifies like an interactive one');
    assert.equal(extractApiToken(p!), 'member-api-key');
    assert.equal(p!.sub, 'ema:user-1');
    assert.equal((p as any).exp - (p as any).iat, 3600, 'short-lived: no refresh token backs it');
  }
  assert.equal(world.memberCalls.length, 2);
  assert.equal(world.memberCalls[0].clientId, CLAUDE);
});

test('RS256 is accepted as well as ES256, and aud may be a plain string', async () => {
  await exchange(await assertion({ aud: AS_ISSUER }, { alg: 'RS256' }));
});

test('the resource comparison ignores a trailing slash, host case and a default port', async () => {
  for (const resource of [
    'https://mcp.example.test/mcp/',
    'https://MCP.Example.Test/mcp',
    'https://mcp.example.test:443/mcp',
  ]) {
    await exchange(await assertion(), { resource });
  }
});

test('keys are cached between requests and refetched for an unknown kid (rotation)', async () => {
  world.keySets = [[esJwk], [esJwk, otherJwk]];
  await exchange(await assertion());
  await exchange(await assertion());
  assert.equal(world.fetches.filter(u => u === JWKS_URI).length, 1, 'cached');
  nowMs += 31_000; // past the refetch floor
  await exchange(await assertion({}, { key: other.privateKey, kid: 'es-2' }));
  assert.equal(world.fetches.filter(u => u === JWKS_URI).length, 2, 'refetched once for the new kid');
});

test('the token endpoint lifetime is configurable and capped at a day', async () => {
  process.env.MCP_EMA_ACCESS_TOKEN_TTL_SECONDS = '999999';
  try {
    assert.equal(ema.emaAccessTokenTtlSeconds(), 86400);
    process.env.MCP_EMA_ACCESS_TOKEN_TTL_SECONDS = 'nonsense';
    assert.equal(ema.emaAccessTokenTtlSeconds(), 3600);
  } finally {
    delete process.env.MCP_EMA_ACCESS_TOKEN_TTL_SECONDS;
  }
});

// --- cases to check before launch -------------------------------------------

test('refused: an iss no workspace registered, checked before any key is fetched', async () => {
  await refused(exchange(await assertion({ iss: ISS_B })), 'invalid_grant', /No Generect team/);
  assert.deepEqual(world.fetches, [], 'no key fetch for an unregistered issuer');
});

test('refused: an iss that differs from a registered one only in its path', async () => {
  await refused(exchange(await assertion({ iss: `${ISS}x` })), 'invalid_grant');
  await refused(
    exchange(await assertion({ iss: 'https://identity.anthropic.com/issuers/iss_team_a/sub' })),
    'invalid_grant',
  );
  assert.deepEqual(world.fetches, []);
});

test('refused: an iss the workspace removed or replaced', async () => {
  await exchange(await assertion());
  world.registered = new Map([[ISS_B, 'team-a']]); // the admin replaced ISS with ISS_B
  await refused(exchange(await assertion()), 'invalid_grant');
});

test('refused: the workspace answer must itself list the issuer exactly', async () => {
  const loose = {
    ...d,
    directory: { ...directory, resolveWorkspace: async () => ({ workspaceId: 'team-a', trustedIssuers: [`${ISS}/`] }) },
  };
  await refused(
    ema.exchangeAssertion({ assertion: await assertion(), clientId: CLAUDE, resource: undefined }, loose),
    'invalid_grant',
    /not a trusted issuer/,
  );
  assert.deepEqual(world.fetches, []);
});

test('refused: an aud_tenant naming a workspace that has not registered the iss', async () => {
  await refused(exchange(await assertion({ aud_tenant: 'team-z' })), 'invalid_grant');
  await exchange(await assertion({ aud_tenant: 'team-a' }));
});

test('refused: an assertion presented a second time', async () => {
  const a = await assertion();
  await exchange(a);
  await refused(exchange(a), 'invalid_grant', /already used/);
});

test('refused: an aud that is not this authorization server', async () => {
  await refused(exchange(await assertion({ aud: 'https://evil.example' })), 'invalid_grant', /audience/);
  await refused(exchange(await assertion({ aud: `${AS_ISSUER}/` })), 'invalid_grant', /audience/);
  await refused(exchange(await assertion({ aud: [AS_ISSUER, 'https://other.example'] })), 'invalid_grant', /audience/);
});

test('refused with invalid_target: a resource that is not this server', async () => {
  for (const resource of [
    'https://other.example/mcp',
    'https://mcp.example.test/other',
    'not a url',
    'https://mcp.example.test/mcp#x',
  ]) {
    await refused(exchange(await assertion(), { resource }), 'invalid_target');
  }
  await refused(exchange(await assertion({ resource: 'https://other.example/mcp' })), 'invalid_target');
  await refused(exchange(await assertion({ resource: ['https://other.example/mcp'] })), 'invalid_target');
  await refused(exchange(await assertion({ resource: [RESOURCE, 'https://other.example/mcp'] })), 'invalid_target');
  await refused(exchange(await assertion({ resource: 42 })), 'invalid_target');
  await refused(exchange(await assertion({ resource: [42] })), 'invalid_target');
  await exchange(await assertion({ resource: [RESOURCE] }));
  await refused(exchange(await assertion(), { resource: [RESOURCE, RESOURCE] }), 'invalid_request');
});

test('refused: the member lookup (unverified address, not a member) is passed on', async () => {
  world.memberRefusal = 'alex@example.com has not verified the email address of their Generect account.';
  await refused(exchange(await assertion()), 'access_denied', /verified/);
});

// --- the remaining checks ------------------------------------------------------

test('refused: issuers that are not Claude issuer URLs, without asking the API', async () => {
  for (const iss of [
    'https://identity.anthropic.com.evil.example/issuers/x',
    'https://identity.anthropic.com:8443/issuers/x',
    'http://identity.anthropic.com/issuers/x',
    'https://IDENTITY.anthropic.com/issuers/x',
    'https://identity.anthropic.com/issuers/x/',
    'https://identity.anthropic.com/issuers/x?y=1',
    'https://identity.anthropic.com/other/x',
    'https://acme.okta.com/oauth2/default',
  ]) {
    await refused(exchange(await assertion({ iss })), 'invalid_grant', /Claude-issued/);
  }
  assert.equal(world.resolveCalls, 0);
  assert.deepEqual(world.fetches, []);
});

test('an issuer we cannot reach is a 503 to retry, not a refusal', async () => {
  const down = {
    ...d,
    keys: new ema.IssuerKeys(async () => {
      throw new Error('connect ETIMEDOUT');
    }),
  };
  await assert.rejects(
    ema.exchangeAssertion({ assertion: await assertion(), clientId: CLAUDE, resource: undefined }, down),
    (e: any) => e.error === 'temporarily_unavailable' && e.status === 503,
  );
});

test('a bad MCP_EMA_JTI_MAX keeps the default cap', () => {
  process.env.MCP_EMA_JTI_MAX = 'lots';
  try {
    const s = new ema.JtiStore();
    for (let i = 0; i < 3; i++) s.claim(ISS, `j${i}`, 4_000_000_000);
    assert.equal(s.size, 3);
    assert.equal((s as any).max, 100_000);
  } finally {
    delete process.env.MCP_EMA_JTI_MAX;
  }
});

test("refused: the issuer's configuration names another issuer", async () => {
  world.configIssuer = 'https://identity.anthropic.com/issuers/someone_else';
  await refused(exchange(await assertion()), 'invalid_grant', /different issuer/);
});

test('refused: a signature by a key outside the set, and a key carried in the header', async () => {
  const forged = await assertion({}, { key: other.privateKey, kid: 'es-1' });
  await refused(exchange(forged), 'invalid_grant');
  const embedded = await assertion({}, { key: other.privateKey, kid: 'es-x', header: { jwk: otherJwk } });
  await refused(exchange(embedded), 'invalid_grant');
});

test('an unknown kid refetches at most once per 30 seconds', async () => {
  const a = () => assertion({}, { key: other.privateKey, kid: 'nope' });
  await refused(exchange(await a()), 'invalid_grant');
  await refused(exchange(await a()), 'invalid_grant');
  assert.equal(world.fetches.filter(u => u === JWKS_URI).length, 1);
});

test('refused: HS256, none, and any algorithm other than ES256/RS256', async () => {
  const secret = await importJWK({ kty: 'oct', k: Buffer.from('x'.repeat(32)).toString('base64url') }, 'HS256');
  await refused(exchange(await assertion({}, { alg: 'HS256', key: secret, kid: 'es-1' })), 'invalid_grant');
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'oauth-id-jag+jwt' })).toString('base64url');
  const now = Math.floor(nowMs / 1000);
  const body = Buffer.from(
    JSON.stringify({ iss: ISS, sub: 's', aud: AS_ISSUER, client_id: CLAUDE, iat: now, exp: now + 45, jti: 'n' }),
  ).toString('base64url');
  await refused(exchange(`${header}.${body}.`), 'invalid_grant');
  const es384 = await generateKeyPair('ES384');
  await refused(exchange(await assertion({}, { alg: 'ES384', key: es384.privateKey, kid: 'es-1' })), 'invalid_grant');
});

test('refused: ES384 even when the issuer publishes a matching P-384 key', async () => {
  const p384 = await generateKeyPair('ES384', { extractable: true });
  const p384Jwk: JWK = { ...(await exportJWK(p384.publicKey)), kid: 'es-384', use: 'sig' };
  world.keySets = [[esJwk, p384Jwk]];
  await refused(
    exchange(await assertion({}, { alg: 'ES384', key: p384.privateKey, kid: 'es-384' })),
    'invalid_grant',
    /ES256 or RS256/,
  );
});

test('refused: the API answering for a different team than the issuer resolved to', async () => {
  const racing = {
    ...d,
    directory: {
      ...directory,
      memberToken: async () => ({ apiToken: 'k', userId: 'u', workspaceId: 'team-other' }),
    },
  };
  await refused(
    ema.exchangeAssertion({ assertion: await assertion(), clientId: CLAUDE, resource: undefined }, racing),
    'invalid_grant',
    /team changed/,
  );
});

test('refused: a typ other than oauth-id-jag+jwt, or none', async () => {
  await refused(exchange(await assertion({}, { typ: 'JWT' })), 'invalid_grant', /typ/);
  await refused(exchange(await assertion({}, { typ: null })), 'invalid_grant', /typ/);
  await exchange(await assertion({}, { typ: 'application/oauth-id-jag+jwt' }));
});

test('refused: a client_id claim that is not the request client_id', async () => {
  await refused(exchange(await assertion({ client_id: 'https://other.example/client' })), 'invalid_grant', /client_id/);
});

test('refused: a client that may not use this grant at all', async () => {
  await refused(exchange(await assertion({ client_id: 'x' }), { clientId: 'x' }), 'unauthorized_client');
  await refused(exchange(await assertion(), { clientId: undefined }), 'invalid_request');
  process.env.MCP_EMA_CLIENT_IDS = `${CLAUDE}, https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client`;
  const conf = 'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client';
  await exchange(await assertion({ client_id: conf }), { clientId: conf });
});

test('refused: no sub, no jti, no exp, no iat', async () => {
  await refused(exchange(await assertion({ sub: undefined })), 'invalid_grant', /subject/);
  await refused(exchange(await assertion({ jti: undefined })), 'invalid_grant', /jti/);
  await refused(exchange(await assertion({ exp: undefined })), 'invalid_grant', /exp/);
  await refused(exchange(await assertion({ iat: undefined })), 'invalid_grant', /iat/);
});

test('time: 60 seconds of clock skew, no more', async () => {
  const now = Math.floor(nowMs / 1000);
  await exchange(await assertion({ iat: now - 100, exp: now - 30 }));
  await refused(exchange(await assertion({ iat: now - 200, exp: now - 61 })), 'invalid_grant', /expired/);
  await exchange(await assertion({ iat: now + 59, exp: now + 100 }));
  await refused(exchange(await assertion({ iat: now + 120, exp: now + 200 })), 'invalid_grant', /future/);
});

test('time: an assertion that claims a long life is refused, however much of it is left', async () => {
  const now = Math.floor(nowMs / 1000);
  const longest = ema.MAX_ASSERTION_LIFETIME_SECONDS;
  await exchange(await assertion({ exp: now + longest }));
  await refused(exchange(await assertion({ exp: now + longest + 1 })), 'invalid_grant', /longer than/);
  await refused(exchange(await assertion({ iat: now - longest, exp: now + 45 })), 'invalid_grant', /longer than/);
  assert.equal(world.memberCalls.length, 1, 'refused before the API is asked for a key');
  assert.equal(d.jtis.size, 1, 'and never held in the replay store');
});

test('refused: malformed requests', async () => {
  await refused(exchange(''), 'invalid_request');
  await refused(exchange('not.a.jwt'), 'invalid_grant');
  await refused(exchange('x'.repeat(20_000)), 'invalid_grant', /too large/);
});

test('the replay store forgets after exp + skew, and refuses when it cannot remember', () => {
  let t = 1_000_000;
  const s = new ema.JtiStore(2, () => t);
  const exp = t / 1000 + 45;
  assert.equal(s.claim(ISS, 'a', exp), true);
  assert.equal(s.claim(ISS, 'a', exp), false);
  assert.equal(s.claim(ISS_B, 'a', exp), true, 'jti is per issuer');
  assert.throws(
    () => s.claim(ISS, 'b', exp),
    (e: any) => e.error === 'temporarily_unavailable',
  );
  t += 106_000;
  assert.equal(s.claim(ISS, 'b', exp + 200), true, 'expired entries were swept');
  assert.equal(s.claim(ISS, 'a', exp + 200), true);
});

test('log lines carry no email address unless payload logging is on', () => {
  const text = 'bob.x+tag@acme.example has not verified the email address of their Generect account.';
  assert.equal(ema.redactEmails(text), '<email> has not verified the email address of their Generect account.');
  process.env.MCP_LOG_PAYLOADS = '1';
  try {
    assert.equal(ema.redactEmails(text), text);
  } finally {
    delete process.env.MCP_LOG_PAYLOADS;
  }
});

test('isClaudeIssuer accepts exactly the documented form', () => {
  assert.equal(ema.isClaudeIssuer('https://identity.anthropic.com/issuers/abc-123_x'), true);
  for (const bad of [
    'https://identity.anthropic.com/issuers/',
    'https://identity.anthropic.com/issuers',
    'https://user@identity.anthropic.com/issuers/a',
    'https://identity.anthropic.com/issuers/a#f',
    'https://identity.anthropic.com/issuers/%2e%2e',
    42,
  ]) {
    assert.equal(ema.isClaudeIssuer(bad), false, String(bad));
  }
});

// --- the Generect API client ------------------------------------------------------

test('GenerectEmaDirectory: service key header, paths, bodies, and error mapping', { timeout: 10_000 }, async () => {
  const calls: Array<{ url: string; init: any }> = [];
  let reply: { status: number; body: any } = { status: 200, body: {} };
  const f = (async (url: string, init: any) => {
    calls.push({ url, init });
    if (reply.status === 0) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as unknown as typeof fetch;
  const dir = new ema.GenerectEmaDirectory(
    f,
    () => 'https://api.example.test',
    () => 'svc-key',
  );

  reply = { status: 200, body: { team_id: 't1', trusted_issuers: [ISS, 7] } };
  assert.deepEqual(await dir.resolveWorkspace({ iss: ISS }), { workspaceId: 't1', trustedIssuers: [ISS] });
  assert.equal(calls[0].url, 'https://api.example.test/api/teams/ema/resolve/');
  assert.equal(calls[0].init.headers['X-Generect-Ema-Key'], 'svc-key');
  assert.deepEqual(JSON.parse(calls[0].init.body), { iss: ISS, aud_tenant: null });
  assert.equal(calls[0].init.redirect, 'manual');

  reply = { status: 200, body: { token: 'k', user_id: 'u', team_id: 't1' } };
  assert.deepEqual(await dir.memberToken({ assertion: 'a.b.c', clientId: CLAUDE }), {
    apiToken: 'k',
    userId: 'u',
    workspaceId: 't1',
  });
  assert.equal(calls[1].url, 'https://api.example.test/api/teams/ema/exchange/');
  assert.deepEqual(JSON.parse(calls[1].init.body), { assertion: 'a.b.c', client_id: CLAUDE });

  const cases: Array<[number, any, string, number]> = [
    [404, { error: 'unknown_issuer', error_description: 'No Generect team trusts this issuer.' }, 'invalid_grant', 400],
    [409, { error: 'ambiguous_issuer', error_description: 'Several teams trust this issuer.' }, 'invalid_grant', 400],
    [404, { error: 'tenant_mismatch', error_description: 'Another team.' }, 'invalid_grant', 400],
    [400, { error: 'invalid_assertion', error_description: 'Already used.' }, 'invalid_grant', 400],
    [400, { error: 'no_email', error_description: 'No email address.' }, 'invalid_grant', 400],
    // A valid assertion for a person who may not sign in (the guide's "Find the user").
    [404, { error: 'not_a_member', error_description: 'Not a member of the team.' }, 'access_denied', 400],
    [409, { error: 'account_inactive', error_description: 'Not active.' }, 'access_denied', 400],
    [409, { error: 'email_unverified', error_description: 'Not verified.' }, 'access_denied', 400],
    [401, { detail: 'nope' }, 'server_error', 500],
    [403, { error: 'forbidden' }, 'server_error', 500],
    [404, { detail: 'Not found.' }, 'server_error', 500],
    [502, { error: 'x' }, 'temporarily_unavailable', 503],
    [0, null, 'temporarily_unavailable', 503],
    [200, { unexpected: true }, 'temporarily_unavailable', 503],
  ];
  for (const [status, body, error, httpStatus] of cases) {
    reply = { status, body };
    await assert.rejects(dir.resolveWorkspace({ iss: ISS }), (e: any) => {
      assert.equal(e.error, error, `${status}`);
      assert.equal(e.status, httpStatus);
      return true;
    });
  }
  const stalls = (async (_url: string, init: any) =>
    new Response(
      new ReadableStream({
        start(c) {
          init.signal.addEventListener('abort', () => c.error(new Error('aborted')));
        },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  const slow = new ema.GenerectEmaDirectory(
    stalls,
    () => 'https://api.example.test',
    () => 'svc-key',
    50,
  );
  await assert.rejects(slow.resolveWorkspace({ iss: ISS }), (e: any) => e.error === 'temporarily_unavailable');

  // MCP_UPSTREAM_TIMEOUT_MS is not a number in this file (top): the default holds,
  // where NaN would abort every call at once.
  const takesAMoment = (async (_url: string, init: any) => {
    await new Promise(r => setTimeout(r, 60));
    if (init.signal.aborted) throw new Error('aborted');
    return new Response(JSON.stringify({ team_id: 't1', trusted_issuers: [ISS] }), { status: 200 });
  }) as unknown as typeof fetch;
  const patient = new ema.GenerectEmaDirectory(
    takesAMoment,
    () => 'https://api.example.test',
    () => 'svc-key',
  );
  assert.equal((await patient.resolveWorkspace({ iss: ISS })).workspaceId, 't1');

  const noKey = new ema.GenerectEmaDirectory(
    f,
    () => 'https://api.example.test',
    () => '',
  );
  await assert.rejects(noKey.resolveWorkspace({ iss: ISS }), (e: any) => e.error === 'server_error');
});

// --- over HTTP: metadata, the token endpoint, and a tool call with the token --------

let server: Server;
let base: string;
const seen: Array<{ url: string; authorization: string | null }> = [];

before(async () => {
  const api = (async (url: string, init: any = {}) => {
    seen.push({ url: String(url), authorization: new Headers(init.headers ?? {}).get('authorization') });
    const body = /tiers\/my-tier/.test(String(url))
      ? { current_tier: { name: '3', service_prices: { api_cached: 0.01 } } }
      : { data: { results_count: 5 }, meta: { amount_charged: 0 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  server = createApp(api).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  ema.setEmaDeps(null);
  delete process.env.MCP_EMA_ENABLED;
  return new Promise<void>(r => server.close(() => r()));
});

function tokenRequest(form: Record<string, string>) {
  return fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

test('off by default: metadata unchanged and the grant is unsupported', async () => {
  delete process.env.MCP_EMA_ENABLED;
  const m = getAuthorizationServerMetadata();
  assert.deepEqual(m.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.equal(m.authorization_grant_profiles_supported, undefined);
  const res = await tokenRequest({ grant_type: ema.JWT_BEARER_GRANT, assertion: await assertion(), client_id: CLAUDE });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unsupported_grant_type');
});

test('on: metadata advertises the grant, and the token works on /mcp for the member', async () => {
  process.env.MCP_EMA_ENABLED = 'true';
  ema.setEmaDeps(d);
  try {
    const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
    const meta = await metaRes.json();
    assert.equal(meta.issuer, AS_ISSUER, 'issuer is what Claude fetched it from');
    assert.ok(meta.grant_types_supported.includes(ema.JWT_BEARER_GRANT));
    assert.deepEqual(meta.authorization_grant_profiles_supported, [ema.ID_JAG_GRANT_PROFILE]);
    assert.ok(meta.token_endpoint_auth_methods_supported.includes('none'), 'Claude CIMD auth method');

    const res = await tokenRequest({
      grant_type: ema.JWT_BEARER_GRANT,
      assertion: await assertion(),
      client_id: CLAUDE,
      scope: 'generect:api',
      resource: RESOURCE,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.token_type, 'Bearer');
    assert.equal(body.expires_in, 3600);
    assert.equal(body.refresh_token, undefined, 'no refresh token for this grant');

    resetPriceBookCache();
    seen.length = 0;
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${body.access_token}` } },
    });
    const client = new Client({ name: 'ema-test', version: '0' });
    await client.connect(transport);
    try {
      const r: any = await client.callTool({ name: 'count_leads', arguments: { job_titles: ['CEO'] } });
      assert.equal(r.structuredContent.results_count, 5, JSON.stringify(r));
      const call = seen.find(s => /search\/database\/leads\/count/.test(s.url))!;
      assert.equal(call.authorization, 'Token member-api-key', 'billed to the member the assertion named');
    } finally {
      await client.close();
    }

    const bad = await tokenRequest({
      grant_type: ema.JWT_BEARER_GRANT,
      assertion: await assertion(),
      client_id: CLAUDE,
      resource: 'https://other.example/mcp',
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_target');
  } finally {
    ema.setEmaDeps(null);
    delete process.env.MCP_EMA_ENABLED;
  }
});

test('on: startup refuses to run in production without the service key', async () => {
  const saved = { ...process.env };
  try {
    process.env.MCP_EMA_ENABLED = 'true';
    process.env.NODE_ENV = 'production';
    delete process.env.MCP_EMA_SERVICE_KEY;
    assert.throws(() => ema.assertEmaConfigured(), /MCP_EMA_SERVICE_KEY/);
    process.env.MCP_EMA_SERVICE_KEY = 'a-real-service-key-value';
    ema.assertEmaConfigured();
    process.env.MCP_EMA_ENABLED = 'false';
    delete process.env.MCP_EMA_SERVICE_KEY;
    ema.assertEmaConfigured();
  } finally {
    for (const k of ['MCP_EMA_ENABLED', 'NODE_ENV', 'MCP_EMA_SERVICE_KEY']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
