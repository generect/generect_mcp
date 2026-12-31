import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Minimum safe versions for packages that have had a security advisory. A
// package in this table may sit anywhere in the tree: cross-spawn comes in
// through @modelcontextprotocol/client, which @modelcontextprotocol/ext-apps
// declares as a non-optional peer, so it is installed in production even with
// --omit=dev. The lockfile, not package.json, decides what gets installed, so
// that is what we check.
const FLOORS: Record<string, { min: string; advisories: string[] }> = {
  'cross-spawn': {
    // GHSA-ghv9-86vm-4v8m (critical) and GHSA-m6qr-m48x-3xhh are fixed in 7.1.0,
    // GHSA-w3gc-668g-rf8f in 7.1.1.
    min: '7.1.1',
    advisories: ['GHSA-ghv9-86vm-4v8m', 'GHSA-m6qr-m48x-3xhh', 'GHSA-w3gc-668g-rf8f'],
  },
};

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const packages: Record<string, { version?: string }> = lock.packages;

function atLeast(version: string, min: string): boolean {
  const a = version.split(/[.+-]/).slice(0, 3).map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

// Every lockfile entry that installs `name`, including copies nested under
// another package's node_modules.
function lockEntries(name: string): Array<[string, string]> {
  return Object.entries(packages)
    .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
    .map(([path, meta]) => [path, meta.version ?? '']);
}

test('atLeast compares numerically, not as strings', () => {
  assert.equal(atLeast('7.10.0', '7.1.1'), true);
  assert.equal(atLeast('7.1.1', '7.1.1'), true);
  assert.equal(atLeast('7.1.0', '7.1.1'), false);
  assert.equal(atLeast('7.0.6', '7.1.0'), false);
  assert.equal(atLeast('8.0.0', '7.1.1'), true);
});

for (const [name, { min, advisories }] of Object.entries(FLOORS)) {
  test(`package-lock.json pins every ${name} at >= ${min} (${advisories.join(', ')})`, () => {
    const entries = lockEntries(name);
    assert.ok(entries.length > 0, `${name} is no longer in package-lock.json; drop it from FLOORS`);
    for (const [path, version] of entries) {
      assert.ok(atLeast(version, min), `${path} is ${version}, needs >= ${min}`);
    }
  });

  test(`installed ${name} is >= ${min}`, () => {
    const require = createRequire(new URL('../package.json', import.meta.url));
    const { version } = require(`${name}/package.json`);
    assert.ok(atLeast(version, min), `node_modules/${name} is ${version}, needs >= ${min}; run npm ci`);
  });
}
