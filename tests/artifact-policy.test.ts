import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runPolicy } from '../scripts/artifact-policy.ts';
import { canonicalJson, parseBindings, parseDefaults, policyDigest, policyPayload, policyVariable, resolveLocalRetention } from '../scripts/lib/artifact-policy.ts';
import { assertArtifactVariablePlan, policyVariableAddress } from '../scripts/lib/plan-guard.ts';
import type { Plan } from '../scripts/lib/plan-guard.ts';
import { listOwnerRepositories } from '../scripts/lib/github.ts';
import { legacyTemplates, moduleAddress } from '../scripts/lib/owners.ts';
import type { Owner } from '../scripts/lib/owners.ts';
import { FakeGitHub, engineRepository } from './adoption-fakes.ts';
import { repositoryRoot, stateHostRoot, tempDir, testContext, testEnv } from './helpers.ts';

const defaultsText = readFileSync(join(repositoryRoot, 'config', 'artifact-policy.defaults.json'), 'utf8');
const defaults = parseDefaults(defaultsText);
const stringify = JSON.stringify;
const adjustment = { IntermediateHandoff: { MaximumDays: 5 } };
const binding = { RepositoryId: 1001, ClassOverrides: adjustment };
const name = 'Example.Engine';
const fullName = `The-Running-Dev/${name}`;
const payload = policyPayload(defaults, fullName, binding);
const local = (Classes: unknown) => stringify({ SchemaVersion: 1, Classes });
const json = (body: unknown, status = 200, headers = '') => ({
  found: true, code: status >= 400 ? 1 : 0, stdout: `HTTP/2 ${status} status\r\n${headers}\r\n${status === 204 ? '' : stringify(body)}`, stderr: '',
});
const ok = (stdout = '') => ({ found: true, code: 0, stdout, stderr: '' });
const error = (stderr: string) => ({ found: true, code: 1, stdout: '', stderr });

test('defaults, central exceptions and sparse local override resolve independently', () => {
  const ordinary = resolveLocalRetention(payload);
  assert.deepEqual(ordinary, {
    OptionalBuild: 1, IntermediateHandoff: 1, Diagnostics: 3, TestResults: 7, AcceptanceEvidence: 30,
    ReleaseAcceptanceEvidence: 90, SignedReleaseStaging: 90, DeploymentEvidence: 30, DockerBuildRecord: 1,
  });
  assert.deepEqual(resolveLocalRetention(payload, local({ IntermediateHandoff: { RetentionDays: 5 } })),
    { ...ordinary, IntermediateHandoff: 5 });
  assert.equal(policyDigest(payload), policyDigest(canonicalJson(JSON.parse(payload))));
  assert.throws(() => resolveLocalRetention(payload, local({ IntermediateHandoff: { RetentionDays: 6 } })), /centrally approved/);
  assert.throws(() => resolveLocalRetention(payload, local({ SignedReleaseStaging: { RetentionDays: 7 } })), /centrally approved/);
  assert.throws(() => resolveLocalRetention(payload, local({ OptionalBuild: { Mode: 'Required' } })), /unknown/);
});

test('policy refuses invalid shapes, duplicate keys, unsupported versions and unknown classes', () => {
  for (const bad of [null, [], {}, '', true, 0, -1, 1.5, 91, '3', 1e100]) {
    assert.throws(() => resolveLocalRetention(payload, local({ Diagnostics: { RetentionDays: bad } })), /InvalidArtifactPolicy/);
  }
  for (const bad of [
    '', 'null', '[]', '{}', '{"SchemaVersion":2,"Classes":{}}',
    '{"SchemaVersion":"1","Classes":{}}', '{"SchemaVersion":1,"Classes":null}',
    '{"SchemaVersion":1,"Classes":{"diagnostics":{}}}',
    '{"SchemaVersion":1,"Classes":{"Diagnostics":null}}',
    '{"SchemaVersion":1,"Classes":{"Diagnostics":{"RetentionDays":2,"RetentionDays":1}}}',
    '{"SchemaVersion":1,"Classes":{"Diagnostics":{"RetentionDays":2,"Retentio\\u006eDays":1}}}',
  ]) assert.throws(() => resolveLocalRetention(payload, bad));
  assert.throws(() => parseDefaults(defaultsText.replace('"Failure"', '"Required"')), /must be Failure/);
  assert.throws(() => parseDefaults(defaultsText.replace('"MinimumDays": 1', '"MinimumDays": 2')), /must satisfy/);
  assert.throws(() => resolveLocalRetention(payload.replace('"Id":1001', '"Id":0')), /must carry/);
  assert.throws(() => policyPayload(defaults, 'a'.repeat(50_000), binding), /size limit/);
});

