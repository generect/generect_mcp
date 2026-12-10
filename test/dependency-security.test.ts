import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

interface LockedPackage {
  version?: string;
}

interface PackageLock {
  packages?: Record<string, LockedPackage>;
}

// GHSA-ghv9-86vm-4v8m affects cross-spawn >=7.0.0 <7.1.0.
const minimumSafeCrossSpawn = [7, 1, 0] as const;

function numericVersion(version: string): number[] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  assert.ok(match, `cross-spawn has an unexpected version: ${version}`);
  return match.slice(1).map(Number);
}

function isAtLeast(version: string, minimum: readonly number[]): boolean {
  const current = numericVersion(version);
  for (let index = 0; index < minimum.length; index += 1) {
    if (current[index] !== minimum[index]) {
      return current[index] > minimum[index];
    }
  }
  return true;
}

test('package lock contains only cross-spawn releases patched for GHSA-ghv9-86vm-4v8m', async () => {
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8')) as PackageLock;
  const versions = Object.entries(lock.packages ?? {})
    .filter(([path]) => path.endsWith('/node_modules/cross-spawn') || path === 'node_modules/cross-spawn')
    .map(([, dependency]) => dependency.version)
    .filter((version): version is string => Boolean(version));

  assert.ok(versions.length > 0, 'package-lock.json does not contain cross-spawn');
  for (const version of versions) {
    assert.ok(
      isAtLeast(version, minimumSafeCrossSpawn),
      `cross-spawn ${version} is vulnerable; expected >= ${minimumSafeCrossSpawn.join('.')}`,
    );
  }
});
