// Calls setupDrift against a throwaway root, with gh and tofu both faked: nothing here
// reaches GitHub, a database or the real state.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ProcessResult, Runner } from '../scripts/lib/process.ts';
import { run, setupDrift } from '../scripts/setup-drift.ts';
import { testContext, testEnv, testRoot } from './helpers.ts';

const passphrase = 'test-passphrase-0123';
const connection = 'postgres://user:secret@db.example/state';

interface World {
  // Resources the database holds; a migration sets it to localResources.
  databaseResources: number | undefined;
  localResources: number;
  // Command lines, such as 'tofu plan' or 'gh auth token', and what they exit with.
  failures: Record<string, { code: number; stderr?: string }>;
  missing: string[];
  calls: { line: string; args: string[]; folder: string | undefined; token: string | undefined }[];
}

function setup(t: TestContext, world: Partial<World> = {}, env: NodeJS.ProcessEnv = {}) {
  const root = testRoot(t);
  for (const file of ['versions.tf', 'variables.tf']) writeFileSync(join(root, file), '');
  const state: World = { databaseResources: undefined, localResources: 8, failures: {}, missing: [], calls: [], ...world };
  const ok = (stdout = ''): ProcessResult => ({ code: 0, stdout, stderr: '', found: true });
  const runner: Runner = (command, args, options = {}) => {
    const words = args.filter((arg) => !arg.startsWith('-chdir='));
    const line = `${command} ${words.join(' ')}`;
    const chdir = args.find((arg) => arg.startsWith('-chdir='))?.slice('-chdir='.length);
    const folder = chdir === undefined ? undefined : chdir === root ? 'root' : 'probe';
    state.calls.push({ line, args, folder, token: options.env?.GITHUB_TOKEN });
    if (state.missing.includes(command)) return { code: 1, stdout: '', stderr: '', found: false };
    const failure = Object.entries(state.failures).find(([prefix]) => line.startsWith(prefix))?.[1];
    if (failure) return { code: failure.code, stdout: '', stderr: failure.stderr ?? 'it broke', found: true };
    if (command === 'gh') return ok('gh-token\n');
    if (words[0] === 'init' && words.includes('-migrate-state')) {
      state.databaseResources = state.localResources;
      writeFileSync(join(root, 'terraform.tfstate'), '');
    }
    if (words[0] === 'state') {
      return ok(state.databaseResources === undefined ? '' : JSON.stringify({ resources: Array.from({ length: state.databaseResources }, () => ({})) }));
    }
    return ok();
  };
  const ctx = testContext(root, {
    env: testEnv({ TF_VAR_state_passphrase: passphrase, PG_CONN_STR: connection, ...env }),
    run: runner,
  });
  const localState = join(root, 'terraform.tfstate');
  const record = join(root, '.terraform', 'terraform.tfstate');
  const writeRecord = (type: string): void => {
    mkdirSync(join(root, '.terraform'), { recursive: true });
    writeFileSync(record, JSON.stringify({ backend: { type } }));
  };
  const lines = (): string[] => state.calls.map((call) => call.line);
  // The calls that write to the database or to this folder.
  const changed = (): string[] => state.calls.filter((call) => call.folder === 'root').map((call) => call.line);
  const tofuCalls = (): string[] => state.calls.filter((call) => call.folder).map((call) => `${call.folder}: ${call.line}`);
  return { root, state, ctx, localState, writeRecord, lines, changed, tofuCalls, setUp: () => setupDrift(ctx) };
}

