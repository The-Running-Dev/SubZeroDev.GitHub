// Calls createRepository against a throwaway root, so the real repositories/ folder is
// never read or written. tofu is a recording stand-in and the "GitHub" remote is a local
// bare repository.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { jsonText } from '../scripts/lib/owners.ts';
import { createRepository } from '../scripts/new-repository.ts';
import type { RepositoryOptions } from '../scripts/new-repository.ts';
import { acceptedPlans, createGitRepository, git, repositoryRoot, testContext, testEnv, testRoot, tofuMock } from './helpers.ts';

const name = 'Example.Repository';
const passphrase = 'test-passphrase-0123';
const token = 'test-token';
const repositoryAddress = `module.repository["${name}"].github_repository.this`;
const rulesetAddress = `module.repository["${name}"].github_repository_ruleset.main`;

function setup(t: TestContext, options: { cloneUrl?: string; env?: NodeJS.ProcessEnv } = {}) {
  const root = testRoot(t);
  const { mock, runner } = tofuMock({ repositoryName: name, cloneUrl: options.cloneUrl });
  const ctx = testContext(root, {
    env: testEnv(options.env ?? { TF_VAR_state_passphrase: passphrase, GITHUB_TOKEN: token }),
    run: runner,
  });
  const definition = join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`);
  const planFile = join(root, 'new-repository.tfplan');
  const create = (options: Partial<RepositoryOptions> = {}) => createRepository({ name, ...options }, ctx);
  // The guard is always on, so each plan is one it accepts unless a test sets its own.
  mock.plans = [creationPlan(false)];
  return { root, mock, ctx, definition, planFile, create };
}

// A local repository with one commit on main, and an empty bare one standing in for GitHub.
function setupWithPath(t: TestContext, cloneUrl?: string) {
  const context = setup(t, { cloneUrl: cloneUrl ?? 'pending' });
  const local = join(context.root, '..', 'local');
  const remote = join(context.root, '..', 'remote.git');
  createGitRepository(local, { commit: true });
  createGitRepository(remote, { bare: true });
  if (!cloneUrl) context.mock.cloneUrl = remote;
  context.mock.plans = [creationPlan(true), activationPlan()];
  return { ...context, local, remote };
}

function setupReview(t: TestContext) {
  const { root, local, mock, create, ctx, definition } = setupWithPath(t);
  const state = join(root, 'terraform.tfstate');
  const seedHead = git(local, 'rev-parse', 'main');
  const destination = `repos/The-Running-Dev/${name}`;
  const plans = join(root, '.adoption', 'repository-plans');
  const { run } = ctx;
  const applied: Buffer[] = [];
  const pushes: string[][] = [];
  const remote = { exists: false, enforcement: 'disabled', head: '', count: 0, private: false, pushUrl: '', workspace: 'default', stateId: 4242 };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', found: true });
  const http = (status: number, body: unknown) => ok(`HTTP/2.0 ${status} status\r\n\r\n${JSON.stringify(body)}`);
  mkdirSync(join(root, 'modules', 'repository'), { recursive: true });
  writeFileSync(state, '{"encrypted_data":"state"}');
  ctx.run = (command, args, options) => {
    if (command === 'git' && args[1] === root) return ok(args[2] === 'rev-parse' ? 'f'.repeat(40) : '');
    if (command === 'git' && args.includes('-v') && remote.pushUrl) return ok('origin\t' + remote.pushUrl + ' (push)\n');
    if (command === 'git' && args.includes('get-url')) return ok(remote.pushUrl || `https://github.com/The-Running-Dev/${name}.git\n`);
    if (command === 'git' && args.includes('push')) {
      pushes.push(args);
      remote.head = seedHead;
      return ok();
    }
    if (command === 'gh' && args[0] === 'api') {
      const path = args.at(-1);
      if (path === 'user') return http(200, { login: 'The-Running-Dev', owned_private_repos: 0, public_repos: remote.count });
      if (path === 'user/repos?affiliation=owner&per_page=100&page=1' || path === `${destination}/branches?per_page=100`) return http(200, []);
      if (path === `${destination}/git/ref/heads/main`) return remote.head
        ? http(200, { ref: 'refs/heads/main', object: { type: 'commit', sha: remote.head } })
        : http(409, { message: 'Git Repository is empty.' });
      if (path === `${destination}/rulesets/3131`) return http(200, {
        id: 3131, name: 'Main', target: 'branch', source_type: 'Repository', enforcement: remote.enforcement,
      });
      if (!remote.exists) return http(404, { message: 'Not Found' });
      if (path === destination) return http(200, {
        id: 4242, full_name: `The-Running-Dev/${name}`, private: remote.private, default_branch: 'main', permissions: { admin: true },
      });
    }
    if (command === 'tofu' && args[1] === 'workspace') return ok(remote.workspace);
    if (command === 'tofu' && args[1] === 'show') {
      if (args.length === 3) return ok(JSON.stringify({ values: { root_module: { resources: [
        { address: repositoryAddress, values: { repo_id: remote.stateId } },
        { address: rulesetAddress, values: { ruleset_id: 3131 } },
      ] } } }));
      const envelope = JSON.parse(readFileSync(args.at(-1)!, 'utf8')) as { encrypted_data: string };
      return ok(Buffer.from(envelope.encrypted_data, 'base64').toString('utf8'));
    }
    const result = run(command, args, options);
    if (command === 'tofu' && args[1] === 'plan' && result.code === 0) {
      const path = args.find((arg) => arg.startsWith('-out='))!.slice(5);
      const encrypted_data = readFileSync(path).toString('base64');
      writeFileSync(path, JSON.stringify({ encrypted_data, nonce: mock.commands().length }));
    }
    if (command === 'tofu' && args[1] === 'apply') {
      applied.push(readFileSync(args.at(-1)!));
      remote.exists = true;
      if (options?.env?.TF_VAR_bootstrap_repositories === undefined) remote.enforcement = 'active';
    }
    return result;
  };
  const createReviewed = (options: Partial<RepositoryOptions>) => create({ path: local, seedHead, ...options });
  const preview = (options: Partial<RepositoryOptions> = {}) => {
    const before = new Set(existsSync(plans) ? readdirSync(plans) : []);
    createReviewed({ savePlan: true, ...options });
    const approval = readdirSync(plans).find((dir) => !before.has(dir))!;
    assert.match(approval, /^[a-f0-9]{64}$/);
    return { approval, path: join(plans, approval, 'bootstrap.tfplan') };
  };
  mock.plans = [creationPlan(true), creationPlan(true)];
  return { root, local, mock, ctx, definition, state, remote, seedHead, createReviewed, preview, applied, pushes };
}

interface ResourceChange {
  address: string;
  mode: string;
  change: { actions: string[]; before: Record<string, unknown> | null; after: Record<string, unknown>; [field: string]: unknown };
}

function change(address: string, actions: string[], fields: Record<string, unknown> = {}): ResourceChange {
  return { address, mode: 'managed', change: { actions, before: null, after: {}, ...fields } };
}

function creationPlan(withPath: boolean) {
  return [
    change(repositoryAddress, ['create'], { after: { name } }),
    change(rulesetAddress, ['create'], {
      after: { name: 'Main', repository: name, target: 'branch', enforcement: withPath ? 'disabled' : 'active' },
    }),
  ];
}

const environmentAddress = `module.repository["${name}"].github_repository_environment.release[0]`;
const branchPolicyAddress = `module.repository["${name}"].github_repository_environment_deployment_policy.release_branch[0]`;
const tagPolicyAddress = `module.repository["${name}"].github_repository_environment_deployment_policy.release_tag[0]`;