test('bindings require canonical owners, identities and spill-free schema', () => {
  const bindings = (Repositories: unknown) => stringify({ SchemaVersion: 1, Repositories });
  assert.deepEqual(parseBindings(bindings({ [fullName]: binding }), defaults).get(fullName), binding);
  for (const [invalidName, invalidBinding] of [
    ['Elsewhere/Engine', binding], ['The-Running-Dev/..', binding], [fullName + '/extra', binding],
    [fullName, { ...binding, RepositoryId: '1001' }], [fullName, { RepositoryId: 1001 }],
    [fullName, { ...binding, ClassOverrides: { Diagnostics: { MaximumDays: null } } }],
    [fullName, { ...binding, ClassOverrides: { Diagnostics: { MaximumDays: 2 } } }],
  ] as const) assert.throws(() => parseBindings(bindings({ [invalidName]: invalidBinding }), defaults), /InvalidArtifactPolicy/);
  assert.throws(() => parseBindings(bindings({ [fullName]: binding, 'AbsoluteZeroDev/Example.Engine': binding }), defaults), /unique/);
});

test('only the exact personal-owner legacy template name extends adoption discovery', () => {
  const ctx = testContext(repositoryRoot, {
    env: testEnv({ GITHUB_TOKEN: 'test-token' }),
    run: (_command, args) => {
      const owner = args.at(-1)?.startsWith('orgs/') ? 'AbsoluteZeroDev' : 'The-Running-Dev';
      return json([
        { name: legacyTemplates.name, full_name: `${owner}/${legacyTemplates.name}`, id: legacyTemplates.id },
        { name: 'GitHub-Other', full_name: `${owner}/GitHub-Other`, id: 2 },
        { name: 'SubZeroDev.Example', full_name: `${owner}/SubZeroDev.Example`, id: 3 },
      ]);
    },
  });
  assert.deepEqual(listOwnerRepositories(ctx, 'The-Running-Dev').map((repo) => repo.name), [legacyTemplates.name, 'SubZeroDev.Example']);
  assert.deepEqual(listOwnerRepositories(ctx, 'AbsoluteZeroDev').map((repo) => repo.name), ['SubZeroDev.Example']);
});

function changeFor(owner: Owner, operation: 'create' | 'update' | 'import', value: string, previous: string | null): NonNullable<Plan['resource_changes']>[number] {
  const variable = { repository: name, variable_name: policyVariable, repository_id: 1001, value };
  return {
    address: policyVariableAddress(owner, name), mode: 'managed',
    change: {
      actions: [operation === 'import' ? 'no-op' : operation],
      before: operation === 'create' ? null : { ...variable, value: previous },
      after: variable,
      ...(operation === 'import' ? { importing: { id: `${name}:${policyVariable}` } } : {}),
    },
  };
}

test('variable plan admits only create, known value update or identical import at the approved address', () => {
  for (const owner of ['The-Running-Dev', 'AbsoluteZeroDev'] as const) {
    for (const [operation, previous] of [['create', null], ['update', 'old'], ['import', payload]] as const) {
      const expected = changeFor(owner, operation, payload, previous);
      assert.doesNotThrow(() => assertArtifactVariablePlan({ resource_changes: [expected] }, owner, name, payload, previous, operation, 1001));
      const reject = (change: typeof expected) => assert.throws(() =>
        assertArtifactVariablePlan({ resource_changes: [change] }, owner, name, payload, previous, operation, 1001), /PlanRefused/);
      reject({ ...expected, address: policyVariableAddress(owner, 'Other') });
      reject({ ...expected, previous_address: 'moved' });
      reject({ ...expected, change: { ...expected.change, actions: ['delete', 'create'] } });
      reject({ ...expected, change: { ...expected.change, after: { ...expected.change.after, value: 'else' } } });
      reject({ ...expected, change: { ...expected.change, after_unknown: { value: true } } });
      if (operation === 'update') reject({ ...expected, change: { ...expected.change, after: { ...expected.change.after, repository_id: 999 } } });
      assert.throws(() => assertArtifactVariablePlan({
        resource_changes: [expected, { ...expected, address: 'another' }],
      }, owner, name, payload, previous, operation, 1001), /exactly one/);
    }
  }
  assert.throws(() => assertArtifactVariablePlan({
    resource_changes: [changeFor('The-Running-Dev', 'create', payload, null)],
    output_changes: { repositories: { actions: ['update'] } },
  }, 'The-Running-Dev', name, payload, null, 'create', 1001), /no outputs/);
  const target = changeFor('The-Running-Dev', 'create', payload, null);
  assert.throws(() => assertArtifactVariablePlan({
    resource_changes: [target],
    resource_drift: [{ ...target, address: 'github_repository.other' }],
  }, 'The-Running-Dev', name, payload, null, 'create', 1001), /resource drift/);
});

