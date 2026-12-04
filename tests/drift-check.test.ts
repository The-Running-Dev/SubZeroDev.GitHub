// Calls the drift check with git, tofu, the push monitor and the clock all faked: nothing
// here reaches GitHub, a database or the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkAndReport, checkDrift, defaultRepository, nextCheck, run, summary } from '../scripts/drift-check.ts';
import type { Clock } from '../scripts/drift-check.ts';
import type { ProcessResult, Runner } from '../scripts/lib/process.ts';
import { testContext, testEnv, testRoot } from './helpers.ts';

const passphrase = 'test-passphrase-0123';
const token = 'github-token-value';
const password = 'database-password-value';
const push = 'http://monitor.example/api/push/push-token-value?status=up';

interface World {
  // What tofu plan exits with: 0 no changes, 2 changes.
  plan: number;
  changes: { address: string; change: { actions: string[]; after?: unknown } }[] | undefined;
  failures: Record<string, { stderr: string }>;
  missing: string[];
  // What the monitor answers, or the error reaching it.
  monitor: number | Error;
}

function setup(t: TestContext, world: Partial<World> = {}, env: NodeJS.ProcessEnv = {}) {
  const state: World = { plan: 0, changes: [], failures: {}, missing: [], monitor: 200, ...world };
  const calls: { line: string; timeout: number | undefined }[] = [];
  const folders: string[] = [];
  const sent: URL[] = [];
  const runner: Runner = (command, args, options = {}) => {
    const words = args.filter((arg) => !arg.startsWith('-chdir='));
    const name = `${command} ${words[0]}`;
    calls.push({ line: `${command} ${words.join(' ')}`, timeout: options.timeout });
    if (command === 'git') folders.push(args.at(-1)!);
    const result = (code: number, stdout = '', stderr = ''): ProcessResult => ({ code, stdout, stderr, found: true });
    if (state.missing.includes(command)) return { code: 1, stdout: '', stderr: '', found: false };
    if (state.failures[name]) return result(1, '', state.failures[name].stderr);
    if (name === 'tofu plan') return result(state.plan, 'a-planned-value');
    if (name === 'tofu show') return result(0, JSON.stringify({ resource_changes: state.changes }));
    return result(0);
  };
  const send = (async (url: URL) => {
    sent.push(url);
    if (state.monitor instanceof Error) throw state.monitor;
    return new Response('', { status: state.monitor });
  }) as typeof fetch;
  const ctx = testContext(testRoot(t), {
    env: testEnv({ TF_VAR_state_passphrase: passphrase, GITHUB_TOKEN: token, PGHOST: 'db', PGPASSWORD: password, DRIFT_PUSH_URL: push, ...env }),
    run: runner,
  });
  const lines = (): string[] => calls.map((call) => call.line);
  return { state, ctx, calls, lines, folders, sent, send };
}

describe('drift-check: the schedule', () => {
  for (const [now, next] of [
    ['2026-12-04T18:00:00Z', '2026-12-07T05:41:00.000Z'],
    ['2026-12-06T23:59:59Z', '2026-12-07T05:41:00.000Z'],
    ['2026-12-07T05:40:59Z', '2026-12-07T05:41:00.000Z'],
    ['2026-12-07T05:41:00Z', '2026-12-14T05:41:00.000Z'],
    ['2026-12-07T12:00:00Z', '2026-12-14T05:41:00.000Z'],
    ['2026-12-08T00:00:00Z', '2026-12-14T05:41:00.000Z'],
    ['2026-12-31T00:00:00Z', '2027-01-04T05:41:00.000Z'],
  ]) {
    test(`after ${now} comes ${next}`, () => {
      assert.equal(nextCheck(new Date(now)).toISOString(), next);
    });
  }
});