// The Create plan with --path and --publish: the repository, its ruleset, and the release
// environment with its main and v* deployment policies.
function publishPlan(withPath = true) {
  return [
    ...creationPlan(withPath),
    change(environmentAddress, ['create'], { after: { repository: name, environment: 'release' } }),
    change(branchPolicyAddress, ['create'], { after: { repository: name, environment: 'release', branch_pattern: 'main', tag_pattern: null } }),
    change(tagPolicyAddress, ['create'], { after: { repository: name, environment: 'release', branch_pattern: null, tag_pattern: 'v*' } }),
  ];
}

function activationPlan() {
  return [
    change(rulesetAddress, ['update'], {
      before: {
        id: '123', name: 'Main', repository: name, target: 'branch', enforcement: 'disabled',
        rules: [{ deletion: true, non_fast_forward: true }],
      },
      after: {
        rules: [{ non_fast_forward: true, deletion: true }], enforcement: 'active',
        target: 'branch', repository: name, name: 'Main', id: '123',
      },
      after_unknown: { id: false, rules: [{ deletion: false }] },
    }),
  ];
}

describe('reviewed repository bootstrap', () => {
  test('retains the preview, applies those exact bytes, seeds only the approved main, and reviews activation separately', (t) => {
    const { preview, createReviewed, applied, pushes, remote, seedHead, definition, mock } = setupReview(t);
    const creation = preview();
    assert.equal(existsSync(definition), false);
    assert.equal(applied.length, 0);
    assert.equal(remote.exists, false);
    createReviewed({ applyPlan: creation.approval });
    assert.equal(existsSync(definition), true);
    assert.deepEqual(applied, [readFileSync(creation.path)]);
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0].slice(-4), ['--recurse-submodules=no', '--force-with-lease=refs/heads/main:', 'origin', `${seedHead}:refs/heads/main`]);
    assert.equal(remote.enforcement, 'disabled');

    const activate = { path: undefined, activateMain: true };
    const activation = activationPlan();
    for (const resource of activation) {
      resource.change.before!.id = resource.change.after!.id = '3131';
    }
    mock.plans = [activation, activation];
    const approvedActivation = preview(activate);
    assert.equal(applied.length, 1);
    createReviewed({ ...activate, applyPlan: approvedActivation.approval });
    assert.deepEqual(applied, [readFileSync(creation.path), readFileSync(approvedActivation.path)]);
    assert.equal(pushes.length, 1);
    assert.equal(remote.enforcement, 'active');
  });

  test('refuses tampered retained bytes and restores the candidate definition', (t) => {
    const { preview, createReviewed, applied, definition } = setupReview(t);
    const { approval, path } = preview();
    writeFileSync(path, '{"encrypted_data":"a different plan"}');
    assert.throws(() => createReviewed({ applyPlan: approval }), /PlanStale/);
    assert.deepEqual(applied, []);
    assert.equal(existsSync(definition), false);
  });

  test('refuses missing state, an incomplete vacancy inventory or a different seed before creating a plan', (t) => {
    const { state, remote, createReviewed, mock, ctx } = setupReview(t);
    ctx.env.GIT_DIR = 'other';
    assert.throws(() => createReviewed({ savePlan: true }), /unset Git environment overrides/);
    delete ctx.env.GIT_DIR;
    const bytes = readFileSync(state);
    rmSync(state);
    assert.throws(() => createReviewed({ savePlan: true }), /existing encrypted terraform.tfstate/);
    writeFileSync(state, bytes);
    remote.count = 1;
    assert.throws(() => createReviewed({ savePlan: true }), /does not match its public and private counts/);
    assert.throws(() => createReviewed({ savePlan: true, seedHead: 'f'.repeat(40) }), /does not match the reviewed seed SHA/);
    assert.deepEqual(mock.commands(), []);
  });

  test('refuses a changed state, then refuses changed live plan contents with the original state', (t) => {
    const { preview, createReviewed, mock, state, applied, definition } = setupReview(t);
    const original = readFileSync(state);
    const { approval } = preview();
    writeFileSync(state, '{"encrypted_data":"other state"}');
    assert.throws(() => createReviewed({ applyPlan: approval }), /PlanStale/);
    writeFileSync(state, original);
    const changed = creationPlan(true);
    repository(changed).change.after!.description = 'Changed';
    mock.plans = [changed];
    assert.throws(() => createReviewed({ applyPlan: approval }), /read-only recheck differs/);
    assert.deepEqual(applied, []);
    assert.equal(existsSync(definition), false);
  });

  test('refuses a persisted alternate workspace or rewritten push URL, and never seeds a visibility mismatch', (t) => {
    const { preview, createReviewed, remote, applied, pushes, mock } = setupReview(t);
    remote.pushUrl = 'https://github.com/elsewhere/copy.git';
    assert.throws(() => createReviewed({ savePlan: true }), /exact approved GitHub repository/);
    assert.deepEqual(mock.commands(), []);
    remote.pushUrl = '';
    remote.workspace = 'copy';
    assert.throws(() => createReviewed({ savePlan: true }), /default OpenTofu workspace/);
    assert.deepEqual(mock.commands(), ['init']);
    remote.workspace = 'default';
    const { approval } = preview();
    remote.private = true;
    assert.throws(() => createReviewed({ applyPlan: approval }), /does not match the expected unarchived, managed repository/);
    assert.equal(applied.length, 1);
    assert.deepEqual(pushes, []);
  });

  test('resolves an unconfigured seed origin using real Git and refuses push URL rewrites', (t) => {
    const { local, preview, createReviewed, seedHead, applied, pushes } = setupReview(t);
    const approved = preview();
    assert.match(approved.approval, /^[a-f0-9]{64}$/);
    assert.equal(git(local, 'remote'), '');
    assert.equal(git(local, 'rev-parse', 'main'), seedHead);
    git(local, 'config', 'url.https://elsewhere.invalid/.pushInsteadOf', 'https://github.com/');
    assert.throws(() => createReviewed({ applyPlan: approved.approval }), /exact approved GitHub repository/);
    assert.deepEqual(applied, []);
    assert.deepEqual(pushes, []);
  });

  test('leaves the definition for recovery and never seeds a repository with a different state ID', (t) => {
    const { preview, createReviewed, remote, applied, pushes, definition } = setupReview(t);
    const { approval } = preview();
    remote.stateId = 7777;
    assert.throws(() => createReviewed({ applyPlan: approval }), /ID differs between state, outputs and GitHub/);
    assert.equal(existsSync(definition), true);
    assert.equal(applied.length, 1);
    assert.deepEqual(pushes, []);
  });
});

type Mutation = (plan: ResourceChange[]) => ResourceChange[];
const repository = (plan: ResourceChange[]) => plan.find((resource) => resource.address === repositoryAddress)!;
const ruleset = (plan: ResourceChange[]) => plan.find((resource) => resource.address === rulesetAddress)!;
const sibling = (siblingName: string) => `module.repository["${siblingName}"].github_repository.this`;

