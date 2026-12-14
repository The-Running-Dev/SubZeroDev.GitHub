// check-adoption.ts against the in-memory world of adoption-fakes.ts: a converged world gives
// no finding, and each fixture below breaks exactly one thing and gives exactly its finding.
// Nothing here reaches GitHub, the real state or the real repositories/ folder.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { progressPath, snapshotPath } from '../scripts/adopt-repository.ts';
import { checkAdoption, differences, run } from '../scripts/check-adoption.ts';
import type { Finding } from '../scripts/check-adoption.ts';
import { AdoptionError } from '../scripts/lib/errors.ts';
import type { AdoptionCode } from '../scripts/lib/errors.ts';
import { readBaseline, requiredCheck } from '../scripts/lib/github.ts';
import type { RequiredCheck } from '../scripts/lib/github.ts';
import { definitionPath, readAdoptions, writeAdoptions } from '../scripts/lib/owners.ts';
import type { AdoptionRecord } from '../scripts/lib/owners.ts';
import { emptyProtection, standardRules } from '../scripts/lib/protection.ts';
import type { RepositoryProtection } from '../scripts/lib/protection.ts';
import { adoptionYaml, readDefinitionProtection, repositoryYaml } from '../scripts/lib/yaml.ts';
import {
  classicFor, createWorld, engineRepository, host, organization, owner, readJsonFile, repositoryAddress, rulesetAddress, writeJson,
} from './adoption-fakes.ts';
import type { FakeRepository, FakeRuleset, World } from './adoption-fakes.ts';

const preexisting = ['SubZeroDev.Alpha', 'SubZeroDev.Bravo', 'SubZeroDev.Charlie', 'SubZeroDev.GitHub'];
const adopted = 'SubZeroDev.Adopted';
const excluded = 'SubZeroDev.Excluded';
const checks: RequiredCheck[] = [requiredCheck('docs / Build', 15368), requiredCheck('engine / Result', 15368)];
const strict: RepositoryProtection = { strict_required_checks: true, allowed_merge_methods: ['squash', 'rebase'] };

function standardRuleset(id: number, required: RequiredCheck[], protection: RepositoryProtection): FakeRuleset {
  return {
    id, name: 'Main', source_type: 'Repository', enforcement: 'active', target: 'branch', include: ['~DEFAULT_BRANCH'], exclude: [], bypass_actors: [],
    rules: standardRules(id, required, protection).map((rule) => ({ type: rule.type, ...(rule.parameters ? { parameters: rule.parameters } : {}) })),
  };
}

function releaseRuleset(id: number): FakeRuleset {
  return {
    id, name: 'Release', source_type: 'Repository', enforcement: 'active', target: 'branch', include: ['refs/heads/release'], exclude: [], bypass_actors: [],
    rules: [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'build', integration_id: 15368 }] } }],
  };
}

const definition = (required: RequiredCheck[], protection: RepositoryProtection) =>
  adoptionYaml({ description: 'A repository', homepage_url: null, visibility: 'public', topics: [], required_checks: required, protection });

function record(overrides: Partial<AdoptionRecord> = {}): AdoptionRecord {
  return {
    owner: organization, name: adopted, id: 2001, main_ruleset_id: 3001, previous_ruleset_ids: [], checks, pins: {}, reductions: [],
    initialise_main: false, ...overrides,
  };
}

