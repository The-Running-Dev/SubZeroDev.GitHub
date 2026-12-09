// Calls the TypeScript hold check with the npm registry faked: nothing here reaches the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { admits, checkHold, nextHold, parseRange, readHold, registryUrl, run } from '../scripts/check-typescript-hold.ts';
import { repositoryRoot, tempDir, testContext, testEnv, testRoot } from './helpers.ts';

const holdEntry = `      - dependency-name: typescript
        versions: ['>=6.1.0']
`;

function rootWith(t: TestContext, dependabot?: string): string {
  const root = tempDir(t);
  if (dependabot !== undefined) {
    mkdirSync(join(root, '.github'));
    writeFileSync(join(root, '.github', 'dependabot.yml'), dependabot);
  }
  return root;
}

function registry(answer: object | number) {
  const urls: string[] = [];
  const send = ((url: string) => {
    urls.push(url);
    return Promise.resolve(typeof answer === 'number'
      ? new Response('', { status: answer })
      : Response.json(answer));
  }) as typeof fetch;
  return { send, urls };
}

describe('readHold', () => {
  test('reads the hold from the repository\'s own dependabot.yml', () => {
    assert.equal(readHold(readFileSync(join(repositoryRoot, '.github', 'dependabot.yml'), 'utf8')), '6.1.0');
  });

  test('reads quoted names and spacing', () => {
    assert.equal(readHold(`- dependency-name: "typescript"\n  versions: [ ">= 7.2.0" ]\n`), '7.2.0');
  });

  test('finds nothing without a typescript entry', () => {
    assert.equal(readHold(`- dependency-name: '@types/node'\n  update-types: ['version-update:semver-major']\n`), undefined);
    assert.equal(readHold(`- dependency-name: typescript-eslint\n  versions: ['>=9.0.0']\n`), undefined);
  });
});

describe('ranges', () => {
  test('admits only versions inside the range', () => {
    assert.equal(admits('>=4.8.4 <6.1.0', '6.0.3'), true);
    assert.equal(admits('>=4.8.4 <6.1.0', '6.1.0'), false);
    assert.equal(admits('>=4.8.4 <6.1.0', '4.8.3'), false);
    assert.equal(admits('>=4.8.4 <=6.1.0', '6.1.0'), true);
    assert.equal(admits('>4.8.4', '4.8.4'), false);
    assert.equal(admits('6.1.0', '6.1.0'), true);
    assert.equal(admits('=6.1.0', '6.1.1'), false);
    assert.equal(admits('>=4.8.4 <5.0.0 || >=6.0.0 <6.2.0', '6.1.0'), true);
    assert.equal(admits('>=4.8.4 <6.2.0', '6.1.0-beta'), true);
  });

  test('refuses syntax it does not read', () => {
    assert.throws(() => parseRange('^6.0.0'), /Cannot read the range '\^6.0.0'/);
    assert.throws(() => parseRange('6.x'), /Cannot read the range/);
    assert.throws(() => parseRange('>=4.8.4 ||'), /Cannot read the range/);
    assert.throws(() => admits('>=4.8.4', 'latest'), /Cannot read the version 'latest'/);
  });

  test('moves the hold to the first version left out', () => {
    assert.equal(nextHold('>=4.8.4 <6.2.0'), '>=6.2.0');
    assert.equal(nextHold('>=4.8.4 <=6.2.0'), '>6.2.0');
    assert.equal(nextHold('>=4.8.4 <6.2.0 || >=7.0.0 <7.1.0'), '>=7.1.0');
    assert.equal(nextHold('<7.1.0 || <=7.1.0'), '>7.1.0');
    assert.equal(nextHold('<=7.1.0 || <7.1.0'), '>7.1.0');
    assert.equal(nextHold('>=4.8.4'), undefined);
    assert.equal(nextHold('>=4.8.4 <6.2.0 || >=7.0.0'), undefined);
  });
});

describe('checkHold', () => {
  test('passes while typescript-eslint stops below the hold', async (t) => {
    const ctx = testContext(rootWith(t, holdEntry));
    const { send, urls } = registry({ version: '8.75.0', peerDependencies: { typescript: '>=4.8.4 <6.1.0' } });
    await checkHold(ctx, send);
    assert.deepEqual(urls, [registryUrl]);
    assert.match(ctx.log.text(), /typescript-eslint 8\.75\.0 supports TypeScript >=4\.8\.4 <6\.1\.0, so the hold at 6\.1\.0 is still needed/);
  });

  test('fails once typescript-eslint supports the held version, naming where the hold moves', async (t) => {
    const ctx = testContext(rootWith(t, holdEntry));
    const { send } = registry({ version: '8.80.0', peerDependencies: { typescript: '>=4.8.4 <6.2.0' } });
    await assert.rejects(checkHold(ctx, send), (error: Error) => {
      assert.match(error.message, /typescript-eslint 8\.80\.0 supports TypeScript >=4\.8\.4 <6\.2\.0, which includes 6\.1\.0/);
      assert.match(error.message, /change its versions to \['>=6\.2\.0'\]/);
      assert.match(error.message, /docs\/docs\/12-testing-and-ci\.md/);
      return true;
    });
  });

  test('says to remove the hold when typescript-eslint has no upper limit', async (t) => {
    const ctx = testContext(rootWith(t, holdEntry));
    const { send } = registry({ version: '9.0.0', peerDependencies: { typescript: '>=5.0.0' } });
    await assert.rejects(checkHold(ctx, send), /remove it in the typescript ignore entry/);
  });

  test('skips the registry when there is no hold', async (t) => {
    for (const root of [rootWith(t), rootWith(t, 'version: 2\n')]) {
      const ctx = testContext(root);
      const { send, urls } = registry(500);
      await checkHold(ctx, send);
      assert.deepEqual(urls, []);
      assert.match(ctx.log.text(), /holds no TypeScript versions back/);
    }
  });

  test('fails on a registry error or a manifest without a TypeScript peer', async (t) => {
    const ctx = testContext(rootWith(t, holdEntry));
    await assert.rejects(checkHold(ctx, registry(503).send), /The npm registry answered 503/);
    await assert.rejects(checkHold(ctx, registry({ version: '9.0.0', peerDependencies: { eslint: '^10.0.0' } }).send), /typescript-eslint 9\.0\.0 names no TypeScript peer range/);
    await assert.rejects(checkHold(ctx, registry({}).send), /typescript-eslint \(no version\) names no TypeScript peer range/);
  });
});

describe('run', () => {
  test('refuses unknown options', async (t) => {
    await assert.rejects(run(['--force'], testContext(rootWith(t, holdEntry)), registry(500).send), /Unknown option/);
  });

  test('runs from the command line', (t) => {
    // The copy has no .github/, so the check ends before it reaches the registry.
    const script = join(testRoot(t), 'scripts', 'check-typescript-hold.ts');
    const result = spawnSync(process.execPath, [script], { env: testEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /holds no TypeScript versions back/);

    const refused = spawnSync(process.execPath, [script, '--force'], { env: testEnv(), encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Unknown option '--force'/);
  });
});