describe('createRepository YAML', () => {
  test('writes exactly the definition for a description with a quote', (t) => {
    const { create, definition } = setup(t);
    create({ description: "It's a thing" });
    assert.equal(readFileSync(definition, 'utf8'), "description: 'It''s a thing'\nvisibility: public\n");
  });

  test('lowercases and quotes topics', (t) => {
    const { create, definition } = setup(t);
    create({ topics: ['TypeScript', 'Tooling'] });
    assert.match(readFileSync(definition, 'utf8'), /topics:\n {2}- 'typescript'\n {2}- 'tooling'\n/);
  });

  test('writes required checks with an integration id only where given', (t) => {
    const { create, definition } = setup(t);
    create({ requiredChecks: ['build / Result@15368', 'lint'] });
    assert.match(readFileSync(definition, 'utf8'),
      /required_checks:\n {2}- context: 'build \/ Result'\n {4}integration_id: 15368\n {2}- context: 'lint'\n$/);
  });

  test('writes publish: true with --publish', (t) => {
    const { create, mock, definition } = setup(t);
    mock.plans = [publishPlan(false)];
    create({ publish: true });
    assert.equal(readFileSync(definition, 'utf8'), "description: ''\nvisibility: public\npublish: true\n");
  });

  test('writes private visibility under AbsoluteZeroDev', (t) => {
    const { create, mock, root } = setup(t);
    mock.repositoryOwner = mock.outputOwner = 'AbsoluteZeroDev';
    mock.plans = acceptedPlans(name, { withPath: false, owner: 'AbsoluteZeroDev' });
    create({ visibility: 'private', owner: 'AbsoluteZeroDev' });
    assert.match(readFileSync(join(root, 'repositories', 'AbsoluteZeroDev', `${name}.yaml`), 'utf8'), /^visibility: private$/m);
  });

  test('writes no auto_init without a path', (t) => {
    const { create, definition } = setup(t);
    create();
    assert.doesNotMatch(readFileSync(definition, 'utf8'), /auto_init/);
  });

  test('writes LF endings and no BOM', (t) => {
    const { create, definition } = setup(t);
    create({ description: 'x', topics: ['a'] });
    const bytes = readFileSync(definition);
    assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(!bytes.includes(0x0d));
  });
});

describe('createRepository plan and apply', () => {
  test('runs init, plan, show and apply against the root, then removes the plan file', (t) => {
    const { create, mock, root, planFile } = setup(t);
    create();
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output']);
    assert.ok(mock.calls[0].args.includes(`-chdir=${root}`));
    assert.ok(!existsSync(planFile));
  });

  test('shows tofu init, plan and apply as they run and captures show', (t) => {
    const { create, mock } = setup(t);
    create();
    assert.deepEqual(mock.calls.map((call) => call.stdio), ['inherit', 'inherit', undefined, 'inherit', undefined]);
  });

  test('sets no bootstrap variable without a path', (t) => {
    const { create, mock } = setup(t);
    create();
    assert.ok(mock.calls.every((call) => call.bootstrap === undefined));
  });

  test('refuses a plan that destroys or replaces, and applies nothing', (t) => {
    const { create, mock } = setup(t);
    mock.plans = [[...creationPlan(false), change('module.repository["Other"].github_repository.this', ['delete', 'create'])]];
    assert.throws(() => create(), /destroys or replaces: module\.repository\["Other"\]\.github_repository\.this.*--force/);
    assert.ok(!mock.commands().includes('apply'));
  });

  test('refuses a destructive plan even with force, as the guard is always on', (t) => {
    const { create, mock } = setup(t);
    mock.plans = [[...creationPlan(false), change('module.repository["Other"].github_repository.this', ['delete', 'create'])]];
    assert.throws(() => create({ force: true }), /Target-scoped Create plan refuses change at module\.repository\["Other"\]/);
    assert.ok(!mock.commands().includes('apply'));
  });

  test('applies its own creates and passes over no-op changes', (t) => {
    const { create, mock } = setup(t);
    mock.plans = [[...creationPlan(false), change('module.repository["Third"].github_repository.this', ['no-op'])]];
    create();
    assert.ok(mock.commands().includes('apply'));
  });

  for (const subcommand of ['init', 'plan', 'apply']) {
    test(`reports a failing tofu ${subcommand} and leaves no plan file`, (t) => {
      const { create, mock, planFile } = setup(t);
      mock.exitCodes[subcommand] = 1;
      assert.throws(() => create(), new RegExp(`^Error: Target-scoped setup stopped: tofu ${subcommand} failed with exit code 1\\.`));
      assert.ok(!existsSync(planFile));
    });
  }
});

describe('createRepository --plan-only', () => {
  test('applies nothing and removes the definition it wrote', (t) => {
    const { create, mock, definition } = setup(t);
    create({ planOnly: true });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
    assert.ok(!existsSync(definition));
  });

  test('restores a definition it overwrote with force', (t) => {
    const { create, definition } = setup(t);
    writeFileSync(definition, "description: 'original'\n");
    create({ planOnly: true, force: true, description: 'replacement' });
    assert.equal(readFileSync(definition, 'utf8'), "description: 'original'\n");
  });

  test('still refuses a destructive plan, and still cleans up', (t) => {
    const { create, mock, definition } = setup(t);
    mock.plans = [[...creationPlan(false), change('module.repository["Other"].github_repository.this', ['delete'])]];
    assert.throws(() => create({ planOnly: true }), /destroys or replaces/);
    assert.ok(!existsSync(definition));
  });
});

describe('createRepository refusals', () => {
  for (const value of [undefined, 'fifteen-chars!!']) {
    test(`refuses passphrase ${JSON.stringify(value)} before calling tofu`, (t) => {
      const { create, mock, definition } = setup(t, { env: { TF_VAR_state_passphrase: value, GITHUB_TOKEN: token } });
      assert.throws(() => create(), /TF_VAR_state_passphrase/);
      assert.deepEqual(mock.calls, []);
      assert.ok(!existsSync(definition));
    });
  }

  test('refuses an existing definition without force and keeps it', (t) => {
    const { create, mock, definition } = setup(t);
    writeFileSync(definition, "description: 'original'\n");
    assert.throws(() => create(), /already exists/);
    assert.equal(readFileSync(definition, 'utf8'), "description: 'original'\n");
    assert.deepEqual(mock.calls, []);
  });

  test('refuses a name GitHub would not accept', (t) => {
    const { ctx, mock } = setup(t);
    assert.throws(() => createRepository({ name: 'has space' }, ctx), /may contain only/);
    assert.deepEqual(mock.calls, []);
  });

  test('refuses a path with no local main branch', (t) => {
    const { create, mock, root } = setup(t);
    const local = join(root, '..', 'empty');
    createGitRepository(local);
    assert.throws(() => create({ path: local }), /has no local main branch to push/);
    assert.deepEqual(mock.calls, []);
  });

  test('refuses a path that already has an origin', (t) => {
    const { create, mock, local, remote } = setupWithPath(t);
    git(local, 'remote', 'add', 'origin', remote);
    assert.throws(() => create({ path: local }), /already has an origin remote/);
    assert.deepEqual(mock.calls, []);
  });

  test('takes the token from gh for tofu only, when GITHUB_TOKEN is unset', (t) => {
    const { create, mock, ctx } = setup(t, { env: { TF_VAR_state_passphrase: passphrase } });
    create();
    assert.equal(mock.ghCalls, 1);
    assert.ok(mock.calls.every((call) => call.githubToken === 'test-token'));
    assert.equal(ctx.env.GITHUB_TOKEN, undefined);
  });

  test('refuses when GITHUB_TOKEN is unset and gh fails', (t) => {
    const { create, mock } = setup(t, { env: { TF_VAR_state_passphrase: passphrase } });
    mock.exitCodes.gh = 1;
    assert.throws(() => create(), /gh auth token/);
    assert.deepEqual(mock.calls, []);
  });

  test('passes GITHUB_TOKEN through to tofu when it is set', (t) => {
    const { create, mock } = setup(t);
    create();
    assert.equal(mock.ghCalls, 0);
    assert.ok(mock.calls.every((call) => call.githubToken === token));
  });
});

