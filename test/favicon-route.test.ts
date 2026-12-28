import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { clearAuthEnv, VALID_TOKEN_KEY } from './helpers.ts';

// PVM-26: https://mcp.generect.com/favicon.ico answered 404, so directories
// that take the icon from the connector's domain showed none.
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

test('GET /favicon.ico serves the Generect icon without auth', async () => {
  const res = await fetch(`${base}/favicon.ico`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/x-icon');
  assert.match(res.headers.get('cache-control') ?? '', /max-age=\d+/);
  const body = Buffer.from(await res.arrayBuffer());
  // ICO header: reserved 0, type 1 (icon), then the image count.
  assert.equal(body.readUInt16LE(0), 0);
  assert.equal(body.readUInt16LE(2), 1);
  assert.ok(body.readUInt16LE(4) >= 2, 'at least 16 and 32 px images');
  assert.deepEqual(body, readFileSync(new URL('../assets/favicon.ico', import.meta.url)));
});

test('GET /icon.png and /apple-touch-icon.png serve the 512 px PNG from assets/icon.png', async () => {
  const png = readFileSync(new URL('../assets/icon.png', import.meta.url));
  for (const path of ['/icon.png', '/apple-touch-icon.png']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'image/png');
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.deepEqual(body, png);
  }
});

test('the icon routes do not shadow the MCP endpoint or the root document', async () => {
  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.equal((await root.json()).name, 'Generect MCP Server');
  const other = await fetch(`${base}/favicon.png`);
  assert.equal(other.status, 404);
});
