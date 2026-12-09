// Calls the actionlint version check with the GitHub API faked: nothing here reaches the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { archiveName, checkVersion, compareVersions, latestActionlint, readPin, releaseUrl, run } from '../scripts/check-actionlint-version.ts';
import { repositoryRoot, tempDir, testContext, testEnv, testRoot } from './helpers.ts';

const pinnedSha = 'a'.repeat(64);
const newSha = 'b'.repeat(64);
const pinnedJob = `    env:
      ACTIONLINT_VERSION: 1.7.12
      ACTIONLINT_SHA256: ${pinnedSha}
`;

function rootWith(t: TestContext, ci?: string): string {
  const root = tempDir(t);
  if (ci !== undefined) {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), ci);
  }
  return root;
}

function release(version: string, sha256?: string | null) {
  return {
    tag_name: `v${version}`,
    assets: [
      { name: `actionlint_${version}_checksums.txt`, digest: `sha256:${'c'.repeat(64)}` },
      ...(sha256 === undefined ? [] : [{ name: archiveName(version), digest: sha256 === null ? null : `sha256:${sha256}` }]),
    ],
  };
}

function github(answer: object | number) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const send = ((url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return Promise.resolve(typeof answer === 'number'
      ? new Response('', { status: answer })
      : Response.json(answer));
  }) as typeof fetch;
  return { send, calls };
}

describe('readPin', () => {
  test('reads the pin from the repository\'s own CI workflow', () => {
    const pin = readPin(readFileSync(join(repositoryRoot, '.github', 'workflows', 'ci.yml'), 'utf8'));
    assert.match(pin?.version ?? '', /^\d+\.\d+\.\d+$/);
    assert.match(pin?.sha256 ?? '', /^[0-9a-f]{64}$/);
  });

  test('reads quoted values', () => {
    assert.deepEqual(readPin(`ACTIONLINT_VERSION: '1.8.0'\nACTIONLINT_SHA256: "${newSha}"\n`), { version: '1.8.0', sha256: newSha });
  });

  test('finds nothing without both values', () => {
    assert.equal(readPin('ACTIONLINT_VERSION: 1.7.12\n'), undefined);
    assert.equal(readPin(`ACTIONLINT_SHA256: ${pinnedSha}\n`), undefined);
    assert.equal(readPin(`ACTIONLINT_VERSION: latest\nACTIONLINT_SHA256: ${pinnedSha}\n`), undefined);
  });
});

describe('compareVersions', () => {
  test('orders by major, minor and patch', () => {
    assert.ok(compareVersions('1.7.12', '1.7.9') > 0);
    assert.ok(compareVersions('1.8.0', '1.7.12') > 0);
    assert.ok(compareVersions('2.0.0', '1.99.99') > 0);
    assert.equal(compareVersions('v1.7.12', '1.7.12'), 0);
    assert.ok(compareVersions('1.7.11', '1.7.12') < 0);
  });

  test('refuses what it does not read', () => {
    assert.throws(() => compareVersions('1.8', '1.7.12'), /Cannot read the actionlint version '1\.8'/);
  });
});

describe('latestActionlint', () => {
  test('reads the version and the Linux archive digest, sending the token when there is one', async () => {
    const { send, calls } = github(release('1.8.0', newSha));
    assert.deepEqual(await latestActionlint(send, 'secret'), { version: '1.8.0', sha256: newSha });
    assert.equal(calls[0].url, releaseUrl);
    assert.equal(calls[0].headers.authorization, 'Bearer secret');

    const anonymous = github(release('1.8.0', newSha));
    await latestActionlint(anonymous.send);
    assert.equal(anonymous.calls[0].headers.authorization, undefined);
  });

  test('leaves the checksum out when GitHub reports none', async () => {
    assert.deepEqual(await latestActionlint(github(release('1.8.0')).send), { version: '1.8.0' });
    assert.deepEqual(await latestActionlint(github(release('1.8.0', null)).send), { version: '1.8.0' });
    assert.deepEqual(await latestActionlint(github({ tag_name: 'v1.8.0' }).send), { version: '1.8.0' });
  });

  test('fails on an API error, a missing tag or a tag it does not read', async () => {
    await assert.rejects(latestActionlint(github(403).send), /The GitHub API answered 403/);
    await assert.rejects(latestActionlint(github({}).send), /names no tag/);
    await assert.rejects(latestActionlint(github({ tag_name: 'nightly' }).send), /Cannot read the actionlint version 'nightly'/);
  });
});

