import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { owners } from '../scripts/lib/owners.ts';

// S2.11: each canary in main.tf names a repository whose name returns 404 under the other
// owner, so a provider that resolves the wrong owner, or follows a redirect, fails the
// canary's postcondition instead of planning against the other account.
const root = join(import.meta.dirname, '..');

function readCanaries(text: string): Map<string, { name: string; id: number }> {
  const block = /canaries\s*=\s*\{([\s\S]*?)\n\s*\}/.exec(text);
  assert.ok(block, 'main.tf has no canaries block.');
  const canaries = new Map<string, { name: string; id: number }>();
  for (const match of block[1].matchAll(/"([^"]+)"\s*=\s*\{\s*name\s*=\s*"([^"]+)"\s*,\s*id\s*=\s*(\d+)\s*\}/g)) {
    canaries.set(match[1], { name: match[2], id: Number(match[3]) });
  }
  return canaries;
}

async function lookup(fullName: string): Promise<{ status: number; id?: number; full_name?: string }> {
  // A read-only lookup; a token, when the environment has one, only lifts the rate limit.
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${fullName}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'canary-test', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    redirect: 'manual',
  });
  if (response.status !== 200) return { status: response.status };
  const body = await response.json() as { id: number; full_name: string };
  return { status: 200, id: body.id, full_name: body.full_name };
}

describe('provider canaries (S2.11)', () => {
  const canaries = readCanaries(readFileSync(join(root, 'main.tf'), 'utf8'));

  test('main.tf names one canary per owner', () => {
    assert.deepEqual([...canaries.keys()].sort(), [...owners].sort());
  });

  for (const owner of owners) {
    const other = owners.find((candidate) => candidate !== owner)!;
    test(`the ${owner} canary resolves under ${owner} and returns 404 under ${other}`, async () => {
      const canary = canaries.get(owner)!;
      assert.deepEqual(await lookup(`${owner}/${canary.name}`), { status: 200, id: canary.id, full_name: `${owner}/${canary.name}` });
      assert.equal((await lookup(`${other}/${canary.name}`)).status, 404);
    });
  }
});