function world(t: TestContext, owner: Owner = 'The-Running-Dev') {
  const root = stateHostRoot(join(tempDir(t), 'root'));
  mkdirSync(join(root, 'modules', 'repository'), { recursive: true });
  const config = join(root, 'config');
  copyFileSync(join(repositoryRoot, 'config', 'artifact-policy.defaults.json'), join(config, 'artifact-policy.defaults.json'));
  const folder = join(root, 'repositories', owner);
  mkdirSync(join(root, 'repositories', 'AbsoluteZeroDev'), { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${name}.yaml`), '');
  writeFileSync(join(root, 'terraform.tfstate'), '{}');
  const repository = `${owner}/${name}`;
  const bindingsPath = join(config, 'artifact-policy.repositories.json');
  writeFileSync(bindingsPath, stringify({ SchemaVersion: 1, Repositories: { [repository]: binding } }));
  const fake = new FakeGitHub();
  fake.repositories.set(name, engineRepository({ owner }));
  const moves: string[] = [];
  const desired = canonicalJson(JSON.parse(policyPayload(defaults, repository, binding)));
  const old = 'old policy';
  const world = {
    days: 90, maximum: 365, orgDays: 90, ownValue: null as string | null, stateValue: null as string | null,
    putStatus: 204, verifyRead: true, variableResponse: undefined as object | undefined, retentionStatus: 200,
    liveId: 1001, stateId: 1001, archived: false as boolean | undefined, admin: true, hostUnavailable: false,
    applyFails: false, planInjection: false, omitState: false,
  };
  const ctx = testContext(root, {
    env: testEnv({ GITHUB_TOKEN: 'test-token', TF_VAR_state_passphrase: 'fixture-passphrase' }),
    run(command, args, options) {
      if (command === 'git') {
        if (world.hostUnavailable) return error('fetch offline');
        return ok(args.includes('rev-parse') ? 'a'.repeat(40) : '');
      }
      if (command === 'tofu') {
        if (args[1] === 'show' && args.length === 3) {
          const address = `${moduleAddress(owner, name)}.github_repository.this`;
          const variable = { address: policyVariableAddress(owner, name), values: { value: world.stateValue, repository_id: world.stateId } };
          const resources = world.omitState ? [] : [{ address, values: { repo_id: world.stateId } }, ...(world.stateValue === null ? [] : [variable])];
          return ok(stringify({ values: { root_module: { child_modules: [{ resources }] } } }));
        }
        if (args[1] === 'plan') {
          const importNames: string[] = JSON.parse(options?.env?.TF_VAR_artifact_policy_imports ?? '[]');
          const operation = importNames.length ? 'import' : world.stateValue === null ? 'create' : 'update';
          if (operation === 'import') assert.deepEqual(importNames, [repository]);
          const plan = changeFor(owner, operation, desired, world.ownValue);
          const resource_changes = world.planInjection ? [plan, { ...plan, address: 'unrelated' }] : [plan];
          writeFileSync(args.find((arg) => arg.startsWith('-out='))!.slice(5), stringify({ resource_changes }));
          return ok();
        }
        if (args[1] === 'show') return ok(readFileSync(args[3], 'utf8'));
        assert.equal(args[1], 'apply');
        moves.push('tofu apply');
        if (world.applyFails) return error('fixture apply failure');
        world.ownValue = desired;
        world.stateValue = desired;
        return ok();
      }
      assert.equal(command, 'gh');
      const path = args.at(-1)!;
      const method = args[3];
      if (path === `repos/${repository}`) {
        return json({ full_name: repository, id: world.liveId, archived: world.archived, permissions: { admin: world.admin } });
      }
      if (path.includes('/actions/variables?')) return json(world.variableResponse ?? {
        total_count: world.ownValue === null ? 0 : 1,
        variables: world.ownValue === null ? [] : [{ name: policyVariable, value: world.ownValue }],
      });
      if (path.includes('/artifact-and-log-retention')) {
        if (method === 'PUT') {
          assert.equal(path, `repos/${repository}/actions/permissions/artifact-and-log-retention`);
          moves.push('retention PUT');
          if (world.verifyRead) world.days = JSON.parse(options?.input ?? '{}').days as number;
          return json(undefined, world.putStatus);
        }
        if (world.retentionStatus !== 200) return json({ message: 'fixture rate limit' }, world.retentionStatus, 'retry-after: 60\r\n');
        return json({ days: path.startsWith('orgs/') ? world.orgDays : world.days, maximum_allowed_days: world.maximum });
      }
      return fake.handle(args, options ?? {});
    },
  });
  const file = join(root, 'review.json');
  const command = (kind: string, ...args: string[]) => runPolicy([kind, '--repo', repository, ...args], ctx);
  const review = (kind: string, ...args: string[]) => command(kind, '--file', file, ...args) as { sha256: string; action: string; planPath?: string };
  return { ctx, root, world, file, bindingsPath, command, review, desired, old, moves };
}

test('entry point validates committed defaults and bindings', () => {
  const result = spawnSync(process.execPath, ['scripts/artifact-policy.ts', 'lint'], { cwd: repositoryRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).schema, 1);
});

test('read-only inventory reports binding, native retention and missing, untracked, managed and drift', (t) => {
  const f = world(t);
  const status = (args: string[] = []) => (runPolicy(['inventory', ...args], f.ctx) as { repositories: Array<Record<string, unknown>> }).repositories[0];
  assert.equal(status().variable, 'missing');
  f.world.ownValue = f.desired;
  assert.equal(status(['--repo', fullName]).variable, 'untracked');
  f.world.stateValue = f.desired;
  assert.equal(status().variable, 'managed');
  f.world.ownValue = 'another value';
  assert.equal(status().variable, 'drift');
  f.world.archived = true;
  assert.match(String(status().error), /archived/);
  assert.deepEqual(f.moves, []);
});

test('native plan preserves a stricter limit and blocks policy incompatibility', (t) => {
  const f = world(t, 'AbsoluteZeroDev');
  f.world.days = 30;
  f.world.orgDays = 30;
  const reviewed = f.review('retention-plan');
  assert.equal(reviewed.action, 'blocked');
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).after, 30);
  assert.throws(() => f.review('retention-apply', '--sha256', reviewed.sha256), /blocked/);
  assert.deepEqual(f.moves, []);
});

test('native apply requires exact reviewed scope, re-reads drift and confirms a single write', (t) => {
  const f = world(t);
  f.world.days = 120;
  const reviewed = f.review('retention-plan', '--days', '90');
  assert.equal(reviewed.action, 'set');
  assert.throws(() => f.review('retention-apply', '--sha256', 'bad'), /SHA-256/);
  f.world.days = 100;
  assert.throws(() => f.review('retention-apply', '--sha256', reviewed.sha256), /facts changed/);
  f.world.days = 120;
  assert.equal(f.world.days, 120);
  const applied = f.review('retention-apply', '--sha256', reviewed.sha256) as { verified?: boolean };
  assert.equal(applied.verified, true);
  assert.equal(f.world.days, 90);
  assert.deepEqual(f.moves, ['retention PUT']);
  assert.throws(() => f.review('retention-apply', '--sha256', reviewed.sha256), /facts changed/);
});

test('native plan and write fail closed on invalid responses or uncertain read-back', (t) => {
  const f = world(t);
  f.world.days = 120;
  f.world.maximum = 0;
  assert.throws(() => f.review('retention-plan'), /invalid.*retention/);
  f.world.maximum = 365;
  f.world.retentionStatus = 429;
  assert.throws(() => f.review('retention-plan'), /RateLimited/);
  f.world.retentionStatus = 200;
  const reviewed = f.review('retention-plan');
  f.world.putStatus = 200;
  f.world.verifyRead = false;
  assert.throws(() => f.review('retention-apply', '--sha256', reviewed.sha256), /expected 204/);
  f.world.putStatus = 204;
  assert.throws(() => f.review('retention-apply', '--sha256', reviewed.sha256), /read-back is unverified/);
  assert.equal(f.world.days, 120);
});

for (const operation of ['create', 'update', 'import'] as const) {
  test(`variable ${operation} is planned, guarded and verified through the normal entry point`, (t) => {
    const f = world(t, operation === 'create' ? 'The-Running-Dev' : 'AbsoluteZeroDev');
    if (operation === 'update') f.world.stateValue = f.world.ownValue = f.old;
    if (operation === 'import') f.world.ownValue = f.desired;
    const reviewed = f.review('variable-plan');
    assert.equal(reviewed.action, operation);
    assert.deepEqual(f.moves, []);
    const applied = f.review('variable-apply', '--sha256', reviewed.sha256) as { verified?: boolean };
    assert.equal(applied.verified, true);
    assert.equal(f.world.stateValue, f.desired);
    assert.equal((f.command('variable-plan', '--file', f.file) as { action: string }).action, 'unchanged');
    assert.deepEqual(f.moves, ['tofu apply']);
  });
}

test('variable plan checks collision, state drift, prerequisites and complete API inventory', (t) => {
  const f = world(t);
  f.world.variableResponse = { variables: [], total_count: 1 };
  assert.throws(() => f.review('variable-plan'), /incomplete/);
  f.world.variableResponse = { variables: [{ value: f.old }], total_count: 1 };
  assert.throws(() => f.review('variable-plan'), /invalid or duplicate/);
  f.world.variableResponse = undefined;
  f.world.ownValue = f.old;
  assert.throws(() => f.review('variable-plan'), /different Actions variable/);
  f.world.stateValue = 'stale';
  assert.throws(() => f.review('variable-plan'), /drift/);
  f.world.stateValue = f.world.ownValue = null;
  f.world.days = 30;
  assert.throws(() => f.review('variable-plan'), /native retention/);
  f.world.days = 90;
  f.world.planInjection = true;
  assert.throws(() => f.review('variable-plan'), /exactly one/);
  f.world.planInjection = false;
  const reviewed = f.review('variable-plan');
  f.world.applyFails = true;
  assert.throws(() => f.review('variable-apply', '--sha256', reviewed.sha256), /Inspect state and read-back/);
  writeFileSync(reviewed.planPath!, '{}');
  assert.throws(() => f.review('variable-apply', '--sha256', reviewed.sha256), /saved variable plan/);
  assert.deepEqual(f.moves, ['tofu apply']);
});

test('unsafe scopes, identity drift, pending adoption and misplaced or unauthenticated execution refuse operations', (t) => {
  const f = world(t);
  assert.throws(() => runPolicy(['unknown'], f.ctx), /InvalidOption/);
  assert.throws(() => runPolicy(['inventory', '--repo', 'Other/Example.Engine'], f.ctx), /exact managed/);
  assert.throws(() => f.review('retention-plan', '--days', '2.5'), /integer/);
  assert.throws(() => f.command('variable-plan'), /plans need/);
  f.ctx.env.TF_CLI_ARGS = '-refresh=false';
  assert.throws(() => f.review('variable-plan'), /unset TF_CLI_ARGS/);
  delete f.ctx.env.TF_CLI_ARGS;
  f.world.hostUnavailable = true;
  assert.throws(() => f.review('variable-plan'), /fetch origin main failed/);
  f.world.hostUnavailable = false;
  const override = join(f.root, 'modules', 'repository', 'fixture_override.tofu.json');
  writeFileSync(override, '{}');
  assert.throws(() => f.review('variable-plan'), /untracked or redirected/);
  unlinkSync(override);
  f.world.omitState = true;
  assert.throws(() => f.review('variable-plan'), /no repository identity in state/);
  f.world.omitState = false;
  f.world.liveId = 9999;
  assert.throws(() => f.review('variable-plan'), /live id 9999/);
  f.world.liveId = 1001;
  f.world.archived = undefined;
  assert.throws(() => f.review('variable-plan'), /no archive status/);
  f.world.archived = false;
  f.world.admin = false;
  assert.throws(() => f.review('variable-plan'), /administration access/);
  f.world.admin = true;
  writeFileSync(join(f.root, 'config', 'adoptions.json'), stringify({
    preexisting: [], adoptions: [{ owner: 'The-Running-Dev', name, id: 1001 }],
  }));
  assert.throws(() => f.review('variable-plan'), /completed adoption/);
  writeFileSync(join(f.root, 'config', 'adoption-exclusions.json'), stringify({ repositories: [{ owner: 'The-Running-Dev', name, id: 1001 }] }));
  assert.throws(() => f.review('variable-plan'), /matches an exclusion/);
  assert.deepEqual(f.moves, []);
});