describe('checkVersion', () => {
  test('passes while the pin is the latest release', async (t) => {
    const ctx = testContext(rootWith(t, pinnedJob));
    await checkVersion(ctx, github(release('1.7.12', pinnedSha)).send);
    assert.match(ctx.log.text(), /actionlint 1\.7\.12 is the latest release/);
  });

  test('fails once a newer release is out, naming the version and checksum to pin', async (t) => {
    const ctx = testContext(rootWith(t, pinnedJob));
    await assert.rejects(checkVersion(ctx, github(release('1.8.0', newSha)).send), (error: Error) => {
      assert.match(error.message, /actionlint 1\.8\.0 is out; the Workflow lint job pins 1\.7\.12/);
      assert.match(error.message, new RegExp(`set ACTIONLINT_VERSION to 1\\.8\\.0 and ACTIONLINT_SHA256 to ${newSha}`));
      return true;
    });
  });

  test('points at the checksums file when GitHub reports no digest', async (t) => {
    const ctx = testContext(rootWith(t, pinnedJob));
    await assert.rejects(checkVersion(ctx, github(release('1.8.0')).send), /the actionlint_1\.8\.0_linux_amd64\.tar\.gz line of actionlint_1\.8\.0_checksums\.txt/);
  });

  test('fails when the pinned checksum differs from the release', async (t) => {
    const ctx = testContext(rootWith(t, pinnedJob));
    await assert.rejects(checkVersion(ctx, github(release('1.7.12', newSha)).send), /pinned ACTIONLINT_SHA256 for actionlint 1\.7\.12 is a{64}, but GitHub reports b{64}/);
  });

  test('passes when the pin is ahead of the latest release or GitHub reports no digest', async (t) => {
    const ahead = testContext(rootWith(t, pinnedJob));
    await checkVersion(ahead, github(release('1.7.11', newSha)).send);
    assert.match(ahead.log.text(), /newer than the latest release, 1\.7\.11/);

    const noDigest = testContext(rootWith(t, pinnedJob));
    await checkVersion(noDigest, github(release('1.7.12')).send);
    assert.match(noDigest.log.text(), /is the latest release/);
  });

  test('sends GITHUB_TOKEN from the context', async (t) => {
    const ctx = testContext(rootWith(t, pinnedJob), { env: testEnv({ GITHUB_TOKEN: 'from-env' }) });
    const { send, calls } = github(release('1.7.12', pinnedSha));
    await checkVersion(ctx, send);
    assert.equal(calls[0].headers.authorization, 'Bearer from-env');
  });

  test('skips the API when there is no pin', async (t) => {
    for (const root of [rootWith(t), rootWith(t, 'name: CI\n')]) {
      const ctx = testContext(root);
      const { send, calls } = github(500);
      await checkVersion(ctx, send);
      assert.deepEqual(calls, []);
      assert.match(ctx.log.text(), /pins no actionlint version/);
    }
  });
});

describe('run', () => {
  test('refuses unknown options', async (t) => {
    await assert.rejects(run(['--force'], testContext(rootWith(t, pinnedJob)), github(500).send), /Unknown option/);
  });

  test('runs from the command line', (t) => {
    // The copy has no .github/, so the check ends before it reaches the API.
    const script = join(testRoot(t), 'scripts', 'check-actionlint-version.ts');
    const result = spawnSync(process.execPath, [script], { env: testEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pins no actionlint version/);

    const refused = spawnSync(process.execPath, [script, '--force'], { env: testEnv(), encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Unknown option '--force'/);
  });
});