describe('createRepository --path', () => {
  test('creates, pushes main, then activates the ruleset', (t) => {
    const { create, mock, ctx, definition, local, remote } = setupWithPath(t);
    create({ path: local });

    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output', 'plan', 'show', 'apply']);
    const plans = mock.calls.filter((call) => call.command === 'plan');
    assert.equal(plans[0].bootstrap, `["${name}"]`);
    assert.equal(plans[1].bootstrap, undefined);
    assert.equal(ctx.env.TF_VAR_bootstrap_repositories, undefined);

    assert.match(readFileSync(definition, 'utf8'), /^auto_init: false$/m);
    assert.equal(git(local, 'remote', 'get-url', 'origin'), remote);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(local, 'rev-parse', 'HEAD'));
    assert.equal(git(local, 'rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
  });

  test('with plan-only stops after the first plan, adds no remote and removes the definition', (t) => {
    const { create, mock, definition, local } = setupWithPath(t);
    create({ path: local, planOnly: true });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
    assert.equal(mock.calls[1].bootstrap, `["${name}"]`);
    assert.equal(git(local, 'remote'), '');
    assert.ok(!existsSync(definition));
  });

  test('adds no remote when the first apply fails', (t) => {
    const { create, mock, local } = setupWithPath(t);
    mock.exitCodes.apply = 1;
    assert.throws(() => create({ path: local }), /tofu apply failed/);
    assert.equal(git(local, 'remote'), '');
  });

  test('stops after one apply when the push fails', (t) => {
    const { create, mock, local, root } = setupWithPath(t, 'pending');
    mock.cloneUrl = join(root, '..', 'does-not-exist.git');
    assert.throws(() => create({ path: local }), /git push failed/);
    assert.equal(mock.commands().filter((command) => command === 'apply').length, 1);
  });
});

describe('createRepository --target-scoped', () => {
  test('applies exactly each plan it checked, with a path', (t) => {
    const { create, mock, root, local, remote } = setupWithPath(t);
    mock.plans = [creationPlan(true), activationPlan()];
    create({ path: local, targetScoped: true });

    const shows = mock.calls.filter((call) => call.command === 'show');
    const applies = mock.calls.filter((call) => call.command === 'apply');
    assert.equal(applies.length, 2);
    for (const [index, apply] of applies.entries()) {
      assert.equal(apply.planPath, shows[index].planPath);
      assert.equal(apply.planJson, shows[index].planJson);
      assert.equal(apply.args.at(-1), join(root, 'new-repository.tfplan'));
    }
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(local, 'rev-parse', 'HEAD'));
  });

  test('applies once without a path, with the ruleset created active', (t) => {
    const { create, mock } = setup(t);
    mock.plans = [creationPlan(false)];
    create({ targetScoped: true });
    assert.equal(mock.commands().filter((command) => command === 'apply').length, 1);
  });

  test('with --publish applies the release environment and its policies, then prints the nuget.org policy', (t) => {
    const { create, mock, ctx, local } = setupWithPath(t);
    mock.plans = [publishPlan(), activationPlan()];
    create({ path: local, targetScoped: true, publish: true });
    assert.equal(mock.commands().filter((command) => command === 'apply').length, 2);
    const output = (ctx.log as unknown as { text(): string }).text();
    assert.match(output, /trusted publishing policy .* as therunningdev:\n +Repository owner: +The-Running-Dev\n +Repository: +Example\.Repository\n +Workflow file: +dotnet\.yml\n +Environment: +release/);
  });

  test('with --publish names The-Running-Dev as the policy owner, whatever TF_VAR_owner says', (t) => {
    const { create, mock, ctx } = setup(t, { env: { TF_VAR_state_passphrase: passphrase, GITHUB_TOKEN: token, TF_VAR_owner: 'Someone-Else' } });
    mock.plans = [publishPlan(false)];
    create({ publish: true });
    assert.match((ctx.log as unknown as { text(): string }).text(), /Repository owner: +The-Running-Dev/);
    assert.ok(mock.calls.every((call) => !call.args.join(' ').includes('Someone-Else')));
  });

  test('with --publish and --plan-only prints no nuget.org policy', (t) => {
    const { create, mock, ctx, local } = setupWithPath(t);
    mock.plans = [publishPlan()];
    create({ path: local, targetScoped: true, publish: true, planOnly: true });
    assert.doesNotMatch((ctx.log as unknown as { text(): string }).text(), /nuget\.org/);
  });

  test('refuses the release environment without --publish', (t) => {
    const { create, mock, local } = setupWithPath(t);
    mock.plans = [publishPlan()];
    assert.throws(() => create({ path: local, targetScoped: true }), /refuses change at .*github_repository_environment\.release\[0\]/);
    assert.ok(!mock.commands().includes('apply'));
  });

  test('allows unrelated no-op changes', (t) => {
    const { create, mock, local } = setupWithPath(t);
    mock.plans = [[...creationPlan(true), change('module.repository["Other"].github_repository.this', ['no-op'])]];
    create({ path: local, targetScoped: true, planOnly: true });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
  });

  for (const phase of ['Create', 'Activate'] as const) {
    for (const action of ['create', 'update']) {
      test(`refuses an unrelated ${action} that appears in the ${phase} plan after a clean preview`, (t) => {
        const { create, mock, definition, planFile, local, remote } = setupWithPath(t);
        const unrelated = change('module.repository["Other"].github_repository.this', [action]);
        mock.plans = [creationPlan(true)];
        create({ path: local, targetScoped: true, planOnly: true });
        mock.calls.length = 0;

        mock.plans = phase === 'Create'
          ? [[...creationPlan(true), unrelated]]
          : [creationPlan(true), [...activationPlan(), unrelated]];
        let message = '';
        assert.throws(() => create({ path: local, targetScoped: true }), (error: Error) => { message = error.message; return true; });

        assert.match(message, new RegExp(`Target-scoped ${phase} plan refuses change at module\\.repository\\["Other"\\]`));
        const applies = mock.calls.filter((call) => call.command === 'apply');
        assert.equal(applies.length, phase === 'Create' ? 0 : 1);
        const lastShow = mock.calls.filter((call) => call.command === 'show').at(-1)!;
        assert.ok(applies.every((apply) => apply.planJson !== lastShow.planJson));
        if (phase === 'Create') {
          assert.match(message, /No apply ran\./);
          assert.equal(git(local, 'remote'), '');
          assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
        } else {
          assert.match(message, /Creation apply and main push completed; ruleset activation did not complete\./);
          assert.equal(git(local, 'remote', 'get-url', 'origin'), remote);
          assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(local, 'rev-parse', 'HEAD'));
        }
        assert.match(message, /Definition retained at /);
        assert.ok(!message.includes(token) && !message.includes(passphrase));
        assert.ok(existsSync(definition));
        assert.ok(!existsSync(planFile));
      });
    }
  }

  const creationMutations: Record<string, Mutation> = {
    'a target update': (plan) => { repository(plan).change.actions = ['update']; return plan; },
    'an extra target resource': (plan) => [...plan, change(`module.repository["${name}"].github_branch_default.this`, ['create'])],
    'a prefix sibling': (plan) => [...plan, change(sibling(`${name}2`), ['create'], { after: { name: `${name}2` } })],
    'a case sibling': (plan) => [...plan, change(sibling(name.toLowerCase()), ['create'], { after: { name: name.toLowerCase() } })],
    'a wrong repository name': (plan) => { repository(plan).change.after = { name: 'Other' }; return plan; },
    'an active bootstrap ruleset': (plan) => { ruleset(plan).change.after.enforcement = 'active'; return plan; },
    'a missing ruleset': (plan) => plan.filter((resource) => resource.address !== rulesetAddress),
    'an import': (plan) => { Object.assign(repository(plan).change, { importing: { id: name } }); return plan; },
    'a move': (plan) => { Object.assign(repository(plan), { previous_address: sibling('Old') }); return plan; },
  };
  const publishMutations: Record<string, Mutation> = {
    'a missing release environment': (plan) => plan.filter((resource) => !resource.address.endsWith('github_repository_environment.release[0]')),
    'a wrong environment name': (plan) => { plan.find((resource) => resource.address === environmentAddress)!.change.after.environment = 'production'; return plan; },
    'a wrong branch pattern': (plan) => { plan.find((resource) => resource.address === branchPolicyAddress)!.change.after.branch_pattern = '*'; return plan; },
    'a wrong tag pattern': (plan) => { plan.find((resource) => resource.address === tagPolicyAddress)!.change.after.tag_pattern = '*'; return plan; },
    'a policy on another repository': (plan) => { plan.find((resource) => resource.address === tagPolicyAddress)!.change.after.repository = 'Other'; return plan; },
  };
  for (const [label, mutate] of Object.entries(publishMutations)) {
    test(`rejects ${label} in a --publish Create plan and applies nothing`, (t) => {
      const { create, mock, local } = setupWithPath(t);
      mock.plans = [mutate(publishPlan())];
      assert.throws(() => create({ path: local, targetScoped: true, publish: true }), /Target-scoped (Create plan|setup stopped)/);
      assert.ok(!mock.commands().includes('apply'));
    });
  }

  for (const [label, mutate] of Object.entries(creationMutations)) {
    test(`rejects ${label} in the Create plan and applies nothing`, (t) => {
      const { create, mock, local } = setupWithPath(t);
      mock.plans = [mutate(creationPlan(true))];
      assert.throws(() => create({ path: local, targetScoped: true }), /Target-scoped (Create plan|setup stopped)/);
      assert.ok(!mock.commands().includes('apply'));
      assert.equal(git(local, 'remote'), '');
    });
  }

  const activationMutations: Record<string, Mutation> = {
    'a repository update': (plan) => [...plan, change(repositoryAddress, ['update'], { before: { name }, after: { name } })],
    'a ruleset create': (plan) => { ruleset(plan).change.actions = ['create']; return plan; },
    'a rename': (plan) => { ruleset(plan).change.after.name = 'Other'; return plan; },
    'a rules change': (plan) => { ruleset(plan).change.after.rules = [{ deletion: false, non_fast_forward: true }]; return plan; },
    'an unknown attribute': (plan) => { ruleset(plan).change.after_unknown = { id: false, rules: [{ deletion: true }] }; return plan; },
    'a new attribute': (plan) => { ruleset(plan).change.after.bypass_actors = []; return plan; },
    'an already active ruleset': (plan) => { ruleset(plan).change.before!.enforcement = 'active'; return plan; },
    'a missing transition': (plan) => { ruleset(plan).change.actions = ['no-op']; return plan; },
  };
  for (const [label, mutate] of Object.entries(activationMutations)) {
    test(`rejects ${label} in the Activate plan after one apply`, (t) => {
      const { create, mock, local } = setupWithPath(t);
      mock.plans = [creationPlan(true), mutate(activationPlan())];
      assert.throws(() => create({ path: local, targetScoped: true }), /ruleset activation did not complete/);
      assert.equal(mock.commands().filter((command) => command === 'apply').length, 1);
    });
  }

  for (const actions of [['delete'], ['delete', 'create']]) {
    for (const force of [false, true]) {
      test(`refuses ${actions.join('+')} ${force ? 'even with' : 'without'} force`, (t) => {
        const { create, mock, local } = setupWithPath(t);
        mock.plans = [[...creationPlan(true), change(sibling('Other'), actions)]];
        assert.throws(() => create({ path: local, targetScoped: true, force }), /Target-scoped setup stopped/);
        assert.ok(!mock.commands().includes('apply'));
      });
    }
  }

  test('reports a creation apply that failed part way, and keeps the definition', (t) => {
    const { create, mock, definition, local } = setupWithPath(t);
    mock.plans = [creationPlan(true)];
    mock.exitCodes.apply = 1;
    assert.throws(() => create({ path: local, targetScoped: true }),
      /Creation apply did not complete and may have partially changed remote resources\./);
    assert.ok(existsSync(definition));
    assert.equal(git(local, 'remote'), '');
  });
});