describe('drift-check: one check', () => {
  test('clones main, plans without locking and leaves nothing behind', (t) => {
    const { ctx, calls, lines, folders } = setup(t);
    assert.deepEqual(checkDrift(ctx), { status: 'clean' });
    assert.deepEqual(lines(), [
      `git clone --quiet --depth 1 --branch main ${defaultRepository} ${folders[0]}`,
      'tofu init -input=false -no-color',
      'tofu plan -input=false -lock=false -no-color -detailed-exitcode -out=drift.tfplan',
    ]);
    assert.ok(calls.every((call) => call.timeout === 600_000));
    assert.ok(!existsSync(folders[0]));
  });

  test('clones another repository when told to', (t) => {
    const { ctx, lines } = setup(t, {}, { DRIFT_REPOSITORY: '/sandbox' });
    checkDrift(ctx);
    assert.match(lines()[0], / main \/sandbox /);
  });

  test('names what would change, without values or untouched resources', (t) => {
    const { ctx } = setup(t, {
      plan: 2,
      changes: [
        { address: 'a.kept', change: { actions: ['no-op'] } },
        { address: 'a.changed', change: { actions: ['update'], after: 'a-planned-value' } },
        { address: 'a.replaced', change: { actions: ['delete', 'create'] } },
      ],
    });
    assert.deepEqual(checkDrift(ctx), { status: 'drift', changes: ['update a.changed', 'delete/create a.replaced'] });
  });

  test('reports drift in a plan with no resource changes', (t) => {
    const { ctx } = setup(t, { plan: 2, changes: undefined });
    assert.deepEqual(checkDrift(ctx), { status: 'drift', changes: [] });
  });

  for (const command of ['git clone', 'tofu init', 'tofu plan', 'tofu show']) {
    test(`reports a failing ${command}, hiding the secrets`, (t) => {
      const { ctx, folders } = setup(t, { plan: 2, failures: { [command]: { stderr: `bad ${password} ${passphrase} ${token}` } } });
      const result = checkDrift(ctx);
      assert.equal(result.status, 'failed');
      assert.equal(result.status === 'failed' && result.error, `${command} failed with exit code 1.\nbad <hidden> <hidden> <hidden>`);
      assert.ok(!existsSync(folders[0]));
    });
  }

  test('hides a connection string tofu quotes', (t) => {
    const { ctx } = setup(t, { failures: { 'tofu init': { stderr: 'parse "postgres://u:FakePw": invalid port' } } }, { PG_CONN_STR: 'postgres://u:FakePw' });
    const result = checkDrift(ctx);
    assert.ok(result.status === 'failed' && /could not be parsed/.test(result.error) && !result.error.includes('Fake'));
  });

  test('reports a program that is not installed', (t) => {
    const { ctx } = setup(t, { missing: ['tofu'] });
    assert.deepEqual(checkDrift(ctx), { status: 'failed', error: "'tofu' was not found on PATH." });
  });
});

describe('drift-check: the report', () => {
  test('summarizes each result', () => {
    assert.match(summary({ status: 'clean' }), /^No drift/);
    assert.match(summary({ status: 'failed', error: 'detail' }), /^The drift check failed\. See/);
    assert.match(summary({ status: 'drift', changes: [] }), /other than a resource/);
    assert.equal(summary({ status: 'drift', changes: ['update a', 'create b'] }), 'Drift in 2: update a, create b');
    assert.equal(summary({ status: 'drift', changes: ['1', '2', '3', '4', '5', '6', '7'] }), 'Drift in 7: 1, 2, 3, 4, 5, and 2 more');
  });

  test('tells the monitor up when nothing drifted, keeping its address out of the log', async (t) => {
    const { ctx, sent, send } = setup(t);
    assert.equal(await checkAndReport(ctx, send), true);
    assert.equal(sent[0].pathname, '/api/push/push-token-value');
    assert.deepEqual([...sent[0].searchParams.keys()], ['status', 'msg']);
    assert.equal(sent[0].searchParams.get('status'), 'up');
    assert.match(ctx.log.text(), /\[OK\] No drift/);
    assert.ok(!ctx.log.text().includes('push-token-value'));
  });

  test('tells the monitor down on drift and logs every address', async (t) => {
    const changes = Array.from({ length: 7 }, (_, index) => ({ address: `a.r${index}`, change: { actions: ['update'] } }));
    const { ctx, sent, send } = setup(t, { plan: 2, changes });
    assert.equal(await checkAndReport(ctx, send), false);
    assert.equal(sent[0].searchParams.get('status'), 'down');
    assert.match(sent[0].searchParams.get('msg')!, /^Drift in 7: update a\.r0.*and 2 more$/);
    assert.match(ctx.log.text(), /\[WARN\] Drift:\nupdate a\.r0\n[\s\S]*update a\.r6/);
    assert.ok(!ctx.log.text().includes('a-planned-value'));
  });

  test('logs drift outside the resources', async (t) => {
    const { ctx, send } = setup(t, { plan: 2 });
    await checkAndReport(ctx, send);
    assert.match(ctx.log.text(), /\[WARN\] Drift: the plan changes something other than a resource/);
  });

  test('tells the monitor down when the check fails, with the error in the log only', async (t) => {
    const { ctx, sent, send } = setup(t, { failures: { 'tofu init': { stderr: 'connection refused' } } });
    assert.equal(await checkAndReport(ctx, send), false);
    assert.equal(sent[0].searchParams.get('status'), 'down');
    assert.ok(!sent[0].href.includes('refused'));
    assert.match(ctx.log.text(), /connection refused/);
  });

  for (const [title, monitor, message] of [
    ['refuses', 404, /could not be told: it answered HTTP 404/],
    ['cannot be reached', new Error('fetch failed'), /could not be told: fetch failed/],
  ] as const) {
    test(`does not pass when the monitor ${title}`, async (t) => {
      const { ctx, send } = setup(t, { monitor });
      assert.equal(await checkAndReport(ctx, send), false);
      assert.match(ctx.log.text(), message);
      assert.ok(!ctx.log.text().includes('push-token-value'));
    });
  }

  test('passes without a monitor, and says none was told', async (t) => {
    const { ctx, sent, send } = setup(t, {}, { DRIFT_PUSH_URL: '' });
    assert.equal(await checkAndReport(ctx, send), true);
    assert.equal(sent.length, 0);
    assert.match(ctx.log.text(), /DRIFT_PUSH_URL is not set/);
  });
});

