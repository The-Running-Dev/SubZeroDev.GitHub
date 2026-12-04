// Calls setupDrift against a throwaway root, with gh and tofu both faked: nothing here
// reaches GitHub, a database or the real state.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ProcessResult, Runner } from '../scripts/lib/process.ts';
import { run, setupDrift, tokenUrl } from '../scripts/setup-drift.ts';
import { testContext, testEnv, testRoot } from './helpers.ts';

const passphrase = 'test-passphrase-0123';
const connection = 'postgres://user:secret@db.example/state';
const driftToken = 'drift-token-value';
const allSecrets = ['PG_CONN_STR', 'TF_STATE_PASSPHRASE', 'DRIFT_GITHUB_TOKEN'];

interface World {
  // undefined: the environment does not exist yet.
  environment: { deployment_branch_policy: { custom_branch_policies: boolean } | null } | undefined;
  policies: { name: string; type: string }[];
  secrets: Map<string, string>;
  // Resources the database holds; a migration sets it to localResources.
  databaseResources: number | undefined;
  localResources: number;
  // What starting the workflow answers.
  dispatch: string;
  // Command lines, such as 'tofu plan' or 'gh secret list', and what they exit with.
  failures: Record<string, { code: number; stderr?: string }>;
  missing: string[];
  calls: { line: string; args: string[]; folder: string | undefined; input: string | undefined; token: string | undefined }[];
}

function setup(t: TestContext, world: Partial<World> = {}, env: NodeJS.ProcessEnv = {}) {
  const root = testRoot(t);
  for (const file of ['versions.tf', 'variables.tf']) writeFileSync(join(root, file), '');
  const state: World = {
    environment: { deployment_branch_policy: { custom_branch_policies: true } },
    policies: [{ name: 'main', type: 'branch' }],
    secrets: new Map(),
    databaseResources: undefined,
    localResources: 8,
    dispatch: '{"workflow_run_id":42}',
    failures: {},
    missing: [],
    calls: [],
    ...world,
  };
  const ok = (stdout = ''): ProcessResult => ({ code: 0, stdout, stderr: '', found: true });
  const runner: Runner = (command, args, options = {}) => {
    const words = args.filter((arg) => !arg.startsWith('-chdir='));
    const line = `${command} ${words.join(' ')}`;
    const chdir = args.find((arg) => arg.startsWith('-chdir='))?.slice('-chdir='.length);
    const folder = chdir === undefined ? undefined : chdir === root ? 'root' : 'probe';
    state.calls.push({ line, args, folder, input: options.input, token: options.env?.GITHUB_TOKEN });
    if (state.missing.includes(command)) return { code: 1, stdout: '', stderr: '', found: false };
    const failure = Object.entries(state.failures).find(([prefix]) => line.startsWith(prefix))?.[1];
    if (failure) return { code: failure.code, stdout: '', stderr: failure.stderr ?? 'it broke', found: true };
    if (command === 'tofu') {
      if (words[0] === 'init' && words.includes('-migrate-state')) {
        state.databaseResources = state.localResources;
        writeFileSync(join(root, 'terraform.tfstate'), '');
      }
      if (words[0] === 'state') {
        return ok(state.databaseResources === undefined ? '' : JSON.stringify({ resources: Array.from({ length: state.databaseResources }, () => ({})) }));
      }
      return ok();
    }
    if (words[0] === 'auth') return ok('gh-token\n');
    if (words[0] === 'secret' && words[1] === 'list') return ok(JSON.stringify([...state.secrets.keys()].map((name) => ({ name }))));
    if (words[0] === 'secret') state.secrets.set(words[2], options.input!);
    if (words[0] === 'api') {
      const path = words.find((word) => word.startsWith('repos/'))!;
      const method = words.includes('-X') ? words[words.indexOf('-X') + 1] : 'GET';
      if (path.endsWith('/dispatches')) return ok(state.dispatch);
      if (path.endsWith('/deployment-branch-policies')) {
        if (method === 'POST') state.policies.push({ name: 'main', type: 'branch' });
        return ok(JSON.stringify({ branch_policies: state.policies }));
      }
      if (method === 'PUT') state.environment = { deployment_branch_policy: { custom_branch_policies: true } };
      else if (!state.environment) return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)', found: true };
      return ok(JSON.stringify(state.environment));
    }
    return ok();
  };
  const ctx = testContext(root, {
    env: testEnv({ TF_VAR_state_passphrase: passphrase, PG_CONN_STR: connection, DRIFT_GITHUB_TOKEN: driftToken, ...env }),
    run: runner,
  });
  const localState = join(root, 'terraform.tfstate');
  const record = join(root, '.terraform', 'terraform.tfstate');
  const writeRecord = (type: string): void => {
    mkdirSync(join(root, '.terraform'), { recursive: true });
    writeFileSync(record, JSON.stringify({ backend: { type } }));
  };
  const lines = (): string[] => state.calls.map((call) => call.line);
  const changed = (): string[] => lines().filter((line) => /^gh (api -X|secret set)|-migrate-state/.test(line));
  const tofuCalls = (): string[] => state.calls.filter((call) => call.folder).map((call) => `${call.folder}: ${call.line}`);
  return { root, state, ctx, localState, writeRecord, lines, changed, tofuCalls, setUp: () => setupDrift(ctx) };
}