describe('createRepository on the state host (S2.6, S2.7, S2.10)', () => {
  const writeJson = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value)}\n`);
  };
  const record = (recordName: string) => ({
    owner: 'AbsoluteZeroDev', name: recordName, id: 1, main_ruleset_id: null, previous_ruleset_ids: [],
    checks: [], pins: {}, reductions: [], initialise_main: false,
  });
  const progress = (phase: string) => ({ phase, at: '2026-12-12T00:00:00Z', state_serial: 1 });

  test('pushes to its own http_clone_url from an output keyed by name, with each owner (S2.6)', (t) => {
    const { create, ctx, local, remote } = setupWithPath(t);
    const run = ctx.run;
    ctx.run = (command, args, options) => command === 'tofu' && args.includes('output')
      ? {
        code: 0, stderr: '', found: true,
        stdout: JSON.stringify({
          'SubZeroDev.Infra': { owner: 'AbsoluteZeroDev', http_clone_url: 'https://github.com/AbsoluteZeroDev/SubZeroDev.Infra.git' },
          [name]: { owner: 'The-Running-Dev', http_clone_url: remote },
        }),
      }
      : run(command, args, options);
    create({ path: local });
    assert.equal(git(local, 'remote', 'get-url', 'origin'), remote);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(local, 'rev-parse', 'HEAD'));
  });

  test('with --plan-only plans with repositories/The-Running-Dev/<name>.yaml through the guard (S2.7)', (t) => {
    const { create, ctx, mock, root, definition } = setup(t);
    const run = ctx.run;
    let planned: string | undefined;
    ctx.run = (command, args, options) => {
      if (command === 'tofu' && args.includes('plan')) planned = readFileSync(definition, 'utf8');
      return run(command, args, options);
    };
    create({ planOnly: true, description: 'x' });
    assert.equal(definition, join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`));
    assert.equal(planned, "description: 'x'\nvisibility: public\n");
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
    assert.ok(!existsSync(definition));
    assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
  });

  test('with --plan-only still refuses a plan the guard does not accept (S2.7)', (t) => {
    const { create, mock } = setup(t);
    mock.plans = [[...creationPlan(false), change('module.organization_repository["SubZeroDev.Infra"].github_repository.this', ['update'])]];
    assert.throws(() => create({ planOnly: true }), /Target-scoped Create plan refuses change at module\.organization_repository/);
  });

  test('exits RunLocked while another run holds .adoption/run.lock, and calls no tofu (S2.7)', (t) => {
    const { create, mock, root, definition } = setup(t);
    const lock = { pid: process.pid, host: hostname(), command: 'adopt:apply', started_at: '2026-12-12T00:00:00Z', token: 'other' };
    writeJson(join(root, '.adoption', 'run.lock'), lock);
    assert.throws(() => create({ planOnly: true }), /^AdoptionError: RunLocked: adopt:apply \(pid \d+\) holds \.adoption\/run\.lock/);
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(definition));
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.adoption', 'run.lock'), 'utf8')), lock);
  });

  test('releases the lock after a failed run', (t) => {
    const { create, mock, root } = setup(t);
    mock.exitCodes.plan = 1;
    assert.throws(() => create(), /tofu plan failed/);
    assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
  });

  test('refuses a linked worktree before any plan', (t) => {
    const { create, mock, root } = setup(t);
    rmSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git'), 'gitdir: ../primary/.git/worktrees/root\n');
    assert.throws(() => create(), /^AdoptionError: NotPrimaryCheckout: /);
    assert.deepEqual(mock.calls, []);
  });

  test('refuses with AdoptionPending while a record is not complete, before any plan (S2.10)', (t) => {
    const { create, mock, root, definition } = setup(t);
    writeJson(join(root, 'config', 'adoptions.json'), { preexisting: [], adoptions: [record('SubZeroDev.Infra'), record('SubZeroDev.Done')] });
    writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', 'SubZeroDev.Infra.json'), progress('verified'));
    writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', 'SubZeroDev.Done.json'), progress('complete'));
    assert.throws(() => create(), { message: 'AdoptionPending: adoptions not complete: AbsoluteZeroDev/SubZeroDev.Infra; finish each with adopt:apply --owner <owner> --name <name>, authorized on its own.' });
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(definition));
    assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
  });

  test('refuses with AdoptionPending while a progress file is applying, before any plan (S2.10)', (t) => {
    const { create, mock, root } = setup(t);
    writeJson(join(root, '.adoption', 'progress', 'The-Running-Dev', 'SubZeroDev.Stopped.json'), progress('applying'));
    assert.throws(() => create({ planOnly: true }), /^AdoptionError: AdoptionPending: adoptions not complete: The-Running-Dev\/SubZeroDev\.Stopped;/);
    assert.deepEqual(mock.calls, []);
  });

  test('with only complete records plans through the guard (S2.10)', (t) => {
    const { create, mock, root } = setup(t);
    writeJson(join(root, 'config', 'adoptions.json'), { preexisting: [], adoptions: [record('SubZeroDev.Infra')] });
    writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', 'SubZeroDev.Infra.json'), progress('complete'));
    create({ planOnly: true });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
  });

  test('refuses a name already defined under AbsoluteZeroDev, before any plan (S8.5)', (t) => {
    const { create, mock, root, definition } = setup(t);
    writeJson(join(root, 'repositories', 'AbsoluteZeroDev', `${name}.yaml`), {});
    assert.throws(() => create(), /^AdoptionError: Managed: Example\.Repository is defined under AbsoluteZeroDev in repositories\/AbsoluteZeroDev\/Example\.Repository\.yaml; a name has one owner\./);
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(definition));
  });
});

