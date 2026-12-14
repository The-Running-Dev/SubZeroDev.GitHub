// The adoption libraries' edge paths: GitHub answers the adoption tests do not reach, the
// run lock and state host (S1.18, S1.27), the protection comparison and the plan guard's
// refusals (I5) and the Main verification's mismatch reasons.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { AdoptionError } from '../scripts/lib/errors.ts';
import type { AdoptionCode } from '../scripts/lib/errors.ts';
import {
  assertAccess, initialiseMain, readBranchFacts, readClassicProtection, readRepository, removeClassicProtection, requiredCheck,
} from '../scripts/lib/github.ts';
import type { BranchRule, Ruleset } from '../scripts/lib/github.ts';
import type { AdoptionRecord } from '../scripts/lib/owners.ts';
import { ownerOption, renameWithRetry } from '../scripts/lib/owners.ts';
import { assertAdoptionPlan, assertTargetScopedPlan, judgeMainRules } from '../scripts/lib/plan-guard.ts';
import type { MainState, Plan, PlanBaseline } from '../scripts/lib/plan-guard.ts';
import {
  canonical, compareProtection, effectiveProtection, emptyProtection, keptStricter, parseReduction, standardRules, unlisted,
} from '../scripts/lib/protection.ts';
import { acquireRunLock, assertStateHost, defaultMachine, takeOver } from '../scripts/lib/run-lock.ts';
import { createWorld, emptyRepository, engineRepository, owner, readJsonFile, repositoryAddress, rulesetAddress, rulesetAfter, testMachine, writeJson } from './adoption-fakes.ts';
import { acceptedPlans, memoryLog, tempDir } from './helpers.ts';