// 4 pre-existing repositories of The-Running-Dev, 1 adopted of AbsoluteZeroDev and 1 excluded,
// each as the adoption leaves it (S6.8).
function convergedWorld(t: TestContext, extra: Array<[FakeRepository, FakeRuleset[]]> = []): World {
  const repositories: Array<[FakeRepository, FakeRuleset[]]> = [
    ...extra,
    ...preexisting.map((name, index): [FakeRepository, FakeRuleset[]] =>
      [engineRepository({ id: 1100 + index, name, classic: null }), [standardRuleset(1200 + index, index ? [] : checks, {})]]),
    [engineRepository({ id: 2001, name: adopted, owner: organization, classic: null }), [standardRuleset(3001, checks, strict)]],
    [engineRepository({ id: 555, name: excluded, private: true, classic: classicFor() }), [releaseRuleset(4001)]],
    [engineRepository({ id: 556, name: 'Other.Project' }), []],
    [engineRepository({ id: 557, name: 'SubZeroDev.Archived', archived: true }), []],
  ];
  const world = createWorld(t, repositories);
  world.github.organizationOthers = [{ id: 558, name: 'Other.Organization', private: false }];
  preexisting.forEach((name, index) => {
    writeFileSync(definitionPath(world.root, owner, name), definition(index ? [] : checks, {}));
    world.tofu.state.add(repositoryAddress(name)).add(rulesetAddress(name));
    world.tofu.rulesetIds.set(name, 1200 + index);
  });
  mkdirSync(join(world.root, 'repositories', organization), { recursive: true });
  writeFileSync(definitionPath(world.root, organization, adopted), definition(checks, strict));
  world.tofu.state.add(repositoryAddress(adopted, organization)).add(rulesetAddress(adopted, organization));
  world.tofu.rulesetIds.set(adopted, 3001);
  writeJson(progressPath(world.root, organization, adopted), { phase: 'complete', at: '2026-12-12T10:00:00Z', state_serial: 7 });
  writeJson(snapshotPath(world.root, organization, adopted), { effective_protection: { ...emptyProtection(), required_checks: checks, strict_required_checks: true } });
  writeAdoptions(world.root, { preexisting, adoptions: [record()] });
  writeExclusion(world, readBaseline(world.ctx, owner, excluded));
  world.github.calls = [];
  return world;
}

function writeExclusion(world: World, baseline: unknown, id = 555): void {
  writeJson(join(world.root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner, name: excluded, id, baseline }] });
}

function check(world: World): Finding[] {
  return checkAdoption(world.ctx, world.machine).findings;
}