describe('setup-drift: first run', () => {
  test('creates the environment, moves the state, stores the secrets and runs the workflow', (t) => {
    const { state, localState, lines, tofuCalls, setUp, ctx } = setup(t, { environment: undefined, policies: [] });
    writeFileSync(localState, 'encrypted state');
    setUp();

    assert.equal(readFileSync(`${localState}.pre-pg`, 'utf8'), 'encrypted state');
    assert.equal(state.databaseResources, 8);
    assert.deepEqual(state.policies, [{ name: 'main', type: 'branch' }]);
    assert.deepEqual(Object.fromEntries(state.secrets), { PG_CONN_STR: connection, TF_STATE_PASSPHRASE: passphrase, DRIFT_GITHUB_TOKEN: driftToken });
    // Looking happens in a throwaway folder; only the migration and the plan use this one.
    assert.deepEqual(tofuCalls(), [
      'probe: tofu init -input=false -no-color',
      'probe: tofu state pull',
      'root: tofu init -input=false -migrate-state -force-copy',
      'probe: tofu init -input=false -no-color',
      'probe: tofu state pull',
      'root: tofu plan -input=false -detailed-exitcode',
    ]);
    assert.deepEqual(lines().filter((line) => /^gh (api -X|secret|run)/.test(line)), [
      'gh api -X PUT repos/{owner}/{repo}/environments/drift -F deployment_branch_policy[protected_branches]=false -F deployment_branch_policy[custom_branch_policies]=true',
      'gh api -X POST repos/{owner}/{repo}/environments/drift/deployment-branch-policies -f name=main -f type=branch',
      'gh secret set PG_CONN_STR --env drift',
      'gh secret set TF_STATE_PASSPHRASE --env drift',
      'gh secret set DRIFT_GITHUB_TOKEN --env drift',
      'gh api -X POST repos/{owner}/{repo}/actions/workflows/drift.yml/dispatches -H X-GitHub-Api-Version: 2026-03-10 -f ref=main',
      'gh run watch 42 --exit-status',
    ]);
    assert.match(ctx.log.text(), /Moved 8 resources/);
    // The branch restriction is in place before any secret is.
    assert.ok(lines().findIndex((line) => line.startsWith('gh api -X POST')) < lines().findIndex((line) => line.startsWith('gh secret set')));
    // The workflow starts only after the plan has passed.
    assert.ok(lines().findIndex((line) => line.startsWith('tofu plan')) < lines().findIndex((line) => line.includes('/dispatches')));
  });

  test('passes secret values on standard input only, and never logs them', (t) => {
    const { state, localState, setUp, ctx } = setup(t);
    writeFileSync(localState, 'encrypted state');
    setUp();

    for (const value of [passphrase, connection, driftToken]) {
      assert.ok(!state.calls.some((call) => call.args.some((arg) => arg.includes(value))), value);
      assert.ok(!ctx.log.text().includes(value), value);
    }
    assert.equal(state.calls.find((call) => call.line.startsWith('tofu plan'))!.token, 'gh-token');
  });

  test('uses GITHUB_TOKEN for the plan when it is set', (t) => {
    const { state, localState, setUp } = setup(t, {}, { GITHUB_TOKEN: 'own-token' });
    writeFileSync(localState, 'encrypted state');
    setUp();
    assert.equal(state.calls.find((call) => call.line.startsWith('tofu plan'))!.token, 'own-token');
    assert.ok(!state.calls.some((call) => call.line === 'gh auth token'));
  });
});