function throwsCode(action: () => unknown, code: AdoptionCode, pattern?: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AdoptionError, `expected an AdoptionError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

const name = 'Example.Engine';
const path = (rest: string) => `repos/${owner}/${name}${rest}`;

describe('GitHub client', () => {
  test('a 403 with no rate limit left is RateLimited', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', path(''), { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' } });
    throwsCode(() => readRepository(world.ctx, owner, name), 'RateLimited', /1700000000/);
  });

  test('a 429 with retry-after is RateLimited', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', path(''), { status: 429, body: { message: 'slow down' }, headers: { 'retry-after': '30' } });
    throwsCode(() => readRepository(world.ctx, owner, name), 'RateLimited', /after 30/);
  });

  test('a 403 asking for GitHub Pro is PlanForbidden', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', path('/branches/main/protection'), { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } });
    throwsCode(() => readClassicProtection(world.ctx, owner, name, 'main'), 'PlanForbidden');
  });

  test('a 404 is NotFound and any other failure ApiFailed', (t) => {
    const world = createWorld(t);
    throwsCode(() => readRepository(world.ctx, owner, 'Missing.Repo'), 'NotFound');
    world.github.reply('GET', path(''), { status: 500, body: 'boom' });
    throwsCode(() => readRepository(world.ctx, owner, name), 'ApiFailed', /500 boom/);
  });

  test('an answer with no HTTP status line is ApiFailed', (t) => {
    const world = createWorld(t);
    world.ctx.run = () => ({ code: 1, stdout: '', stderr: 'gh: not logged in', found: true });
    throwsCode(() => readRepository(world.ctx, owner, name), 'ApiFailed', /not logged in/);
  });

  test('an organization owner needs an active admin membership', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', 'user/memberships/orgs/AbsoluteZeroDev',
      { status: 200, body: { role: 'admin', state: 'active' } },
      { status: 200, body: { role: 'member', state: 'active' } },
      { status: 200, body: { role: 'admin', state: 'pending' } });
    assertAccess(world.ctx, 'AbsoluteZeroDev');
    throwsCode(() => assertAccess(world.ctx, 'AbsoluteZeroDev'), 'NoAdmin');
    throwsCode(() => assertAccess(world.ctx, 'AbsoluteZeroDev'), 'NoAdmin');
  });

  test('a token of another login is NoAdmin', (t) => {
    const world = createWorld(t);
    world.github.login = 'someone-else';
    throwsCode(() => assertAccess(world.ctx, owner), 'NoAdmin', /someone-else/);
  });

  test('a main ref that is neither present, empty nor missing is ApiFailed', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', path('/git/ref/heads/main'), { status: 404, body: { message: 'Not Found' } });
    world.github.reply('GET', path('/branches?per_page=100'), { status: 200, body: [] });
    throwsCode(() => readBranchFacts(world.ctx, owner, name), 'ApiFailed', /answered 404/);
  });

  test('a classic protection 404 other than "Branch not protected" is ApiFailed', (t) => {
    const world = createWorld(t);
    world.github.reply('GET', path('/branches/main/protection'), { status: 404, body: { message: 'Branch not found' } });
    throwsCode(() => readClassicProtection(world.ctx, owner, name, 'main'), 'ApiFailed', /Branch not found/);
  });

  test('classic protection with contexts only gives unpinned checks', (t) => {
    const world = createWorld(t, [[engineRepository({ classic: { required_status_checks: { strict: true, contexts: ['build'] } } }), []]]);
    assert.deepEqual(readClassicProtection(world.ctx, owner, name, 'main')!.checks, [{ context: 'build' }]);
  });

  test('removing classic protection reports AlreadyAbsent, a 404 of another kind and protection that stays', (t) => {
    const world = createWorld(t, [[engineRepository({ classic: null }), []]]);
    assert.equal(removeClassicProtection(world.ctx, owner, name, 'main'), 'AlreadyAbsent');
    world.github.reply('DELETE', path('/branches/main/protection'), { status: 404, body: { message: 'Not Found' } });
    throwsCode(() => removeClassicProtection(world.ctx, owner, name, 'main'), 'ApiFailed', /404 Not Found/);
    world.github.reply('DELETE', path('/branches/main/protection'), { status: 204 });
    world.github.reply('GET', path('/branches/main/protection'), { status: 200, body: { required_status_checks: null } });
    throwsCode(() => removeClassicProtection(world.ctx, owner, name, 'main'), 'ApiFailed', /still there/);
  });

  test('initialising main stops on a main that exists, branches that appeared, a race and a refusal', (t) => {
    const empty = emptyRepository();
    const world = createWorld(t, [[engineRepository(), []], [empty, []]]);
    assert.equal(initialiseMain(world.ctx, owner, name), 'AlreadyHasBranch');

    const emptyPath = (rest: string) => `repos/${owner}/${empty.name}${rest}`;
    empty.branches = ['dev'];
    throwsCode(() => initialiseMain(world.ctx, owner, empty.name), 'BaselineChanged', /dev/);

    empty.branches = [];
    world.github.reply('PUT', emptyPath('/contents/README.md'), { status: 409, body: { message: 'conflict' } });
    world.github.reply('GET', emptyPath('/git/ref/heads/main'),
      { status: 409, body: { message: 'Git Repository is empty.' } }, { status: 200, body: { ref: 'refs/heads/main' } });
    throwsCode(() => initialiseMain(world.ctx, owner, empty.name), 'BaselineChanged', /gained a main branch/);

    world.github.reply('PUT', emptyPath('/contents/README.md'), { status: 422, body: { message: 'Invalid request' } });
    throwsCode(() => initialiseMain(world.ctx, owner, empty.name), 'InitFailed', /422 Invalid request/);
  });

  test('a required check with no or a negative app is unpinned', () => {
    assert.deepEqual(requiredCheck('a', null), { context: 'a' });
    assert.deepEqual(requiredCheck('a', -1), { context: 'a' });
    assert.deepEqual(requiredCheck('a', 7), { context: 'a', integration_id: 7 });
  });
});

describe('run lock and state host (S1.18, S1.27)', () => {
  function checkout(t: TestContext, hostName: string | null = 'test-host'): string {
    const root = join(tempDir(t), 'checkout');
    mkdirSync(join(root, '.git'), { recursive: true });
    if (hostName) writeJson(join(root, '.adoption', 'host.json'), { host: hostName, since: '2026-12-01T00:00:00Z', state_serial: 1, state_lineage: 'l' });
    else mkdirSync(join(root, '.adoption'), { recursive: true });
    return root;
  }

  test('a linked worktree is NotPrimaryCheckout', (t) => {
    const root = checkout(t);
    rmSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git'), 'gitdir: elsewhere\n');
    throwsCode(() => assertStateHost(root, testMachine()), 'NotPrimaryCheckout');
  });

  test('a Dropbox conflicted copy of the state or under .adoption is ConflictedCopy', (t) => {
    const root = checkout(t);
    writeFileSync(join(root, "terraform (laptop's conflicted copy 2026-12-12).tfstate"), '{}');
    throwsCode(() => assertStateHost(root, testMachine()), 'ConflictedCopy', /conflicted copy/);

    const other = checkout(t);
    mkdirSync(join(other, '.adoption', 'snapshots'), { recursive: true });
    writeFileSync(join(other, '.adoption', 'snapshots', "x (laptop's conflicted copy).json"), '{}');
    throwsCode(() => assertStateHost(other, testMachine()), 'ConflictedCopy', /\.adoption\/snapshots\//);
  });

  test('no host file or another host is WrongHost', (t) => {
    throwsCode(() => assertStateHost(checkout(t, null), testMachine()), 'WrongHost', /no \.adoption\/host\.json/);
    throwsCode(() => assertStateHost(checkout(t, 'laptop'), testMachine()), 'WrongHost', /laptop/);
  });

  test('a lock held on another host or by a live process is RunLocked; a dead one is replaced', (t) => {
    const root = checkout(t);
    const lock = join(root, '.adoption', 'run.lock');
    writeJson(lock, { pid: 1, host: 'laptop', command: 'apply', started_at: 'then', token: 't' });
    throwsCode(() => acquireRunLock(root, 'prepare', testMachine()), 'RunLocked', /on laptop/);

    writeJson(lock, { pid: 9, host: 'test-host', command: 'apply', started_at: 'then', token: 't' });
    throwsCode(() => acquireRunLock(root, 'prepare', testMachine({ alive: () => true })), 'RunLocked', /pid 9/);

    const log = memoryLog();
    const held = acquireRunLock(root, 'prepare', testMachine(), log);
    assert.match(log.text(), /no longer running/);
    assert.equal(readJsonFile(lock).command, 'prepare');
    writeJson(lock, { pid: 9, host: 'test-host', command: 'other', started_at: 'now', token: 'not-ours' });
    held.release();
    assert.ok(existsSync(lock), 'a lock someone else took stays');
  });

  test('only the run that holds run.lock.reclaim replaces a dead lock, and it can still lose the lock', (t) => {
    const root = checkout(t);
    const lock = join(root, '.adoption', 'run.lock');
    const dead = { pid: 9, host: 'test-host', command: 'apply', started_at: 'then', token: 't' };
    writeJson(lock, dead);
    writeJson(`${lock}.reclaim`, { pid: 8 });
    throwsCode(() => acquireRunLock(root, 'prepare', testMachine()), 'RunLocked', /replacing a dead/);
    assert.equal(readJsonFile(lock).token, 't');

    // Another run creates its lock between this run's removal of the dead one and its own create.
    rmSync(`${lock}.reclaim`);
    const log = memoryLog();
    const racing = { ...log, warn: (message: string) => { log.warn(message); writeJson(lock, { ...dead, pid: 10, token: 'theirs' }); } };
    throwsCode(() => acquireRunLock(root, 'prepare', testMachine(), racing), 'RunLocked', /took \.adoption\/run\.lock first/);
    assert.equal(readJsonFile(lock).token, 'theirs');
    assert.ok(!existsSync(`${lock}.reclaim`));

    writeFileSync(lock, '');
    throwsCode(() => acquireRunLock(root, 'prepare', testMachine()), 'RunLocked', /unreadable/);
  });

  test('a state older than, or other than, the one the last run left is StateRolledBack; release records it', (t) => {
    const root = checkout(t);
    const state = join(root, 'terraform.tfstate');
    writeJson(state, { serial: 0, lineage: 'l' });
    throwsCode(() => assertStateHost(root, testMachine()), 'StateRolledBack', /serial 0, older than serial 1/);
    writeJson(state, { serial: 5, lineage: 'other' });
    throwsCode(() => assertStateHost(root, testMachine()), 'StateRolledBack', /lineage other, not l/);
    writeJson(state, { serial: 5, lineage: 'l' });
    acquireRunLock(root, 'apply', testMachine()).release();
    const recorded = readJsonFile(join(root, '.adoption', 'host.json'));
    assert.deepEqual([recorded.state_serial, recorded.state_lineage], [5, 'l']);
  });

  test('takeover refuses while a run on this host holds the lock', (t) => {
    const root = checkout(t, 'laptop');
    writeJson(join(root, '.adoption', 'run.lock'), { pid: 9, host: 'test-host', command: 'apply', started_at: 'then', token: 't' });
    throwsCode(() => takeOver(root, 'laptop', () => 'laptop', testMachine({ alive: () => true })), 'RunLocked', /pid 9\) is running on this host/);
    assert.equal(readJsonFile(join(root, '.adoption', 'host.json')).host, 'laptop');
  });

  test('takeover needs a terminal, the recorded host and the typed name', (t) => {
    const root = checkout(t, 'laptop');
    throwsCode(() => takeOver(root, 'laptop', () => 'laptop', testMachine({ isTTY: false })), 'ConfirmationRequired', /interactive terminal/);
    throwsCode(() => takeOver(root, 'desktop', () => 'desktop', testMachine()), 'ConfirmationRequired', /names laptop/);
    throwsCode(() => takeOver(root, 'laptop', () => 'nope', testMachine()), 'ConfirmationRequired', /typed 'nope'/);
    assert.equal(readJsonFile(join(root, '.adoption', 'host.json')).host, 'laptop');
  });

  test('takeover quarantines the lock and host file and records the state identity', (t) => {
    const root = checkout(t, 'laptop');
    writeJson(join(root, '.adoption', 'run.lock'), { pid: 1, host: 'laptop', command: 'apply', started_at: 'then', token: 't' });
    writeJson(join(root, 'terraform.tfstate'), { serial: 12, lineage: 'abc' });
    let prompt = '';
    takeOver(root, 'laptop', (text) => { prompt = text; return ' laptop '; }, testMachine(), memoryLog());
    assert.match(prompt, /serial 12, lineage abc/);
    assert.match(prompt, /apply on laptop since then/);
    const host = readJsonFile(join(root, '.adoption', 'host.json'));
    assert.deepEqual([host.host, host.state_serial, host.state_lineage], ['test-host', 12, 'abc']);
    assert.deepEqual(readdirSync(join(root, '.adoption', 'quarantine')).sort((a, b) => a.localeCompare(b)),
      ['2026-12-12T10-00-00.000Z-host.json', '2026-12-12T10-00-00.000Z-run.lock']);
    assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
  });

  test('takeover from none on a checkout with no host or state', (t) => {
    const root = checkout(t, null);
    let prompt = '';
    takeOver(root, 'none', (text) => { prompt = text; return 'none'; }, testMachine());
    assert.match(prompt, /serial none, lineage none/);
    assert.match(prompt, /none recorded\. Lock: none/);
    assert.equal(readJsonFile(join(root, '.adoption', 'host.json')).host, 'test-host');
  });

  test('the default machine is this process', () => {
    const machine = defaultMachine();
    assert.equal(machine.pid, process.pid);
    assert.ok(machine.alive(process.pid));
    assert.ok(!machine.alive(2 ** 22 + 12345));
    assert.ok(machine.now() instanceof Date);
  });
});

describe('atomic writes', () => {
  const failing = (codes: (string | null)[]) => {
    const calls: string[] = [];
    const rename = (from: string, to: string) => {
      calls.push(`${from}->${to}`);
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
    };
    return { calls, rename };
  };

  test('retries a rename Dropbox holds for a moment (EPERM), then succeeds', () => {
    const { calls, rename } = failing(['EPERM', 'EBUSY', null]);
    const waits: number[] = [];
    renameWithRetry('a.adopt-tmp', 'a', rename, (ms) => waits.push(ms));
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [100, 100]);
  });

  test('gives up after 20 attempts and throws the last error', () => {
    const { calls, rename } = failing(Array(25).fill('EPERM'));
    assert.throws(() => renameWithRetry('a.adopt-tmp', 'a', rename, () => {}), { code: 'EPERM' });
    assert.equal(calls.length, 20);
  });

  test('throws any other error at once', () => {
    const { calls, rename } = failing(['ENOENT']);
    assert.throws(() => renameWithRetry('a.adopt-tmp', 'a', rename, () => { throw new Error('no wait expected'); }), { code: 'ENOENT' });
    assert.equal(calls.length, 1);
  });
});

describe('protection', () => {
  const ruleset = (id: number, bypass: unknown[] = []): Ruleset => ({
    id, name: 'R', source: 'Repository', enforcement: 'active', target: 'branch', include: [], exclude: [], bypass_actors: bypass, checks: [], raw: {},
  });

  test('canonical ignores key order and writes undefined as null', () => {
    assert.equal(canonical({ b: 1, a: [true, null] }), canonical({ a: [true, null], b: 1 }));
    assert.equal(canonical(undefined), 'null');
  });

  test('classic protection alone sets every flag it holds', () => {
    const raw = {
      required_pull_request_reviews: { required_approving_review_count: 2, dismiss_stale_reviews: true, require_code_owner_reviews: true, require_last_push_approval: true },
      required_conversation_resolution: { enabled: true }, required_status_checks: { strict: true },
      allow_deletions: { enabled: false }, allow_force_pushes: { enabled: false }, required_linear_history: { enabled: true },
      required_signatures: { enabled: true }, lock_branch: { enabled: true }, restrictions: { users: [] }, enforce_admins: { enabled: true },
    };
    const protection = effectiveProtection({ checks: [{ context: 'b' }, { context: 'a' }, { context: 'a' }], raw }, [], []);
    assert.deepEqual(protection, {
      pull_request_required: true, required_approving_review_count: 2, dismiss_stale_reviews: true, require_code_owner_review: true,
      require_last_push_approval: true, required_conversation_resolution: true, allowed_merge_methods: ['merge', 'squash', 'rebase'],
      required_checks: [{ context: 'a' }, { context: 'b' }], strict_required_checks: true, block_deletion: true, block_force_push: true,
      linear_history: true, signatures: true, lock_branch: true, push_restricted: true, bypass_actors: [], admins_bound: true,
    });
  });

  test('ruleset rules, bypass actors and admin bypass', () => {
    const rules: BranchRule[] = [
      { type: 'required_signatures', ruleset_id: 1, parameters: null },
      { type: 'update', ruleset_id: 1, parameters: null },
      { type: 'pull_request', ruleset_id: 1, parameters: { required_approving_review_count: 1, require_code_owner_review: true, require_last_push_approval: true, allowed_merge_methods: ['squash'] } },
    ];
    const admin = { actor_type: 'RepositoryRole', actor_id: 5, bypass_mode: 'always' };
    const team = { actor_type: 'Team', actor_id: 9, bypass_mode: 'pull_request' };
    const open = effectiveProtection(null, rules, [ruleset(1, [admin, team]), ruleset(2, [{ actor_type: 'OrganizationAdmin' }])]);
    assert.deepEqual([open.signatures, open.lock_branch, open.require_code_owner_review, open.admins_bound], [true, true, true, false]);
    assert.deepEqual(open.bypass_actors, ['RepositoryRole:5:always', 'Team:9:pull_request']);
    assert.deepEqual(open.allowed_merge_methods, ['squash']);
    assert.equal(effectiveProtection(null, rules, [ruleset(1, [team])]).admins_bound, true);
    assert.deepEqual(effectiveProtection(null, rules, [ruleset(1, [{ actor_type: 'Integration', actor_id: 3 }])]).bypass_actors, ['Integration:3:always']);
  });

  test('compareProtection reports each weakening and unlisted drops the listed ones', () => {
    const before = { ...emptyProtection(), linear_history: true, required_approving_review_count: 2, allowed_merge_methods: ['squash'],
      required_checks: [{ context: 'a', integration_id: 1 }, { context: 'b' }] };
    const after = { ...emptyProtection(), required_approving_review_count: 1, allowed_merge_methods: ['merge', 'squash'],
      required_checks: [{ context: 'a', integration_id: 2 }], bypass_actors: ['Team:9:always'] };
    const weaker = compareProtection(before, after);
    assert.deepEqual(weaker.map((entry) => entry.field), ['linear_history', 'required_approving_review_count', 'allowed_merge_methods', 'required_checks', 'required_checks', 'bypass_actors']);
    assert.deepEqual(weaker.find((entry) => entry.field === 'required_checks')!.after, { context: 'a', integration_id: 2 });
    assert.equal(weaker.filter((entry) => entry.field === 'required_checks')[1]!.after, null);
    const left = unlisted(weaker, [parseReduction('linear_history=false:squash only'), parseReduction('required_checks=b:retired')]);
    assert.deepEqual(left.map((entry) => entry.field), ['required_approving_review_count', 'allowed_merge_methods', 'required_checks', 'bypass_actors']);
  });

  test('keptStricter keeps only what is above the standard', () => {
    assert.deepEqual(keptStricter(emptyProtection()), {});
    assert.deepEqual(keptStricter({ ...emptyProtection(), strict_required_checks: true, required_approving_review_count: 1, allowed_merge_methods: ['squash'] }),
      { strict_required_checks: true, required_approving_review_count: 1, allowed_merge_methods: ['squash'] });
  });

  test('standardRules adds the checks rule only with checks', () => {
    assert.deepEqual(standardRules(1, [], {}).map((rule) => rule.type), ['deletion', 'non_fast_forward', 'pull_request']);
    const rules = standardRules(1, [{ context: 'a' }], { strict_required_checks: true });
    assert.equal(rules.at(-1)!.parameters.strict_required_status_checks_policy, true);
  });

  test('parseReduction reads JSON or text and refuses a malformed option', () => {
    assert.deepEqual(parseReduction('required_approving_review_count=0:solo owner'),
      { field: 'required_approving_review_count', before: null, after: 0, reason: 'solo owner' });
    assert.equal(parseReduction('required_checks=docs / Build:retired').after, 'docs / Build');
    for (const text of ['=1:x', 'nothing', 'linear_history=false', 'not_a_field=1:x', 'linear_history=false:  ']) {
      throwsCode(() => parseReduction(text), 'InvalidOption');
    }
  });
});

describe('plan guard (I5)', () => {
  const record: AdoptionRecord = {
    owner, name, id: 101, main_ruleset_id: 77, previous_ruleset_ids: [], checks: [], pins: {}, reductions: [], initialise_main: false,
  };
  const baseline: PlanBaseline = { protection: emptyProtection(), kept: [], others: [] };
  const before = new Map([[name, baseline]]);
  const main = rulesetAfter([], {});
  const repositoryChange = { address: repositoryAddress(name), change: { actions: ['no-op'], importing: { id: name }, after: { repo_id: 101 } } };
  const rulesetChange = (change: Record<string, unknown>) => ({ address: rulesetAddress(name), change: { actions: ['update'], importing: { id: `${name}:77` }, after: main, ...change } });
  const guard = (resource_changes: Plan['resource_changes'], records = [record]) => assertAdoptionPlan({ resource_changes }, records, before);

  test('a correct import passes and a plain no-op elsewhere is ignored', () => {
    guard([repositoryChange, rulesetChange({}), { address: 'module.repository["Other"].github_repository.this', change: { actions: ['no-op'] } }]);
    guard(undefined);
  });

  test('refuses moves, deletes and resources outside the adoptions', () => {
    throwsCode(() => guard([{ ...repositoryChange, previous_address: 'x' }]), 'PlanRefused', /moves from x/);
    throwsCode(() => guard([{ address: repositoryAddress(name), change: { actions: ['delete', 'create'] } }]), 'PlanRefused', /delete and create/);
    throwsCode(() => guard([{ address: 'github_team.x', change: { actions: ['create'] } }]), 'PlanRefused', /outside the selected adoptions/);
  });

  test('checks an AbsoluteZeroDev import at its own module address, naming both ids (S2.12)', () => {
    const infra: AdoptionRecord = { ...record, owner: 'AbsoluteZeroDev', name: 'SubZeroDev.Infra', id: 202, main_ruleset_id: 88 };
    const address = 'module.organization_repository["SubZeroDev.Infra"].github_repository.this';
    const records = [infra];
    const azd = (resource_changes: Plan['resource_changes']) => assertAdoptionPlan({ resource_changes }, records, new Map([['SubZeroDev.Infra', baseline]]));
    azd([{ address, change: { actions: ['no-op'], importing: { id: 'SubZeroDev.Infra' }, after: { repo_id: 202 } } }]);
    throwsCode(() => azd([{ address, change: { actions: ['no-op'], importing: { id: 'SubZeroDev.Infra' }, after: { repo_id: 999 } } }]),
      'PlanRefused', /imports SubZeroDev\.Infra with id 999, not SubZeroDev\.Infra with id 202/);
    // The The-Running-Dev address for an AbsoluteZeroDev record is outside the adoption.
    throwsCode(() => azd([{ address: repositoryAddress('SubZeroDev.Infra'), change: { actions: ['no-op'], importing: { id: 'SubZeroDev.Infra' }, after: { repo_id: 202 } } }]),
      'PlanRefused', /outside the selected adoptions/);
  });

  test('refuses a repository import of another name or id, or another id in state', () => {
    throwsCode(() => guard([{ address: repositoryAddress(name), change: { actions: ['no-op'], importing: { id: 'Other' }, after: { repo_id: 101 } } }]), 'PlanRefused', /imports Other/);
    throwsCode(() => guard([{ address: repositoryAddress(name), change: { actions: ['update'], after: { repo_id: 5 } } }]), 'PlanRefused', /imports nothing with id 5/);
    throwsCode(() => guard([{ address: repositoryAddress(name), change: { actions: ['update'], before: { repo_id: 5 }, after: { repo_id: 5 } } }]), 'PlanRefused', /holds id 5 in state/);
    guard([{ address: repositoryAddress(name), change: { actions: ['update'], before: { repo_id: 101 }, after: { repo_id: 101 } } }]);
  });

  test('refuses a ruleset import of another id, a create when one is recorded, and another id in state', () => {
    throwsCode(() => guard([rulesetChange({ importing: { id: `${name}:78` } })]), 'PlanRefused', /must import .*:77/);
    throwsCode(() => guard([rulesetChange({ actions: ['create'], importing: undefined })]), 'PlanRefused', /must import/);
    throwsCode(() => guard([rulesetChange({ importing: undefined, before: { ruleset_id: '78' } })]), 'PlanRefused', /must import/);
    guard([rulesetChange({ importing: undefined, before: { ruleset_id: '77' } })]);
  });

  test('with no Main ruleset recorded, only a create or one already in state passes', () => {
    const none = { ...record, main_ruleset_id: null };
    guard([rulesetChange({ actions: ['create'], importing: undefined })], [none]);
    guard([rulesetChange({ importing: undefined, before: { ruleset_id: '900' } })], [none]);
    throwsCode(() => guard([rulesetChange({})], [none]), 'PlanRefused', /must create the ruleset/);
  });

  test('refuses unknown values and a ruleset that is not the active Main on the default branch', () => {
    throwsCode(() => guard([rulesetChange({ after_unknown: { rules: [{ pull_request: [true] }], conditions: false } })]), 'PlanRefused', /leaves rules unknown/);
    for (const after of [{ ...main, name: 'Other' }, { ...main, target: 'tag' }, { ...main, enforcement: 'evaluate' },
      { ...main, conditions: [{ ref_name: [{ include: ['main'] }] }] }, { ...main, conditions: undefined }]) {
      throwsCode(() => guard([rulesetChange({ after })]), 'PlanRefused', /active Main ruleset/);
    }
  });

  test('flag rules in the plan count toward the protection after', () => {
    const strict = new Map([[name, { ...baseline, protection: { ...emptyProtection(), linear_history: true, signatures: true, lock_branch: true } }]]);
    const after = { ...main, rules: [{ ...(main.rules as any[])[0], required_linear_history: true, required_signatures: true, update: true }] };
    assertAdoptionPlan({ resource_changes: [rulesetChange({ after })] }, [record], strict);
    throwsCode(() => assertAdoptionPlan({ resource_changes: [rulesetChange({})] }, [record], strict), 'ReductionNotApproved', /linear_history.*signatures.*lock_branch/);
  });
});

describe('owner option and owner-aware target guard (S8)', () => {
  test('ownerOption falls back, matches either owner case-insensitively, and refuses anything else (S8.4)', () => {
    assert.equal(ownerOption(undefined, 'The-Running-Dev'), 'The-Running-Dev');
    assert.equal(ownerOption('absolutezerodev', 'The-Running-Dev'), 'AbsoluteZeroDev');
    assert.equal(ownerOption('The-Running-Dev', 'AbsoluteZeroDev'), 'The-Running-Dev');
    assert.throws(() => ownerOption('Someone', 'The-Running-Dev'),
      { message: "InvalidOption: --owner must be one of The-Running-Dev, AbsoluteZeroDev; got 'Someone'." });
  });

  for (const [owner, other] of [['The-Running-Dev', 'AbsoluteZeroDev'], ['AbsoluteZeroDev', 'The-Running-Dev']] as const) {
    test(`assertTargetScopedPlan under ${owner} accepts only its own module (S8.1, S8.7)`, () => {
      for (const publish of [false, true]) {
        const [create, activate] = acceptedPlans('X.Y', { withPath: true, publish, owner });
        assertTargetScopedPlan({ resource_changes: create } as Plan, 'Create', 'X.Y', true, publish, owner);
        assertTargetScopedPlan({ resource_changes: activate } as Plan, 'Activate', 'X.Y', true, publish, owner);
        const [wrong] = acceptedPlans('X.Y', { withPath: true, publish, owner: other });
        assert.throws(() => assertTargetScopedPlan({ resource_changes: wrong } as Plan, 'Create', 'X.Y', true, publish, owner),
          /^Error: Target-scoped Create plan refuses change at module\./);
      }
    });
  }
});

describe('Main verification', () => {
  const expected = { checks: [{ context: 'a', integration_id: 1 }], protection: {} };
  const main = (overrides: Partial<Ruleset> = {}): Ruleset => ({
    id: 900, name: 'Main', source: 'Repository', enforcement: 'active', target: 'branch', include: ['~DEFAULT_BRANCH'], exclude: [], bypass_actors: [], checks: [], raw: {}, ...overrides,
  });
  const state = (overrides: Partial<MainState> = {}): MainState => {
    const ruleset = overrides.ruleset ?? main();
    return { default_branch_name: 'main', facts: { kind: 'HasMain' }, ruleset, rules: standardRules(ruleset.id, expected.checks, {}), rulesets: [ruleset], ...overrides };
  };

  test('the standard rules verify, with other rulesets retained', () => {
    const other: BranchRule = { type: 'required_linear_history', ruleset_id: 300, parameters: null };
    const base = state();
    assert.deepEqual(judgeMainRules({ ...base, rules: [...base.rules, other] }, expected, emptyProtection(), []),
      { kind: 'Verified', ruleset_id: 900, retained: [{ ruleset_id: 300, rules: ['required_linear_history'] }] });
  });

  test('every mismatch is a reason', () => {
    const result = judgeMainRules(state({
      default_branch_name: 'trunk', facts: { kind: 'Branchless' },
      ruleset: main({ name: 'Old', source: 'Organization', enforcement: 'evaluate', target: 'tag', exclude: ['x'], bypass_actors: [{ actor_type: 'Team', actor_id: 1 }] }),
    }), expected, { ...emptyProtection(), signatures: true }, []);
    assert.equal(result.kind, 'Mismatch');
    assert.deepEqual((result as { reasons: string[] }).reasons, [
      'default branch is trunk', 'main ref missing', 'ruleset 900 is Old from Organization', 'ruleset 900 is evaluate',
      'ruleset 900 does not target exactly ~DEFAULT_BRANCH', 'ruleset 900 has bypass actors',
      'signatures weaker than before (true -> false)', 'bypass_actors weaker than before (null -> "Team:1:always")',
    ]);
  });

  test('rules other than the definition\'s are a reason', () => {
    const result = judgeMainRules(state({ rules: standardRules(900, [], {}) }), expected, emptyProtection(), []);
    assert.deepEqual(result, { kind: 'Mismatch', reasons: ['ruleset 900 rules differ from the definition\'s checks and protection'] });
  });

  test('a ruleset with no rules on main is a reason', () => {
    const result = judgeMainRules(state({ rules: [] }), expected, emptyProtection(), []);
    assert.deepEqual(result, { kind: 'Mismatch', reasons: ['ruleset 900 not in rules for main'] });
  });
});