describe('createRepository records what it created (S7)', () => {
  const writeJson = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value)}\n`);
  };
  const otherRecord = (recordName: string, owner = 'The-Running-Dev') => ({
    owner, name: recordName, id: 7, main_ruleset_id: 8, previous_ruleset_ids: [], checks: [], pins: {}, reductions: [], initialise_main: false,
  });
  const created = (checks: unknown[] = []) => ({
    owner: 'The-Running-Dev', name, id: 4242, main_ruleset_id: 3131, previous_ruleset_ids: [], checks, pins: {}, reductions: [], initialise_main: false,
  });
  const progressFile = (root: string) => join(root, '.adoption', 'progress', 'The-Running-Dev', `${name}.json`);
  const adoptionsFile = (root: string) => join(root, 'config', 'adoptions.json');
  const readText = (path: string) => readFileSync(path, 'utf8');

  // Two complete records on either side of the new name, and the state after the apply.
  function listed(t: TestContext, path = false) {
    const withPath = path ? setupWithPath(t) : undefined;
    const context = withPath ?? setup(t);
    const { root } = context;
    const preexisting = ['SubZeroDev.Bravo', 'SubZeroDev.Alpha'];
    writeJson(adoptionsFile(root), { preexisting, adoptions: [otherRecord('Aaa.First'), otherRecord('Zzz.Last', 'AbsoluteZeroDev')] });
    writeJson(join(root, '.adoption', 'progress', 'The-Running-Dev', 'Aaa.First.json'), { phase: 'complete', at: '2026-12-12T00:00:00Z', state_serial: 1 });
    writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', 'Zzz.Last.json'), { phase: 'complete', at: '2026-12-12T00:00:00Z', state_serial: 1 });
    writeJson(join(root, 'terraform.tfstate'), { version: 4, serial: 12 });
    const local = withPath?.local;
    return { ...context, local, preexisting };
  }

  test('writes progress complete with the state serial, then the record from GitHub and the state (S7.1)', (t) => {
    const { create, mock, root, preexisting } = listed(t);
    create({ requiredChecks: ['build', 'lint@15368'] });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output']);
    const progress = JSON.parse(readText(progressFile(root)));
    assert.equal(progress.phase, 'complete');
    assert.equal(progress.state_serial, 12);
    assert.equal(readText(adoptionsFile(root)), jsonText({
      preexisting, adoptions: [otherRecord('Aaa.First'), created([{ context: 'build' }, { context: 'lint', integration_id: 15368 }]), otherRecord('Zzz.Last', 'AbsoluteZeroDev')],
    }));
    assert.deepEqual(mock.apiCalls, [{ path: `repos/The-Running-Dev/${name}`, token }]);
  });

  test('reads GitHub with the token from gh auth token, and leaves the caller environment alone (S7.1)', (t) => {
    const { create, mock, ctx, root } = setup(t, { env: { TF_VAR_state_passphrase: passphrase } });
    create({ requiredChecks: ['build'] });
    assert.deepEqual(mock.apiCalls, [{ path: `repos/The-Running-Dev/${name}`, token: mock.ghToken }]);
    assert.equal(ctx.env.GITHUB_TOKEN, undefined);
    assert.deepEqual(JSON.parse(readText(adoptionsFile(root))).adoptions, [created([{ context: 'build' }])]);
  });

  test('writes the progress file before the record (S7.1)', (t) => {
    const { create, root } = listed(t);
    const before = readText(adoptionsFile(root));
    // The record's atomic write cannot create its temporary file.
    mkdirSync(`${adoptionsFile(root)}.adopt-tmp`);
    assert.throws(() => create(), new RegExp(
      `Creation apply completed; the adoption record was not written\\. Run npm run adopt:record -- --owner The-Running-Dev --name ${name.replaceAll('.', '\\.')}\\.`));
    assert.equal(JSON.parse(readText(progressFile(root))).phase, 'complete');
    assert.equal(readText(adoptionsFile(root)), before);
  });

  test('a record with no Main ruleset id in the state records none', (t) => {
    const { create, mock, root } = setup(t);
    mock.rulesetId = null;
    create();
    assert.equal(JSON.parse(readText(adoptionsFile(root))).adoptions[0].main_ruleset_id, null);
  });

  test('with --path writes both before git push (S7.2)', (t) => {
    const { create, ctx, root, local } = listed(t, true);
    const run = ctx.run;
    const atPush: boolean[] = [];
    ctx.run = (command, args, options) => {
      if (command === 'git' && args.includes('push')) atPush.push(existsSync(progressFile(root)), readText(adoptionsFile(root)).includes(`"${name}"`));
      return run(command, args, options);
    };
    create({ path: local });
    assert.deepEqual(atPush, [true, true]);
  });

  test('keeps the progress file and the record when the push fails (S7.2)', (t) => {
    const { create, mock, root, local } = listed(t, true);
    mock.cloneUrl = join(root, '..', 'does-not-exist.git');
    assert.throws(() => create({ path: local }), /git push failed.*Creation apply completed; main push did not complete\./);
    assert.equal(JSON.parse(readText(progressFile(root))).phase, 'complete');
    assert.equal(JSON.parse(readText(adoptionsFile(root))).adoptions[1].name, name);
  });

  test('plan-only writes neither file (S7.3)', (t) => {
    for (const path of [false, true]) {
      const { create, mock, root, local } = listed(t, path);
      const before = readText(adoptionsFile(root));
      create({ planOnly: true, path: local });
      assert.ok(!existsSync(progressFile(root)));
      assert.equal(readText(adoptionsFile(root)), before);
      assert.deepEqual(mock.apiCalls, []);
    }
  });

  test('a failed creation apply writes neither file (S7.4)', (t) => {
    for (const path of [false, true]) {
      const { create, mock, root, local } = listed(t, path);
      const before = readText(adoptionsFile(root));
      mock.exitCodes.apply = 1;
      assert.throws(() => create({ path: local }), /tofu apply failed/);
      assert.ok(!existsSync(progressFile(root)));
      assert.equal(readText(adoptionsFile(root)), before);
      assert.deepEqual(mock.apiCalls, []);
    }
  });

  test('IdentityMismatch when GitHub or the output names another owner, and neither file is written (S7.5)', (t) => {
    const cases: Record<string, (mock: ReturnType<typeof tofuMock>['mock']) => void> = {
      'GitHub full_name': (mock) => { mock.fullName = `Someone-Else/${name}`; },
      'output owner': (mock) => { mock.outputOwner = 'AbsoluteZeroDev'; },
    };
    for (const [label, mutate] of Object.entries(cases)) {
      for (const path of [false, true]) {
        const { create, mock, root, local } = listed(t, path);
        const before = readText(adoptionsFile(root));
        mutate(mock);
        assert.throws(() => create({ path: local }),
          /^AdoptionError: IdentityMismatch: Target-scoped setup stopped: .*Creation apply completed; the adoption record was not written\./, label);
        assert.ok(!existsSync(progressFile(root)), label);
        assert.equal(readText(adoptionsFile(root)), before, label);
        if (local) assert.equal(git(local, 'remote'), '', label);
      }
    }
  });

  test('refuses a pre-existing, recorded or excluded name before any tofu call, even with --force (S7.6)', (t) => {
    const cases: Record<string, [string, (root: string) => void]> = {
      preexisting: ['Managed', (root) => writeJson(adoptionsFile(root), { preexisting: [name], adoptions: [] })],
      recorded: ['Managed', (root) => writeJson(adoptionsFile(root), { preexisting: [], adoptions: [otherRecord(name, 'AbsoluteZeroDev')] })],
      excluded: ['Excluded', (root) => writeJson(join(root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner: 'The-Running-Dev', name, id: 9, baseline: {} }] })],
    };
    for (const [label, [code, arrange]] of Object.entries(cases)) {
      for (const force of [false, true]) {
        const { create, mock, root, definition } = setup(t);
        arrange(root);
        // A recorded name has its progress complete, so AdoptionPending does not answer first.
        writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', `${name}.json`), { phase: 'complete', at: '2026-12-12T00:00:00Z', state_serial: 1 });
        const before = readText(adoptionsFile(root));
        assert.throws(() => create({ force }), new RegExp(`^AdoptionError: ${code}: ${name.replace('.', '\\.')} `), label);
        assert.deepEqual(mock.calls, [], label);
        assert.equal(mock.ghCalls, 0, label);
        assert.ok(!existsSync(definition), label);
        assert.ok(!existsSync(progressFile(root)), label);
        assert.equal(readText(adoptionsFile(root)), before, label);
        assert.ok(!existsSync(join(root, '.adoption', 'run.lock')), label);
      }
    }
  });

  test('refuses a known name in another case, as GitHub does (S7.6)', (t) => {
    const other = name.toLowerCase();
    const cases: Record<string, [string, (root: string) => void]> = {
      preexisting: ['Managed', (root) => writeJson(adoptionsFile(root), { preexisting: [other], adoptions: [] })],
      recorded: ['Managed', (root) => writeJson(adoptionsFile(root), { preexisting: [], adoptions: [otherRecord(other, 'AbsoluteZeroDev')] })],
      excluded: ['Excluded', (root) => writeJson(join(root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner: 'The-Running-Dev', name: other, id: 9, baseline: {} }] })],
    };
    for (const [label, [code, arrange]] of Object.entries(cases)) {
      const { create, mock, root, definition } = setup(t);
      arrange(root);
      writeJson(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', `${other}.json`), { phase: 'complete', at: '2026-12-12T00:00:00Z', state_serial: 1 });
      assert.throws(() => create({ force: true }), new RegExp(`^AdoptionError: ${code}: ${other.replace('.', '\\.')} `), label);
      assert.deepEqual(mock.calls, [], label);
      assert.ok(!existsSync(definition), label);
    }
  });

  test('TokenMismatch before anything is written when GH_TOKEN differs from the token in use', (t) => {
    const { create, mock, root, definition } = setup(t, { env: { TF_VAR_state_passphrase: passphrase, GITHUB_TOKEN: token, GH_TOKEN: 'another-token' } });
    assert.throws(() => create(), /^AdoptionError: TokenMismatch: /);
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(definition));
    assert.ok(!existsSync(progressFile(root)));
  });

  test('a required check with an empty integration id is recorded without one, as the YAML has it', (t) => {
    const { create, root, definition } = setup(t);
    create({ requiredChecks: ['build@'] });
    assert.match(readText(definition), /required_checks:\n {2}- context: 'build'\n$/);
    assert.deepEqual(JSON.parse(readText(adoptionsFile(root))).adoptions[0].checks, [{ context: 'build' }]);
  });

  test('a same-owner YAML with no record still needs --force, then is recorded (S7.6)', (t) => {
    const { create, root, definition } = setup(t);
    writeFileSync(definition, 'description: old\n');
    assert.throws(() => create(), /already exists\. Edit it and run tofu apply, or re-run with --force/);
    create({ force: true });
    assert.deepEqual(JSON.parse(readText(adoptionsFile(root))).adoptions, [created()]);
  });
});

describe('new-repository.ts command line', () => {
  const script = join(repositoryRoot, 'scripts', 'new-repository.ts');

  test('prints its capabilities', () => {
    const result = spawnSync(process.execPath, [script, '--capabilities'], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{"targetScoped":true,"owners":["The-Running-Dev","AbsoluteZeroDev"],"npmPublish":true,"adoptFolder":true,"adoptBranch":true,"adoptApplyTarget":true}\n');
  });

  test('refuses an --owner that is neither owner, naming both, and writes nothing (S8.4)', (t) => {
    const root = testRoot(t);
    const result = spawnSync(process.execPath, [script, '--name', 'Example.Thing', '--owner', 'Someone-Else'], { encoding: 'utf8', cwd: root });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "InvalidOption: --owner must be one of The-Running-Dev, AbsoluteZeroDev; got 'Someone-Else'.\n");
    assert.ok(!existsSync(join(root, 'repositories', 'Someone-Else')));
    assert.ok(!existsSync(join(repositoryRoot, 'repositories', 'Someone-Else')));
  });

  test('refuses --visibility private without --owner, before anything else (S8.3)', () => {
    const result = spawnSync(process.execPath, [script, '--name', 'Example.Thing', '--visibility', 'private'], { encoding: 'utf8', env: { ...process.env, TF_VAR_state_passphrase: '' } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^PlanForbidden: a private repository under The-Running-Dev /);
  });

  test('reports a refusal as one line and exit code 1', () => {
    const result = spawnSync(process.execPath, [script, '--name', 'has space'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "--name 'has space' may contain only letters, digits, '.', '_' and '-'.\n");
  });

  test('refuses an unknown option', () => {
    const result = spawnSync(process.execPath, [script, '--Name', 'x'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option '--Name'/);
  });
});

describe('createRepository under either owner (S8)', () => {
  const azd = 'AbsoluteZeroDev';
  const orgModule = `module.organization_repository["${name}"]`;
  const readText = (path: string) => readFileSync(path, 'utf8');
  const azdDefinition = (root: string) => join(root, 'repositories', azd, `${name}.yaml`);

  function setupAzd(t: TestContext, withPath = false, publish = false) {
    const context = withPath ? setupWithPath(t) : { ...setup(t), local: undefined, remote: undefined };
    context.mock.repositoryOwner = context.mock.outputOwner = azd;
    context.mock.plans = acceptedPlans(name, { withPath, publish, owner: azd });
    return context;
  }

  test('writes the YAML, record and progress under AbsoluteZeroDev, and reads it there (S8.1)', (t) => {
    const { create, mock, root, definition } = setupAzd(t);
    create({ owner: azd, requiredChecks: ['build'] });
    assert.equal(readText(azdDefinition(root)), "description: ''\nvisibility: public\nrequired_checks:\n  - context: 'build'\n");
    assert.ok(!existsSync(definition));
    const record = JSON.parse(readText(join(root, 'config', 'adoptions.json'))).adoptions[0];
    assert.deepEqual([record.owner, record.name, record.id, record.main_ruleset_id], [azd, name, 4242, 3131]);
    assert.equal(JSON.parse(readText(join(root, '.adoption', 'progress', azd, `${name}.json`))).phase, 'complete');
    assert.ok(!existsSync(join(root, '.adoption', 'progress', 'The-Running-Dev', `${name}.json`)));
    assert.deepEqual(mock.apiCalls.map((call) => call.path), [`repos/${azd}/${name}`]);
  });

  test('the guard accepts only the organization_repository module (S8.1)', (t) => {
    const { create, mock, root } = setupAzd(t);
    mock.plans = [creationPlan(false)];
    assert.throws(() => create({ owner: azd }), new RegExp(`refuses change at module\\.repository\\["${name.replace('.', '\\.')}"\\]`));
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
    assert.ok(!existsSync(join(root, '.adoption', 'progress', azd)));
    // Under its own module, a stray address under the other one is refused too.
    const { create: again, mock: other } = setupAzd(t);
    other.plans = [[...acceptedPlans(name, { withPath: false, owner: azd })[0] as ResourceChange[], change(repositoryAddress, ['create'], { after: { name } })]];
    assert.throws(() => again({ owner: azd }), /Target-scoped Create plan refuses change at module\.repository\[/);
  });

  test('IdentityMismatch when the output or GitHub answers under The-Running-Dev', (t) => {
    for (const mutate of [(mock: ReturnType<typeof tofuMock>['mock']) => { mock.outputOwner = 'The-Running-Dev'; },
      (mock: ReturnType<typeof tofuMock>['mock']) => { mock.fullName = `The-Running-Dev/${name}`; }]) {
      const { create, mock, root } = setupAzd(t);
      const records = join(root, 'config', 'adoptions.json');
      const before = existsSync(records) ? readText(records) : undefined;
      mutate(mock);
      assert.throws(() => create({ owner: azd }), /^AdoptionError: IdentityMismatch: /);
      assert.ok(!existsSync(join(root, '.adoption', 'progress', azd)));
      assert.equal(existsSync(records) ? readText(records) : undefined, before);
    }
  });

  test('refuses private under The-Running-Dev before the run lock, writing nothing (S8.3)', (t) => {
    for (const owner of [undefined, 'The-Running-Dev'] as const) {
      const { create, mock, root, definition } = setup(t);
      assert.throws(() => create({ visibility: 'private', owner }), /^AdoptionError: PlanForbidden: .*--owner AbsoluteZeroDev/);
      assert.deepEqual(mock.calls, []);
      assert.equal(mock.ghCalls, 0);
      assert.ok(!existsSync(definition));
      assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
      assert.ok(!existsSync(join(root, 'config', 'adoptions.json')) || !readText(join(root, 'config', 'adoptions.json')).includes(name));
    }
  });

  test('a YAML under the other owner fails Managed even with --force (S8.5)', (t) => {
    const { create, mock, definition } = setupAzd(t);
    mkdirSync(dirname(definition), { recursive: true });
    writeFileSync(definition, 'description: old\n');
    assert.throws(() => create({ owner: azd, force: true }), /^AdoptionError: Managed: Example\.Repository is defined under The-Running-Dev /);
    assert.deepEqual(mock.calls, []);
    assert.equal(readText(definition), 'description: old\n');
  });

  test('with --publish the release resources pass under the organization module, and the nuget policy names AbsoluteZeroDev (S8.7)', (t) => {
    const { create, mock, ctx, root } = setupAzd(t, false, true);
    create({ owner: azd, publish: true });
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output']);
    assert.match(readText(azdDefinition(root)), /^publish: true$/m);
    assert.match(ctx.log.text(), /Repository owner: +AbsoluteZeroDev\n +Repository: +Example\.Repository/);
    // The release resources under the other module are refused.
    const { create: again, mock: other } = setupAzd(t, false, true);
    other.plans = [publishPlan(false)];
    assert.throws(() => again({ owner: azd, publish: true }), /Target-scoped Create plan refuses change at module\.repository\[/);
  });

  test('with --path pushes to the output clone URL, then activates only the organization module ruleset (S8.7)', (t) => {
    const { create, mock, local, remote } = setupAzd(t, true);
    create({ owner: azd, path: local });
    assert.equal(git(local!, 'remote', 'get-url', 'origin'), remote);
    assert.equal(git(remote!, 'rev-parse', 'main'), git(local!, 'rev-parse', 'main'));
    const applied = mock.calls.filter((call) => call.command === 'apply').map((call) => JSON.parse(call.planJson!) as { resource_changes: ResourceChange[] });
    assert.equal(applied.length, 2);
    assert.deepEqual(applied[1]!.resource_changes.map((resource) => resource.address), [`${orgModule}.github_repository_ruleset.main`]);
    assert.deepEqual(mock.calls.filter((call) => call.command === 'plan').map((call) => call.bootstrap), [JSON.stringify([name]), undefined]);
    // The Activate plan for the other module is refused.
    const { create: again, mock: other, local: otherLocal } = setupAzd(t, true);
    other.plans = [acceptedPlans(name, { withPath: true, owner: azd })[0]!, activationPlan()];
    assert.throws(() => again({ owner: azd, path: otherLocal }), /Target-scoped Activate plan refuses change at module\.repository\[/);
  });
});