describe('setup-drift: an existing environment', () => {
  for (const [title, policy] of [
    ['with no branch restriction', null],
    ['limited to protected branches', { custom_branch_policies: false }],
  ] as const) {
    test(`restricts one ${title}`, (t) => {
      const { localState, lines, setUp } = setup(t, { environment: { deployment_branch_policy: policy }, policies: [] });
      writeFileSync(localState, 'encrypted state');
      setUp();
      assert.ok(lines().some((line) => line.startsWith('gh api -X PUT')));
      assert.ok(lines().some((line) => line.startsWith('gh api -X POST repos/{owner}/{repo}/environments/drift/deployment-branch-policies')));
    });
  }
});

describe('setup-drift: running again', () => {
  test('leaves a populated database alone and keeps a secret it was not given', (t) => {
    const stored = new Map(allSecrets.map((name) => [name, 'old']));
    const { state, localState, writeRecord, lines, setUp } = setup(t, { databaseResources: 8, secrets: stored }, { DRIFT_GITHUB_TOKEN: '' });
    writeFileSync(localState, '');
    writeRecord('pg');
    setUp();

    assert.ok(!lines().some((line) => line.includes('-migrate-state') || /^gh api -X (PUT|POST \S+\/deployment)/.test(line)));
    assert.ok(lines().includes('gh secret list --env drift --json name'));
    assert.equal(state.secrets.get('DRIFT_GITHUB_TOKEN'), 'old');
    assert.equal(state.secrets.get('PG_CONN_STR'), connection);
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
    ['no token and no stored secret', { DRIFT_GITHUB_TOKEN: '' }, new RegExp(tokenUrl.replace(/[?+.]/g, '\\$&'))],
  ] as const) {
    test(`refuses ${title} before changing anything`, (t) => {
      const { changed, setUp } = setup(t, {}, env);
      assert.throws(setUp, message);
      assert.deepEqual(changed(), []);
    });
  }

  test('refuses an environment that allows another branch', (t) => {
    const { localState, changed, setUp } = setup(t, { policies: [{ name: 'main', type: 'branch' }, { name: 'main', type: 'tag' }, { name: 'dev', type: 'branch' }] });
    writeFileSync(localState, 'encrypted state');
    assert.throws(setUp, /also allows main, dev/);
    assert.deepEqual(changed(), []);
  });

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

  test('refuses to copy over a database that already holds state, before GitHub changes', (t) => {
    const { localState, changed, setUp } = setup(t, { databaseResources: 3, environment: undefined, policies: [] });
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

  test('reports a gh error other than a missing environment', (t) => {
    const { changed, setUp } = failing(t, { failures: { 'gh api': { code: 1, stderr: 'gh: Bad credentials (HTTP 401)' } } });
    assert.throws(setUp, /gh api failed with exit code 1\.\ngh: Bad credentials/);
    assert.deepEqual(changed(), []);
  });

  test('reports a program that is not installed', (t) => {
    const { setUp } = failing(t, { missing: ['tofu'] });
    assert.throws(setUp, /'tofu' was not found/);
  });

  test('stops before any secret when the database cannot be reached', (t) => {
    const { state, setUp } = failing(t, { failures: { 'tofu init': { code: 1, stderr: 'connection refused' } } });
    assert.throws(setUp, /tofu init failed with exit code 1\.\nconnection refused/);
    assert.equal(state.secrets.size, 0);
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
    const { state, setUp } = failing(t, { localResources: 0 });
    assert.throws(setUp, /still holds no state.*terraform\.tfstate\.pre-pg/);
    assert.equal(state.secrets.size, 0);
  });

  test('does not run the workflow while GitHub has drifted', (t) => {
    const { lines, setUp } = failing(t, { failures: { 'tofu plan': { code: 2 } } });
    assert.throws(setUp, /differs from the definitions/);
    assert.ok(!lines().some((line) => line.includes('/dispatches') || line.startsWith('gh run')));
  });

  test('reports a failed plan', (t) => {
    const { setUp } = failing(t, { failures: { 'tofu plan': { code: 1, stderr: '' } } });
    assert.throws(setUp, /tofu plan failed with exit code 1/);
  });

  for (const dispatch of ['', '{}']) {
    test(`does not watch a run GitHub did not name: '${dispatch}'`, (t) => {
      const { lines, setUp } = failing(t, { dispatch });
      assert.throws(setUp, /did not say which run/);
      assert.ok(!lines().some((line) => line.startsWith('gh run')));
    });
  }

  test('fails when the workflow run fails', (t) => {
    const { setUp } = failing(t, { failures: { 'gh run watch': { code: 1, stderr: '' } } });
    assert.throws(setUp, /gh run watch failed/);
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