describe('setup-drift: first run', () => {
  test('moves the state and plans, keeping a copy of what it moved', (t) => {
    const { state, localState, tofuCalls, setUp, ctx } = setup(t);
    writeFileSync(localState, 'encrypted state');
    setUp();

    assert.equal(readFileSync(`${localState}.pre-pg`, 'utf8'), 'encrypted state');
    assert.equal(state.databaseResources, 8);
    // Looking happens in a throwaway folder; only the migration and the plan use this one.
    assert.deepEqual(tofuCalls(), [
      'probe: tofu init -input=false -no-color',
      'probe: tofu state pull',
      'root: tofu init -input=false -migrate-state -force-copy',
      'probe: tofu init -input=false -no-color',
      'probe: tofu state pull',
      'root: tofu plan -input=false -detailed-exitcode',
    ]);
    assert.match(ctx.log.text(), /Moved 8 resources/);
    assert.match(ctx.log.text(), /GitHub matches the definitions/);
  });

  test('never passes a secret as an argument or logs it', (t) => {
    const { state, localState, setUp, ctx } = setup(t);
    writeFileSync(localState, 'encrypted state');
    setUp();

    for (const value of [passphrase, connection]) {
      assert.ok(!state.calls.some((call) => call.args.some((arg) => arg.includes(value))), value);
      assert.ok(!ctx.log.text().includes(value), value);
    }
    assert.equal(state.calls.find((call) => call.line.startsWith('tofu plan'))!.token, 'gh-token');
  });

  test('uses GITHUB_TOKEN for the plan when it is set, without gh', (t) => {
    const { state, localState, lines, setUp } = setup(t, { missing: ['gh'] }, { GITHUB_TOKEN: 'own-token' });
    writeFileSync(localState, 'encrypted state');
    setUp();
    assert.equal(state.calls.find((call) => call.line.startsWith('tofu plan'))!.token, 'own-token');
    assert.ok(!lines().some((line) => line.startsWith('gh ')));
  });
});

describe('setup-drift: running again', () => {
  test('leaves a populated database alone', (t) => {
    const { localState, writeRecord, lines, setUp } = setup(t, { databaseResources: 8 });
    writeFileSync(localState, '');
    writeRecord('pg');
    setUp();

    assert.ok(!lines().some((line) => line.includes('-migrate-state')));
    assert.ok(!existsSync(`${localState}.pre-pg`));
  });

  test('works from a folder that never had a local state', (t) => {
    const { lines, setUp } = setup(t, { databaseResources: 8 });
    setUp();
    assert.ok(lines().includes('tofu init -input=false'));
  });
});

describe('setup-drift: refusals', () => {
  for (const [title, env, message] of [
    ['a missing passphrase', { TF_VAR_state_passphrase: '' }, /TF_VAR_state_passphrase/],
    ['a short passphrase', { TF_VAR_state_passphrase: 'short' }, /16\+ characters/],
    ['a missing connection string', { PG_CONN_STR: '' }, /Set PG_CONN_STR/],
  ] as const) {
    test(`refuses ${title} before running anything`, (t) => {
      const { lines, setUp } = setup(t, {}, env);
      assert.throws(setUp, message);
      assert.deepEqual(lines(), []);
    });
  }

  test('refuses to replace an earlier copy that differs', (t) => {
    const { localState, changed, setUp } = setup(t);
    writeFileSync(localState, 'newer state');
    writeFileSync(`${localState}.pre-pg`, 'earlier state');
    assert.throws(setUp, /already holds a different state/);
    assert.equal(readFileSync(`${localState}.pre-pg`, 'utf8'), 'earlier state');
    assert.deepEqual(changed(), []);
  });

  test('retries a migration over an identical earlier copy', (t) => {
    const { state, localState, setUp } = setup(t);
    writeFileSync(localState, 'encrypted state');
    writeFileSync(`${localState}.pre-pg`, 'encrypted state');
    setUp();
    assert.equal(state.databaseResources, 8);
  });

  test('refuses to copy over a database that already holds state', (t) => {
    const { localState, changed, setUp } = setup(t, { databaseResources: 3 });
    writeFileSync(localState, 'encrypted state');
    assert.throws(setUp, /nothing was copied/);
    assert.deepEqual(changed(), []);
  });

  test('refuses when neither the database nor the folder has state', (t) => {
    const { changed, setUp } = setup(t, { databaseResources: 0 });
    assert.throws(setUp, /no terraform\.tfstate to move/);
    assert.deepEqual(changed(), []);
  });

  test('refuses a folder already pointed at an empty database', (t) => {
    const { localState, writeRecord, changed, setUp } = setup(t);
    writeFileSync(localState, 'encrypted state');
    writeRecord('pg');
    assert.throws(setUp, /already initialized/);
    assert.deepEqual(changed(), []);
  });

  test('migrates a folder whose record is for another backend', (t) => {
    const { state, localState, writeRecord, setUp } = setup(t);
    writeFileSync(localState, 'encrypted state');
    writeRecord('local');
    setUp();
    assert.equal(state.databaseResources, 8);
  });
});