function throwsCode(action: () => unknown, code: AdoptionCode, pattern?: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AdoptionError, `expected an AdoptionError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

const lockFile = (world: World) => join(world.root, '.adoption', 'run.lock');
const repository = (world: World, name: string) => world.github.repositories.get(name)!;
const ruleset = (world: World, name: string) => world.github.rulesets.get(name)![0];

describe('check:adoption on a converged world', () => {
  test('finds nothing, observes the required checks, and only reads (S6.2, S6.8)', (t) => {
    const world = convergedWorld(t);
    const report = checkAdoption(world.ctx, world.machine);
    assert.deepEqual(report.findings, []);
    assert.deepEqual(Object.keys(report.observations).sort(), [`${organization}/${adopted}`, `${owner}/SubZeroDev.Alpha`]);
    assert.ok(world.github.calls.every((call) => call.startsWith('GET ')), world.github.calls.join('\n'));
    assert.deepEqual(world.tofu.commands(), ['plan', 'show', 'state', 'output']);
    assert.deepEqual(world.tofu.calls[0].adopt, []);
    assert.equal(existsSync(join(world.root, 'check-adoption.tfplan')), false);
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('an adoption with no snapshot is held to the standard alone', (t) => {
    const world = convergedWorld(t);
    rmSync(snapshotPath(world.root, organization, adopted));
    assert.deepEqual(check(world), []);
  });

  // What new-repository leaves for a repository it created with --required-check build (D22).
  function createdWorld(t: TestContext, recorded: boolean): World {
    const name = 'SubZeroDev.Created';
    const build = [requiredCheck('build', null)];
    const world = convergedWorld(t, [[engineRepository({ id: 2101, name, description: null, homepage: null, topics: [], classic: null }), [standardRuleset(3101, build, {})]]]);
    writeFileSync(definitionPath(world.root, owner, name),
      repositoryYaml({ description: '', visibility: 'public', topics: [], requiredChecks: ['build'], pushedFromPath: false, publish: false }));
    world.tofu.state.add(repositoryAddress(name)).add(rulesetAddress(name));
    world.tofu.rulesetIds.set(name, 3101);
    if (recorded) {
      writeJson(progressPath(world.root, owner, name), { phase: 'complete', at: '2026-12-14T10:00:00Z', state_serial: 8 });
      const adoptions = readAdoptions(world.root);
      adoptions.adoptions.push(record({ owner, name, id: 2101, main_ruleset_id: 3101, checks: build }));
      writeAdoptions(world.root, adoptions);
    }
    world.github.calls = [];
    return world;
  }

  test('a created repository with its record, state and YAML and no snapshot gives no finding (S7.7)', (t) => {
    const world = createdWorld(t, true);
    assert.ok(!existsSync(snapshotPath(world.root, owner, 'SubZeroDev.Created')));
    assert.deepEqual(check(world), []);
  });

  // It exists on GitHub and is in no list, so Undefined comes with it, as for any such repository.
  test('the same created repository without its record gives RecordMissing (S7.7)', (t) => {
    const world = createdWorld(t, false);
    assert.deepEqual(check(world), [
      { kind: 'Undefined', owner, name: 'SubZeroDev.Created' },
      { kind: 'RecordMissing', owner, name: 'SubZeroDev.Created' },
    ]);
  });

  test('the command prints the report and exits 0', (t) => {
    const world = convergedWorld(t);
    assert.deepEqual(run([], world.ctx, world.machine).findings, []);
    assert.match(world.ctx.log.text(), /"findings": \[\]/);
    assert.throws(() => run(['--fix'], world.ctx, world.machine), /Unknown option/);
  });
});

describe('check:adoption findings, one fixture each (S6.2)', () => {
  test('PlanNotEmpty names the planned addresses and outputs', (t) => {
    const world = convergedWorld(t);
    world.tofu.planFor = () => [
      { address: 'module.repository["SubZeroDev.Alpha"].github_repository.this', change: { actions: ['update'] } },
      { address: 'data.github_repository.canary', change: { actions: ['read'] } },
      { address: 'module.repository["SubZeroDev.Bravo"].github_repository.this', change: { actions: ['no-op'] } },
    ];
    assert.deepEqual(check(world), [{ kind: 'PlanNotEmpty', addresses: ['module.repository["SubZeroDev.Alpha"].github_repository.this'], outputs: [] }]);
    world.tofu.planFor = () => [];
    world.tofu.queue('show', { stdout: JSON.stringify({ output_changes: { repositories: { actions: ['update'] }, other: { actions: ['no-op'] } } }) });
    assert.deepEqual(check(world), [{ kind: 'PlanNotEmpty', addresses: [], outputs: ['repositories'] }]);
  });

  test('CanaryFailed reads the owner and what it resolved to through the wrapped error', (t) => {
    const world = convergedWorld(t);
    world.tofu.queue('plan', {
      code: 1, stderr: [
        '╷', '│ Error: Resource postcondition failed', '│', '│ CanaryFailed: the The-Running-Dev provider resolved SubZeroDev.GitHub to',
        "│ 'AbsoluteZeroDev/SubZeroDev.GitHub' (id 1), not The-Running-Dev/SubZeroDev.GitHub.", '╵', '╷',
        "│ CanaryFailed: the AbsoluteZeroDev provider resolved SubZeroDev.Platform to '<none>' (id none), not", '│ AbsoluteZeroDev/SubZeroDev.Platform.', '╵',
      ].join('\n'),
    });
    assert.deepEqual(check(world), [
      { kind: 'CanaryFailed', owner, got: 'AbsoluteZeroDev/SubZeroDev.GitHub' },
      { kind: 'CanaryFailed', owner: organization, got: null },
    ]);
  });

  test('a plan, show or output that fails otherwise stops the check', (t) => {
    const world = convergedWorld(t);
    world.tofu.queue('plan', { code: 1, stderr: 'Error acquiring the state lock' });
    throwsCode(() => check(world), 'StateLocked');
    world.tofu.queue('plan', { code: 1, stdout: 'Error: Invalid reference' });
    throwsCode(() => check(world), 'PlanRefused', /Invalid reference/);
    world.tofu.queue('show', { code: 1, stderr: 'no plan' });
    throwsCode(() => check(world), 'PlanRefused', /tofu show failed/);
    world.tofu.queue('output', { code: 1, stdout: 'no outputs' });
    throwsCode(() => check(world), 'PlanRefused', /tofu output failed/);
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('Undefined: an unarchived SubZeroDev repository in no list', (t) => {
    const world = convergedWorld(t);
    world.github.add(engineRepository({ id: 2002, name: 'SubZeroDev.Stray', owner: organization }));
    assert.deepEqual(check(world), [{ kind: 'Undefined', owner: organization, name: 'SubZeroDev.Stray' }]);
  });

  test('Uncategorised: a name in both preexisting and adoptions (S6.8)', (t) => {
    const world = convergedWorld(t);
    const adoptions = readAdoptions(world.root);
    writeAdoptions(world.root, { ...adoptions, adoptions: [...adoptions.adoptions, record({ owner, name: 'SubZeroDev.Bravo', id: 1101 })] });
    assert.deepEqual(check(world), [{ kind: 'Uncategorised', owner, name: 'SubZeroDev.Bravo', in: ['preexisting', 'adopted'] }]);
  });

  test('PreexistingIncomplete: a pre-existing repository missing its YAML, or its state (S6.8)', (t) => {
    const world = convergedWorld(t);
    rmSync(definitionPath(world.root, owner, 'SubZeroDev.Charlie'));
    assert.deepEqual(check(world), [{ kind: 'PreexistingIncomplete', name: 'SubZeroDev.Charlie', missing: ['yaml'] }]);
    writeFileSync(definitionPath(world.root, owner, 'SubZeroDev.Charlie'), definition([], {}));
    world.tofu.state.delete(repositoryAddress('SubZeroDev.Charlie'));
    assert.deepEqual(check(world), [{ kind: 'PreexistingIncomplete', name: 'SubZeroDev.Charlie', missing: ['state'] }]);
  });

  test('RecordIncomplete: an adoption without its YAML, state or completed progress', (t) => {
    const world = convergedWorld(t);
    writeJson(progressPath(world.root, organization, adopted), { phase: 'verified', at: '2026-12-12T10:00:00Z', state_serial: 7 });
    assert.deepEqual(check(world), [{ kind: 'RecordIncomplete', owner: organization, name: adopted, missing: ['progress'] }]);
    rmSync(progressPath(world.root, organization, adopted));
    rmSync(definitionPath(world.root, organization, adopted));
    world.tofu.state.delete(repositoryAddress(adopted, organization));
    assert.deepEqual(check(world), [{ kind: 'RecordIncomplete', owner: organization, name: adopted, missing: ['yaml', 'state', 'progress'] }]);
  });

  test('RecordMissing: a new YAML with no record (S6.8)', (t) => {
    const world = convergedWorld(t);
    writeFileSync(definitionPath(world.root, organization, 'SubZeroDev.New'), definition([], {}));
    assert.deepEqual(check(world), [{ kind: 'RecordMissing', owner: organization, name: 'SubZeroDev.New' }]);
  });

  test('IdentityMismatch: the listed id is not the recorded one, for an adoption or an exclusion', (t) => {
    const world = convergedWorld(t);
    repository(world, adopted).id = 2999;
    assert.deepEqual(check(world), [{ kind: 'IdentityMismatch', owner: organization, name: adopted, recorded: 2001, actual: 2999 }]);
    repository(world, adopted).id = 2001;
    repository(world, excluded).id = 777;
    assert.deepEqual(check(world), [{ kind: 'IdentityMismatch', owner, name: excluded, recorded: 555, actual: 777 }]);
  });

  test('BindingLost: the Main ruleset was deleted, replaced, or is not in the state (S6.9 in a fixture)', (t) => {
    const world = convergedWorld(t);
    world.github.rulesets.set(adopted, []);
    assert.deepEqual(check(world), [{ kind: 'BindingLost', owner: organization, name: adopted, recorded_ruleset: 3001, live_ruleset: null }]);
    world.github.rulesets.set(adopted, [standardRuleset(3002, checks, strict)]);
    assert.deepEqual(check(world), [{ kind: 'BindingLost', owner: organization, name: adopted, recorded_ruleset: 3001, live_ruleset: 3002 }]);
    world.github.rulesets.set(adopted, [standardRuleset(3001, checks, strict)]);
    world.tofu.rulesetIds.delete('SubZeroDev.Bravo');
    assert.deepEqual(check(world), [{ kind: 'BindingLost', owner, name: 'SubZeroDev.Bravo', recorded_ruleset: 0, live_ruleset: 1201 }]);
  });

  test('BindingLost: the record still names the ruleset a rebind replaced', (t) => {
    const world = convergedWorld(t);
    writeAdoptions(world.root, { preexisting, adoptions: [record({ main_ruleset_id: 3000 })] });
    assert.deepEqual(check(world), [{ kind: 'BindingLost', owner: organization, name: adopted, recorded_ruleset: 3000, live_ruleset: 3001 }]);
  });

  test('ClassicProtectionLeft: an adopted repository still has classic protection on main', (t) => {
    const world = convergedWorld(t);
    repository(world, adopted).classic = classicFor();
    assert.deepEqual(check(world), [{ kind: 'ClassicProtectionLeft', owner: organization, name: adopted }]);
  });

  test('VerifyMismatch: the Main ruleset does not match the definition, or the repository is gone', (t) => {
    const world = convergedWorld(t);
    ruleset(world, 'SubZeroDev.Charlie').enforcement = 'evaluate';
    const [finding] = check(world);
    assert.equal(finding.kind, 'VerifyMismatch');
    assert.deepEqual(finding.kind === 'VerifyMismatch' && [finding.name, finding.reasons.includes('ruleset 1202 is evaluate')], ['SubZeroDev.Charlie', true]);
    ruleset(world, 'SubZeroDev.Charlie').enforcement = 'active';
    world.github.repositories.delete(adopted);
    world.github.repositories.delete('SubZeroDev.Bravo');
    assert.deepEqual(check(world).map((entry) => [entry.kind, 'name' in entry && entry.name]), [
      ['VerifyMismatch', 'SubZeroDev.Bravo'], ['VerifyMismatch', adopted],
    ]);
  });

  test('ChecksDropped: a YAML check removed although the live ruleset matches the YAML', (t) => {
    const world = convergedWorld(t);
    writeFileSync(definitionPath(world.root, organization, adopted), definition([checks[0]], strict));
    world.github.rulesets.set(adopted, [standardRuleset(3001, [checks[0]], strict)]);
    assert.deepEqual(check(world), [{ kind: 'ChecksDropped', owner: organization, name: adopted, missing: [checks[1]] }]);
  });

  test('ChecksDropped: a recorded check without an app matches any app; one with an app needs it', (t) => {
    const world = convergedWorld(t);
    writeAdoptions(world.root, { preexisting, adoptions: [record({ checks: [requiredCheck('docs / Build', null), requiredCheck('engine / Result', 99)] })] });
    assert.deepEqual(check(world), [{ kind: 'ChecksDropped', owner: organization, name: adopted, missing: [requiredCheck('engine / Result', 99)] }]);
  });
});

describe('check:adoption and the exclusion baseline (S6.6)', () => {
  const changed = (world: World) => {
    const findings = check(world);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].kind, 'ExcludedChanged');
    return findings[0].kind === 'ExcludedChanged' ? findings[0].fields : [];
  };

  test('a ruleset whose enforcement changed', (t) => {
    const world = convergedWorld(t);
    ruleset(world, excluded).enforcement = 'disabled';
    const fields = changed(world);
    assert.deepEqual(fields.find((field) => field.path === 'rulesets.4001.enforcement'), { path: 'rulesets.4001.enforcement', before: 'active', after: 'disabled' });
  });

  test('a required check added inside a ruleset', (t) => {
    const world = convergedWorld(t);
    ruleset(world, excluded).rules[0].parameters.required_status_checks.push({ context: 'test', integration_id: 15368 });
    const fields = changed(world);
    assert.deepEqual(fields.find((field) => field.path.startsWith('rulesets.')),
      { path: 'rulesets.4001.rules.0.parameters.required_status_checks.1', before: null, after: { context: 'test', integration_id: 15368 } });
  });

  test('one classic setting changed', (t) => {
    const world = convergedWorld(t);
    repository(world, excluded).classic = classicFor(undefined, { enforce_admins: { enabled: true } });
    assert.deepEqual(changed(world), [{ path: 'classic_protection.enforce_admins.enabled', before: false, after: true }]);
  });

  test('a part that was unavailable becoming readable', (t) => {
    const world = convergedWorld(t);
    const baseline = readJsonFile(join(world.root, 'config', 'adoption-exclusions.json')).repositories[0].baseline;
    writeExclusion(world, { ...baseline, rulesets: { unavailable: 'PlanForbidden' }, classic_protection: 'unavailable:PlanForbidden' });
    const fields = changed(world);
    assert.deepEqual(fields.map((field) => field.path), ['rulesets', 'classic_protection']);
    assert.deepEqual(fields[0].before, { unavailable: 'PlanForbidden' });
    assert.deepEqual(Object.keys(fields[0].after as object), ['4001']);
  });

  test('a baseline taken on the Free plan stays equal while GitHub keeps refusing', (t) => {
    const world = convergedWorld(t);
    const forbidden = { status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } };
    const refuse = () => {
      for (const path of ['rulesets?per_page=100', 'rules/branches/main?per_page=100', 'branches/main/protection']) {
        world.github.reply('GET', `repos/${owner}/${excluded}/${path}`, forbidden);
      }
    };
    refuse();
    const baseline = readBaseline(world.ctx, owner, excluded);
    assert.deepEqual(baseline && [baseline.rulesets, baseline.rules_for_main, baseline.classic_protection],
      [{ unavailable: 'PlanForbidden' }, { unavailable: 'PlanForbidden' }, 'unavailable:PlanForbidden']);
    writeExclusion(world, baseline);
    refuse();
    assert.deepEqual(check(world), []);
  });

  test('an excluded repository that is gone changes as a whole, and a failure other than the plan is no baseline', (t) => {
    const world = convergedWorld(t);
    world.github.repositories.delete(excluded);
    const fields = changed(world);
    assert.deepEqual(fields.map((field) => [field.path, field.after]), [['(repository)', null]]);
    world.github.reply('GET', `repos/${owner}/${adopted}`, { status: 500, body: { message: 'boom' } });
    throwsCode(() => readBaseline(world.ctx, owner, adopted), 'ApiFailed');
    world.github.reply('GET', `repos/${owner}/SubZeroDev.Alpha/branches/main/protection`, { status: 500, body: { message: 'boom' } });
    throwsCode(() => readBaseline(world.ctx, owner, 'SubZeroDev.Alpha'), 'ApiFailed');
  });

  test('differences walks objects and arrays and compares refused parts whole', () => {
    assert.deepEqual(differences('', { a: [1, 2], b: { c: 'x' }, d: 1 }, { a: [1], b: { c: 'x' }, e: 2 }), [
      { path: 'a.1', before: 2, after: null }, { path: 'd', before: 1, after: null }, { path: 'e', before: null, after: 2 },
    ]);
    assert.deepEqual(differences('', [1], { 0: 1 }), [{ path: '(repository)', before: [1], after: { 0: 1 } }]);
    assert.deepEqual(differences('r', { unavailable: 'PlanForbidden' }, { unavailable: 'PlanForbidden' }), []);
  });
});

describe('check:adoption refusals', () => {
  test('exits RunLocked while another run holds the lock (S6.5)', (t) => {
    const world = convergedWorld(t);
    writeJson(lockFile(world), { pid: 1, host, command: 'adopt:apply', started_at: '2026-12-12T09:00:00Z', token: 'x' });
    world.machine.alive = () => true;
    throwsCode(() => check(world), 'RunLocked');
    assert.deepEqual(world.github.calls, []);
    assert.deepEqual(world.tofu.calls, []);
  });

  test('needs the state passphrase before it reads anything', (t) => {
    const world = convergedWorld(t);
    world.ctx.env = { ...world.ctx.env, TF_VAR_state_passphrase: 'short' };
    throwsCode(() => check(world), 'InvalidOption');
    delete world.ctx.env.TF_VAR_state_passphrase;
    throwsCode(() => check(world), 'InvalidOption');
    assert.deepEqual(world.github.calls, []);
  });

  test('the command exits AdoptionDrift naming the kinds it found', (t) => {
    const world = convergedWorld(t);
    world.github.add(engineRepository({ id: 2002, name: 'SubZeroDev.Stray', owner: organization }));
    throwsCode(() => run([], world.ctx, world.machine), 'AdoptionDrift', /1 finding\(s\): Undefined/);
    assert.match(world.ctx.log.text(), /SubZeroDev\.Stray/);
  });

  test('a definitions folder that does not exist holds no definitions', (t) => {
    const world = convergedWorld(t);
    rmSync(join(world.root, 'repositories', organization), { recursive: true });
    assert.deepEqual(check(world), [{ kind: 'RecordIncomplete', owner: organization, name: adopted, missing: ['yaml'] }]);
  });
});

describe('readDefinitionProtection', () => {
  test('reads back what adoptionYaml writes', () => {
    const protection = { strict_required_checks: true, required_approving_review_count: 1, allowed_merge_methods: ['squash'] };
    const required = [requiredCheck("it's", 15368), requiredCheck('plain', null)];
    assert.deepEqual(readDefinitionProtection(definition(required, protection)), { required_checks: required, protection });
    assert.deepEqual(readDefinitionProtection(definition([], {})), { required_checks: [], protection: {} });
  });

  test('accepts double-quoted and bare scalars', () => {
    const text = ['required_checks:', '  - context: "a \\"b\\""', '    integration_id: 7', '  - context: bare', 'protection:',
      '  strict_required_checks: false', '  allowed_merge_methods:', '    - rebase', 'auto_init: false', ''].join('\n');
    assert.deepEqual(readDefinitionProtection(text), {
      required_checks: [{ context: 'a "b"', integration_id: 7 }, { context: 'bare' }],
      protection: { strict_required_checks: false, allowed_merge_methods: ['rebase'] },
    });
  });
});

