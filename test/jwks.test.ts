import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearAuthEnv, VALID_TOKEN_KEY } from './helpers.ts';
import { publishableJwks } from '../src/auth/asm.ts';

// jwt.ts caches its key at module scope: a fresh copy per scenario.
let caseId = 0;
async function freshJwt() {
  return import(`../src/auth/jwt.ts?jwks=${caseId++}`);
}

test('HS256 in production: the public JWKS is empty, never an oct stub or the secret', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'production';
  process.env.JWT_SIGNING_KEY = 'a-strong-non-default-signing-secret';
  process.env.TOKEN_ENCRYPTION_KEY = VALID_TOKEN_KEY;
  const jwt = await freshJwt();
  const jwks = publishableJwks(await jwt.getPublicKeyJwk());
  assert.deepEqual(jwks, { keys: [] });
  assert.ok(!JSON.stringify(jwks).includes('a-strong'), 'secret must never be published');
  // tokens still sign and verify with the same secret: only the published document changed
  const token = await jwt.generateAccessToken('Token k', 'user-1');
  assert.ok(await jwt.verifyAccessToken(token));
});

test('asymmetric dev fallback: the public key is published, with no private part', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'development';
  delete process.env.JWT_SIGNING_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = VALID_TOKEN_KEY;
  const jwt = await freshJwt();
  const jwks = publishableJwks(await jwt.getPublicKeyJwk());
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].kty, 'RSA');
  assert.equal(jwks.keys[0].use, 'sig');
  assert.ok(jwks.keys[0].n && jwks.keys[0].e);
  assert.ok(!('d' in jwks.keys[0]), 'no private exponent');
});

test('anything carrying key material is refused', () => {
  assert.deepEqual(publishableJwks({ kty: 'oct', k: 'c2VjcmV0', alg: 'HS256' }), { keys: [] });
  assert.deepEqual(publishableJwks({ kty: 'RSA', n: 'x', e: 'AQAB', d: 'private' }), { keys: [] });
  assert.deepEqual(publishableJwks(null), { keys: [] });
});
