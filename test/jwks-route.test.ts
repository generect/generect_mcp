import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { clearAuthEnv, VALID_TOKEN_KEY } from './helpers.ts';

// The published document, through the production Express app on a real port
// (its own file: jwt.ts caches the key per process, so production HS256 is set
// before anything reads it).
clearAuthEnv();
process.env.NODE_ENV = 'production';
process.env.JWT_SIGNING_KEY = 'a-strong-non-default-signing-secret';
process.env.TOKEN_ENCRYPTION_KEY = VALID_TOKEN_KEY;

let server: Server;
let base: string;

before(async () => {
  const { createApp } = await import('../src/app.ts');
  server = createApp((async () => new Response('{}', { status: 200 })) as unknown as typeof fetch).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

test('GET /.well-known/jwks.json in production (HS256) is an empty key set, still advertised in the metadata', async () => {
  const res = await fetch(`${base}/.well-known/jwks.json`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { keys: [] });
  const md = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.match(md.jwks_uri, /\/\.well-known\/jwks\.json$/);
});