describe('setup-drift: failures', () => {
  function failing(t: TestContext, world: Partial<World>) {
    const context = setup(t, world);
    writeFileSync(context.localState, 'encrypted state');
    return context;
  }

  test('reports a program that is not installed', (t) => {
    const { setUp } = failing(t, { missing: ['tofu'] });
    assert.throws(setUp, /'tofu' was not found/);
  });

  test('changes nothing when the database cannot be reached', (t) => {
    const { changed, localState, setUp } = failing(t, { failures: { 'tofu init': { code: 1, stderr: 'connection refused' } } });
    assert.throws(setUp, /tofu init failed with exit code 1\.\nconnection refused/);
    assert.deepEqual(changed(), []);
    assert.ok(!existsSync(`${localState}.pre-pg`));
  });

  // What OpenTofu 1.13 prints for connection strings it cannot parse.
  for (const stderr of [
    'Error: parse "postgres://u:Fake Pw%zz@host/db": net/url: invalid userinfo',
    'Error: parse "postgres://u:FakePw": invalid port ":FakePw" after host',
    'Error: unterminated quoted string literal in connection string',
    'Error: missing "=" after "FakePw" in connection info string',
  ]) {
    test(`hides a connection string quoted by: ${stderr.slice(7, 40)}`, (t) => {
      const { setUp } = failing(t, { failures: { 'tofu init': { code: 1, stderr } } });
      assert.throws(setUp, (error: Error) => /PG_CONN_STR could not be parsed/.test(error.message) && !error.message.includes('Fake'));
    });
  }

  test('hides the exact secrets in any other error', (t) => {
    const { setUp } = failing(t, { failures: { 'tofu init': { code: 1, stderr: `cannot use ${connection} with ${passphrase}` } } });
    assert.throws(setUp, /cannot use <hidden> with <hidden>/);
  });

  test('stops when the migration leaves the database empty', (t) => {
    const { lines, setUp } = failing(t, { localResources: 0 });
    assert.throws(setUp, /still holds no state.*terraform\.tfstate\.pre-pg/);
    assert.ok(!lines().some((line) => line.startsWith('tofu plan')));
  });

  test('reports drift the plan finds', (t) => {
    const { setUp, ctx } = failing(t, { failures: { 'tofu plan': { code: 2 } } });
    assert.throws(setUp, /differs from the definitions/);
    assert.ok(!ctx.log.text().includes('GitHub matches'));
  });

  test('reports a failed plan', (t) => {
    const { setUp } = failing(t, { failures: { 'tofu plan': { code: 1, stderr: '' } } });
    assert.throws(setUp, /tofu plan failed with exit code 1/);
  });

  test('reports a token gh cannot give, after the state has moved', (t) => {
    const { state, setUp } = failing(t, { failures: { 'gh auth token': { code: 1, stderr: 'not logged in' } } });
    assert.throws(setUp, /gh auth token failed with exit code 1\.\nnot logged in/);
    assert.equal(state.databaseResources, 8);
  });
});

describe('setup-drift: command line', () => {
  test('takes no options', (t) => {
    const { ctx } = setup(t);
    assert.throws(() => run(['--force'], ctx), /Unknown option/);
  });

  test('refuses on one line without a passphrase', (t) => {
    const result = spawnSync(process.execPath, [join(testRoot(t), 'scripts', 'setup-drift.ts')], { env: testEnv(), encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'Set TF_VAR_state_passphrase (16+ characters) before running.');
  });
});