describe('drift-check: command line', () => {
  const clock = (send: typeof fetch): Clock => ({ now: () => new Date('2026-12-04T00:00:00Z'), sleep: async () => {}, send });

  for (const [title, env, message] of [
    ['a short passphrase', { TF_VAR_state_passphrase: 'short' }, /16\+ characters/],
    ['no passphrase', { TF_VAR_state_passphrase: '' }, /TF_VAR_state_passphrase/],
    ['no GitHub token', { GITHUB_TOKEN: '' }, /Set GITHUB_TOKEN/],
    ['no database', { PGHOST: '' }, /Set PG_CONN_STR or the libpq PG\* variables/],
  ] as const) {
    test(`refuses ${title}`, async (t) => {
      const { ctx, lines, send } = setup(t, {}, env);
      await assert.rejects(run(['--once'], ctx, clock(send)), message);
      assert.deepEqual(lines(), []);
    });
  }

  test('accepts a connection string in place of PG variables', async (t) => {
    const { ctx, send } = setup(t, {}, { PGHOST: '', PG_CONN_STR: 'postgres://db/tofu' });
    await run(['--once'], ctx, clock(send));
  });

  test('fails --once when the check does not pass', async (t) => {
    const { ctx, send } = setup(t, { plan: 2 });
    await assert.rejects(run(['--once'], ctx, clock(send)), /The check did not pass/);
  });

  test('keeps checking each Monday, waiting again if woken early', async (t) => {
    const { ctx, sent, send } = setup(t, { plan: 2 });
    let now = Date.parse('2026-12-04T00:00:00Z');
    const waits: number[] = [];
    const ticking: Clock = {
      now: () => new Date(now),
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
        if (sent.length === 2) throw new Error('enough');
        // The first timer fires a second early.
        now += waits.length === 1 ? milliseconds - 1000 : milliseconds;
      },
      send,
    };
    await assert.rejects(run([], ctx, ticking), /enough/);
    const day = 24 * 60 * 60 * 1000;
    assert.deepEqual(waits, [3 * day + 20_460_000, 1000, 7 * day]);
    assert.match(ctx.log.text(), /Next check: 2026-12-07T05:41:00\.000Z[\s\S]*Next check: 2026-12-14T05:41:00\.000Z/);
  });

  test('takes no other options', async (t) => {
    const { ctx, send } = setup(t);
    await assert.rejects(run(['--force'], ctx, clock(send)), /Unknown option/);
  });

  test('refuses on one line without a passphrase', (t) => {
    const result = spawnSync(process.execPath, [join(testRoot(t), 'scripts', 'drift-check.ts'), '--once'], { env: testEnv(), encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'Set TF_VAR_state_passphrase (16+ characters) before running.');
  });
});
