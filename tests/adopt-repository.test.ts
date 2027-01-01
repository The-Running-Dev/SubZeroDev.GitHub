// adopt-repository.ts against the in-memory world of adoption-fakes.ts: prepare, apply,
// rebind and takeover, their refusals, and the restarts of a stopped apply. Nothing here
// reaches GitHub, the real state or the real repositories/ folder.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  applyAdoptions, checksFor, parsePin, pendingLimit, prepareAdoption, progressPath, protectionFor, readProgress, rebindAdoption, run,
  snapshotChanges, snapshotPath, takeSnapshot,
} from '../scripts/adopt-repository.ts';
import type { ApplyTarget, PrepareOptions, Snapshot } from '../scripts/adopt-repository.ts';
import { AdoptionError } from '../scripts/lib/errors.ts';
import type { AdoptionCode } from '../scripts/lib/errors.ts';
import { readAdoptions } from '../scripts/lib/owners.ts';
import type { AdoptionRecord, Owner } from '../scripts/lib/owners.ts';
import { emptyProtection, parseReduction } from '../scripts/lib/protection.ts';
import {
  adoptionEnv, classicFor, createWorld, emptyRepository, engineChecks, engineRepository, host, mainRuleset, organization, owner,
  readJsonFile, repositoryAddress, rulesetAddress, writeJson,
} from './adoption-fakes.ts';
import type { FakeRuleset, World } from './adoption-fakes.ts';

const name = 'Example.Engine';
const base = `repos/${owner}/${name}`;
const protection = `${base}/branches/main/protection`;

function throwsCode(action: () => unknown, code: AdoptionCode): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AdoptionError, `expected an AdoptionError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

function prepare(world: World, options: Partial<PrepareOptions> = {}) {
  return prepareAdoption({ owner, names: [name], ...options }, world.ctx, world.machine);
}

function apply(world: World) {
  return applyAdoptions(world.ctx, world.machine);
}

function record(world: World, repository = name): AdoptionRecord {
  return readAdoptions(world.root).adoptions.find((entry) => entry.name === repository)!;
}

function yamlFor(world: World, repository = name): string {
  return readFileSync(join(world.root, 'repositories', owner, `${repository}.yaml`), 'utf8');
}

function snapshotFor(world: World, repository = name): Snapshot {
  return readJsonFile<Snapshot>(snapshotPath(world.root, owner, repository));
}

function writes(world: World): string[] {
  return world.github.calls.filter((call) => !call.startsWith('GET '));
}

function adopted(t: TestContext, repositories?: Parameters<typeof createWorld>[1]): World {
  const world = createWorld(t, repositories);
  prepare(world, repositories ? { names: [repositories[0][0].name] } : {});
  assert.equal(apply(world)[0].result, 'Adopted');
  return world;
}

const lockFile = (world: World) => join(world.root, '.adoption', 'run.lock');

describe('adopt:prepare', () => {
  test('writes the snapshot, the YAML and the record, and checks the import plan without applying it (S1.3, S1.21)', (t) => {
    const world = createWorld(t);
    const [report] = prepare(world);
    assert.equal(report.result, 'Prepared');
    assert.deepEqual(report.checks, [{ context: 'docs / Build', integration_id: 15368 }, { context: 'engine / Result', integration_id: 15368 }]);
    assert.deepEqual(report.protection, { strict_required_checks: true, allowed_merge_methods: ['squash', 'rebase'] });
    assert.deepEqual(report.observations.map((entry) => entry.observation), ['Observed', 'Observed']);
    assert.equal(report.initialiseMain, false);
    assert.equal(yamlFor(world), [
      "description: 'An engine'", "homepage_url: 'https://example.com'", 'visibility: public', 'topics:', "  - 'engine'", 'auto_init: false',
      'required_checks:', "  - context: 'docs / Build'", '    integration_id: 15368', "  - context: 'engine / Result'", '    integration_id: 15368',
      'protection:', '  strict_required_checks: true', '  allowed_merge_methods:', "    - 'squash'", "    - 'rebase'", '',
    ].join('\n'));
    assert.deepEqual(record(world), {
      owner, name, id: 1001, main_ruleset_id: 77, previous_ruleset_ids: [], checks: report.checks, pins: {}, reductions: [], initialise_main: false,
    });
    assert.equal(snapshotFor(world).repository.id, 1001);
    assert.deepEqual(world.tofu.commands(), ['state', 'plan', 'show']);
    assert.deepEqual(world.tofu.calls[1].adopt, [name]);
    assert.ok(world.tofu.calls.every((call) => call.token === 'test-token'));
    assert.ok(world.github.tokens.every((token) => token === 'test-token'));
    assert.deepEqual(writes(world), []);
    assert.equal(existsSync(join(world.root, 'adopt-repository.tfplan')), false);
    assert.equal(existsSync(lockFile(world)), false);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'prepared');
  });

  test('refuses a record in the state whose progress file is gone, rather than mark it prepared', (t) => {
    const world = adopted(t);
    rmSync(progressPath(world.root, owner, name));
    throwsCode(() => prepare(world), 'Managed');
    assert.equal(readProgress(world.root, owner, name), null);
  });

  test('refuses an excluded repository by name before any call or file (S1.1)', (t) => {
    const world = createWorld(t);
    throwsCode(() => prepare(world, { names: ['Excluded.Repo'] }), 'Excluded');
    assert.deepEqual(world.github.calls, []);
    assert.deepEqual(world.tofu.calls, []);
    assert.equal(existsSync(join(world.root, 'repositories', owner, 'Excluded.Repo.yaml')), false);
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('refuses a name already defined under the other owner, writing nothing (I7)', (t) => {
    const world = createWorld(t);
    writeJson(join(world.root, 'repositories', 'AbsoluteZeroDev', `${name}.yaml`), {});
    throwsCode(() => prepare(world), 'Managed');
    assert.throws(() => prepare(world), /already defined under AbsoluteZeroDev in repositories\/AbsoluteZeroDev\/; one name has one owner\./);
    assert.equal(existsSync(join(world.root, 'repositories', owner, `${name}.yaml`)), false);
    assert.deepEqual(readAdoptions(world.root).adoptions, []);
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('refuses an excluded repository that answers under another name, writing nothing (S1.1)', (t) => {
    const world = createWorld(t, [[engineRepository({ id: 555, name: 'Renamed.Repo' }), []]]);
    throwsCode(() => prepare(world, { names: ['Renamed.Repo'] }), 'Excluded');
    assert.equal(existsSync(join(world.root, 'repositories', owner, 'Renamed.Repo.yaml')), false);
    assert.equal(existsSync(snapshotPath(world.root, owner, 'Renamed.Repo')), false);
    assert.deepEqual(readAdoptions(world.root).adoptions, []);
    assert.deepEqual(writes(world), []);
  });

  test('a second run with nothing changed rewrites nothing (S1.24)', (t) => {
    const world = createWorld(t);
    prepare(world);
    const paths = [join(world.root, 'repositories', owner, `${name}.yaml`), join(world.root, 'config', 'adoptions.json'), snapshotPath(world.root, owner, name)];
    const times = paths.map((path) => statSync(path).mtimeMs);
    const texts = paths.map((path) => readFileSync(path, 'utf8'));
    assert.equal(prepare(world)[0].result, 'AlreadyPrepared');
    assert.deepEqual(paths.map((path) => statSync(path).mtimeMs), times);
    assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), texts);
  });

  test('finishes a stopped prepare and deletes what it left half-written (S1.24)', (t) => {
    const world = createWorld(t);
    prepare(world);
    rmSync(join(world.root, 'repositories', owner, `${name}.yaml`));
    writeFileSync(join(world.root, 'config', 'adoptions.json.adopt-tmp'), '{');
    const recordTime = statSync(join(world.root, 'config', 'adoptions.json')).mtimeMs;
    assert.equal(prepare(world)[0].result, 'Completed');
    assert.ok(existsSync(join(world.root, 'repositories', owner, `${name}.yaml`)));
    assert.equal(statSync(join(world.root, 'config', 'adoptions.json')).mtimeMs, recordTime);
    assert.equal(existsSync(join(world.root, 'config', 'adoptions.json.adopt-tmp')), false);
    assert.match(world.ctx.log.text(), /left by a stopped run/);
  });

  test('refuses to overwrite a definition GitHub no longer matches unless --refresh (S1.24)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.github.repositories.get(name)!.description = 'A faster engine';
    throwsCode(() => prepare(world), 'DefinitionDiffers');
    assert.match(yamlFor(world), /An engine/);
    assert.equal(prepare(world, { refresh: true })[0].result, 'Refreshed');
    assert.match(yamlFor(world), /A faster engine/);
  });

  test('refuses a record or snapshot that differs from GitHub (S1.24)', (t) => {
    const world = createWorld(t);
    prepare(world);
    const adoptions = readAdoptions(world.root);
    adoptions.adoptions[0].initialise_main = true;
    writeJson(join(world.root, 'config', 'adoptions.json'), adoptions);
    throwsCode(() => prepare(world), 'DefinitionDiffers');
    adoptions.adoptions[0].initialise_main = false;
    writeJson(join(world.root, 'config', 'adoptions.json'), adoptions);
    world.github.repositories.get(name)!.noise = { has_wiki: false };
    throwsCode(() => prepare(world), 'DefinitionDiffers');
  });

  test('refuses a repository managed before adoption, by the list or by the state (S1.2)', (t) => {
    const world = createWorld(t);
    throwsCode(() => prepare(world, { names: ['SubZeroDev.GitHub'] }), 'Managed');
    world.tofu.state.add(repositoryAddress(name));
    throwsCode(() => prepare(world), 'Managed');
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('refuses an adopted repository unless --refresh, which amends the record additively', (t) => {
    const world = adopted(t);
    throwsCode(() => prepare(world), 'Managed');
    world.github.rulesets.set(name, [mainRuleset(78)]);
    const [report] = prepare(world, { refresh: true, reduce: [parseReduction('linear_history=false:never required')] });
    assert.equal(report.result, 'Amended');
    assert.equal(record(world).main_ruleset_id, 78);
    assert.deepEqual(record(world).previous_ruleset_ids, [77]);
    assert.equal(record(world).reductions.length, 1);
    assert.ok(!world.tofu.commands().slice(-3).includes('plan'));
  });

  test('refuses more than the pending limit (S1.10)', (t) => {
    const world = createWorld(t);
    const pending = Array.from({ length: pendingLimit }, (_, index): AdoptionRecord => ({
      owner, name: `Pending.${index}`, id: 2000 + index, main_ruleset_id: null, previous_ruleset_ids: [], checks: [], pins: {}, reductions: [], initialise_main: false,
    }));
    writeJson(join(world.root, 'config', 'adoptions.json'), { preexisting: [], adoptions: pending });
    throwsCode(() => prepare(world), 'TooManyPending');
    writeJson(progressPath(world.root, owner, 'Pending.0'), { phase: 'complete', at: '', state_serial: 1 });
    assert.equal(prepare(world)[0].result, 'Prepared');
  });

  test('refuses what it cannot adopt as it is', (t) => {
    throwsCode(() => prepare(createWorld(t, [[engineRepository({ admin: false }), []]])), 'NoAdmin');
    throwsCode(() => prepare(createWorld(t, [[engineRepository({ default_branch: 'master' }), []]])), 'DefaultBranchNotMain');
    throwsCode(() => prepare(createWorld(t, [[engineRepository({ main: false, branches: ['dev'], classic: null }), []]])), 'DefaultBranchNotMain');
    throwsCode(() => prepare(createWorld(t, [[engineRepository({ full_name: `${owner}/Example.Moved` }), []]])), 'IdentityMismatch');
    const world = createWorld(t);
    world.github.login = 'someone-else';
    throwsCode(() => prepare(world), 'NoAdmin');
    const renamed = createWorld(t);
    prepare(renamed);
    renamed.github.repositories.get(name)!.id = 9999;
    throwsCode(() => prepare(renamed), 'IdentityMismatch');
  });

  test('checks its options and environment in a fixed order before any call (S1.17, S1.33)', (t) => {
    const world = createWorld(t);
    throwsCode(() => prepare(world, { names: [] }), 'InvalidOption');
    assert.throws(() => prepare(world, { names: ['bad name'] }), /may contain only/);
    world.ctx.env = adoptionEnv({ GITHUB_OWNER: 'someone', GITHUB_TOKEN: '' });
    throwsCode(() => prepare(world), 'ProviderEnvironment');
    world.ctx.env = adoptionEnv({ GITHUB_TOKEN: '' });
    throwsCode(() => prepare(world), 'NoToken');
    world.ctx.env = adoptionEnv({ GH_TOKEN: 'other' });
    throwsCode(() => prepare(world), 'TokenMismatch');
    world.ctx.env = adoptionEnv({ TF_VAR_state_passphrase: 'short' });
    throwsCode(() => prepare(world), 'InvalidOption');
    assert.deepEqual(world.github.calls, []);
    assert.deepEqual(world.tofu.calls, []);
  });

  test('refuses while another run holds the lock, and releases its own after a refusal (S1.18)', (t) => {
    const world = createWorld(t);
    writeJson(lockFile(world), { pid: 1, host, command: 'adopt:apply', started_at: '2026-12-12T09:00:00Z', token: 'x' });
    world.machine.alive = () => true;
    throwsCode(() => prepare(world), 'RunLocked');
    assert.deepEqual(world.github.calls, []);
    rmSync(lockFile(world));
    world.github.repositories.get(name)!.default_branch = 'master';
    throwsCode(() => prepare(world), 'DefaultBranchNotMain');
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('a protection the standard would weaken needs a listed reduction (S1.31)', (t) => {
    const world = createWorld(t, [[engineRepository({ classic: classicFor(engineChecks, { required_linear_history: { enabled: true } }) }), [mainRuleset(77)]]]);
    throwsCode(() => prepare(world), 'ReductionNotApproved');
    assert.equal(existsSync(join(world.root, 'repositories', owner, `${name}.yaml`)), false);
    const [report] = prepare(world, { reduce: [parseReduction('linear_history=false:squash merges keep main linear')] });
    assert.deepEqual(report.reductions.map((entry) => entry.field), ['linear_history']);
    const [result] = apply(world);
    assert.equal(result.result, 'Adopted');
  });

  test('a check required by two apps needs a pin, and dropping one app needs a reduction (S1.15)', (t) => {
    const other = [{ context: 'docs / Build', app_id: 15368 }, { context: 'engine / Result', app_id: 99 }];
    const world = createWorld(t, [[engineRepository(), [mainRuleset(77, other)]]]);
    throwsCode(() => prepare(world), 'ChecksConflict');
    throwsCode(() => prepare(world, { pins: { 'engine / Result': 15368 } }), 'ReductionNotApproved');
    const [report] = prepare(world, {
      pins: { 'engine / Result': 15368 },
      reduce: [parseReduction('required_checks={"context":"engine / Result","integration_id":15368}:app 99 no longer reports it')],
    });
    assert.deepEqual(report.checks, [{ context: 'docs / Build', integration_id: 15368 }, { context: 'engine / Result', integration_id: 15368 }]);
    assert.deepEqual(record(world).pins, { 'engine / Result': 15368 });
    assert.equal(apply(world)[0].result, 'Adopted');
  });

  test('a reduction naming a check drops it from the definition', (t) => {
    const world = createWorld(t);
    const [report] = prepare(world, { reduce: [parseReduction('required_checks=docs / Build:the docs job is gone')] });
    assert.deepEqual(report.checks, [{ context: 'engine / Result', integration_id: 15368 }]);
    assert.doesNotMatch(yamlFor(world), /docs \/ Build/);
    assert.equal(apply(world)[0].result, 'Adopted');
  });

  test('keeps a ruleset GitHub applies to main from elsewhere and reports it', (t) => {
    const inherited: FakeRuleset = {
      id: 300, name: 'Baseline', source_type: 'Organization', enforcement: 'active', target: 'branch', include: ['~ALL'], exclude: [],
      bypass_actors: [], rules: [{ type: 'required_linear_history' }],
    };
    const world = createWorld(t, [[engineRepository(), [mainRuleset(77), inherited]]]);
    const [report] = prepare(world);
    assert.deepEqual(report.retained, [{ id: 300, name: 'Baseline', source: 'Organization' }]);
    const [result] = apply(world);
    assert.equal(result.result, 'Adopted');
    assert.deepEqual(result.verify, { kind: 'Verified', ruleset_id: 77, retained: [{ ruleset_id: 300, rules: ['required_linear_history'] }] });
  });

  test('refuses a plan that deletes, moves or reaches outside the adoption (S1.6)', (t) => {
    const world = createWorld(t);
    world.tofu.planFor = () => [{ address: 'module.repository["Other"].github_repository.this', change: { actions: ['delete'] } }];
    throwsCode(() => prepare(world), 'PlanRefused');
    assert.equal(existsSync(join(world.root, 'adopt-repository.tfplan')), false);
    world.tofu.queue('plan', { code: 1, stderr: 'Error: provider' });
    throwsCode(() => prepare(world, { refresh: true }), 'PlanRefused');
  });

  test('stops when the state cannot be listed or tofu is missing', (t) => {
    const world = createWorld(t);
    world.tofu.queue('state', { code: 1, stderr: 'state locked' });
    throwsCode(() => prepare(world), 'StateLocked');
    const missing = createWorld(t);
    const original = missing.ctx.run;
    missing.ctx.run = (command, args, options) => command === 'tofu' ? { code: 1, stdout: '', stderr: '', found: false } : original(command, args, options);
    throwsCode(() => prepare(missing), 'ApiFailed');
  });
});

describe('adopt:apply', () => {
  test('imports, verifies Main and only then removes classic protection; a re-run changes nothing (S1.13)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.github.calls = [];
    const [report] = apply(world);
    assert.equal(report.result, 'Adopted');
    assert.equal(report.classic, 'Removed');
    assert.equal(report.verify?.kind, 'Verified');
    assert.equal(world.github.repositories.get(name)!.classic, null);
    assert.deepEqual(writes(world), [`DELETE ${protection}`]);
    assert.ok(world.tofu.state.has(repositoryAddress(name)) && world.tofu.state.has(rulesetAddress(name)));
    assert.equal(readProgress(world.root, owner, name)?.phase, 'complete');
    const verifyAt = world.github.calls.lastIndexOf(`GET ${base}/rules/branches/main?per_page=100`);
    assert.ok(verifyAt < world.github.calls.indexOf(`DELETE ${protection}`));
    const tofuCalls = world.tofu.calls.length;
    assert.deepEqual(apply(world).map((entry) => entry.result), ['AlreadyAdopted']);
    assert.equal(world.tofu.calls.length, tofuCalls);
  });

  test('runs only from a clean checkout of origin/main (S1.13)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.git.head = 'def';
    throwsCode(() => apply(world), 'NotOnMain');
    world.git.head = 'abc';
    world.git.dirty = ' M config/adoptions.json';
    throwsCode(() => apply(world), 'NotOnMain');
    world.git.dirty = '';
    world.git.fetchCode = 1;
    throwsCode(() => apply(world), 'NotOnMain');
    world.git.fetchCode = 0;
    writeFileSync(join(world.root, 'local.auto.tfvars'), 'adopt = []\n');
    throwsCode(() => apply(world), 'NotOnMain');
    assert.ok(!world.tofu.commands().includes('apply'));
    assert.equal(existsSync(lockFile(world)), false);
  });

  test('creates main in a branchless repository and then creates Main (S1.16)', (t) => {
    const world = createWorld(t, [[emptyRepository(), []]]);
    const [prepared] = prepareAdoption({ owner, names: ['Example.Empty'] }, world.ctx, world.machine);
    assert.equal(prepared.initialiseMain, true);
    assert.deepEqual(prepared.checks, []);
    assert.doesNotMatch(yamlFor(world, 'Example.Empty'), /required_checks/);
    assert.equal(record(world, 'Example.Empty').main_ruleset_id, null);
    const [report] = apply(world);
    assert.equal(report.result, 'Adopted');
    assert.equal(report.initialised, 'Initialised');
    assert.equal(report.classic, 'None');
    assert.equal(world.github.repositories.get('Example.Empty')!.main, true);
    assert.deepEqual(world.github.rulesets.get('Example.Empty')!.map((ruleset) => ruleset.id), [900]);
  });

  // A transferred private repository such as SubZeroDev.Presentation: no branches, and its
  // main ref answers 409 "Git Repository is empty".
  describe('a branchless repository under the organization (S3.15)', () => {
    const empty = 'Example.OrgEmpty';
    const orgEmpty = (t: TestContext) => {
      const world = createWorld(t, [[emptyRepository({ id: 1482139086, name: empty, private: true, owner: organization }), []]]);
      const [prepared] = prepareAdoption({ owner: organization, names: [empty] }, world.ctx, world.machine);
      return { world, prepared };
    };
    const contents = `repos/${organization}/${empty}/contents/README.md`;

    test('classifies it Branchless and creates README.md before any plan, with no ruleset before it', (t) => {
      const { world, prepared } = orgEmpty(t);
      assert.equal(prepared.initialiseMain, true);
      assert.equal(world.github.called('GET', `repos/${organization}/${empty}/git/ref/heads/main`) > 0, true);
      const planned = world.tofu.commands().filter((command) => command === 'plan').length;
      const plans = () => world.tofu.commands().filter((command) => command === 'plan').length - planned;
      let plansAtCreate = -1;
      let rulesetsAtCreate = -1;
      world.github.before = (method, path) => {
        if (method === 'PUT' && path === contents) {
          plansAtCreate = plans();
          rulesetsAtCreate = world.github.rulesets.get(empty)?.length ?? 0;
        }
      };
      const [report] = apply(world);
      assert.equal(report.result, 'Adopted');
      assert.equal(report.initialised, 'Initialised');
      assert.equal(plansAtCreate, 0);
      assert.equal(rulesetsAtCreate, 0);
      assert.equal(world.github.called('PUT', contents), 1);
      assert.ok(world.tofu.state.has(rulesetAddress(empty, organization)));
    });

    test('a second apply reads HasMain and writes no contents', (t) => {
      const { world } = orgEmpty(t);
      apply(world);
      writeJson(progressPath(world.root, organization, empty), { phase: 'prepared', at: '' });
      world.github.calls = [];
      apply(world);
      assert.equal(world.github.called('PUT', contents), 0);
    });

    test('a main another writer created first stops it with BaselineChanged, no write and no plan', (t) => {
      const { world } = orgEmpty(t);
      Object.assign(world.github.repositories.get(empty)!, { main: true, branches: ['main'] });
      const tofuCalls = world.tofu.calls.length;
      const [report] = apply(world);
      assert.equal(report.result, 'BaselineChanged');
      assert.deepEqual(report.changed, ['branch_facts']);
      assert.deepEqual(writes(world), []);
      assert.equal(world.tofu.calls.length, tofuCalls);
    });
  });

  test('a stopped apply finishes from applying, in_state and verified (S1.25)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.tofu.queue('apply', { code: 1, stderr: 'Error: connection reset' });
    throwsCode(() => apply(world), 'ApplyFailed');
    assert.equal(readProgress(world.root, owner, name)?.phase, 'applying');
    assert.notEqual(world.github.repositories.get(name)!.classic, null);
    world.tofu.state.add(repositoryAddress(name));

    let good: FakeRuleset['rules'] = [];
    world.tofu.applyRules = (rules) => {
      good = rules;
      return rules.filter((rule) => rule.type !== 'required_status_checks');
    };
    const [stopped] = apply(world);
    assert.equal(stopped.result, 'VerifyFailed');
    assert.equal(readProgress(world.root, owner, name)?.phase, 'in_state');

    world.github.rulesets.get(name)!.find((ruleset) => ruleset.id === 77)!.rules = good;
    world.github.reply('DELETE', protection, { status: 500, body: { message: 'Server Error' } });
    throwsCode(() => apply(world), 'ApiFailed');
    assert.equal(readProgress(world.root, owner, name)?.phase, 'verified');

    const plans = world.tofu.commands().filter((command) => command === 'plan').length;
    const [finished] = apply(world);
    assert.equal(finished.result, 'Adopted');
    assert.equal(world.tofu.commands().filter((command) => command === 'plan').length, plans);
  });

  test('a run that stopped right after removing classic protection finishes (S1.25)', (t) => {
    const world = createWorld(t);
    prepare(world);
    let good: FakeRuleset['rules'] = [];
    world.tofu.applyRules = (rules) => {
      good = rules;
      return rules.filter((rule) => rule.type !== 'required_status_checks');
    };
    assert.equal(apply(world)[0].result, 'VerifyFailed');
    world.github.rulesets.get(name)!.find((ruleset) => ruleset.id === 77)!.rules = good;
    // The removal went through, then the run died before it wrote complete.
    writeJson(progressPath(world.root, owner, name), { phase: 'verified', at: '', state_serial: 7 });
    world.github.repositories.get(name)!.classic = null;
    world.github.calls = [];
    const [report] = apply(world);
    assert.equal(report.result, 'Adopted');
    assert.equal(report.classic, 'None');
    assert.deepEqual(writes(world), []);
    assert.match(world.ctx.log.text(), /classic protection is already gone/);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'complete');
  });

  test('finishes a run stopped while applying before any other record (S1.25)', (t) => {
    const world = createWorld(t, [[emptyRepository(), []], [engineRepository(), [mainRuleset(77)]]]);
    prepareAdoption({ owner, names: ['Example.Empty', name] }, world.ctx, world.machine);
    writeJson(progressPath(world.root, owner, name), { phase: 'applying', at: '', state_serial: 7 });
    world.tofu.calls = [];
    assert.deepEqual(apply(world).map((entry) => [entry.name, entry.result]), [[name, 'Adopted'], ['Example.Empty', 'Adopted']]);
    assert.deepEqual(world.tofu.calls.filter((call) => call.args[0] === 'plan').map((call) => call.adopt), [[name], ['Example.Empty']]);
  });

  test('keeps classic protection when Main does not verify (S1.6, S1.26)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.tofu.applyRules = (rules) => rules.filter((rule) => rule.type !== 'required_status_checks');
    const [report] = apply(world);
    assert.equal(report.result, 'VerifyFailed');
    assert.equal(report.classic, 'Kept');
    assert.ok(report.verify?.kind === 'Mismatch' && report.verify.reasons.some((reason) => reason.startsWith('required_checks weaker')));
    assert.equal(world.github.called('DELETE', protection), 0);
    throwsCode(() => run(['apply'], world.ctx, world.machine), 'VerifyFailed');
  });

  test('stops when the state holds another Main id or none', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.tofu.queue('output', { stdout: JSON.stringify({ [name]: { ruleset_id: '78' } }) });
    throwsCode(() => apply(world), 'VerifyFailed');
    world.tofu.queue('output', { stdout: '{}' });
    throwsCode(() => apply(world), 'VerifyFailed');
    assert.equal(world.github.called('DELETE', protection), 0);
  });

  test('plans once more when the saved plan goes stale, and only once (S1.11)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.tofu.queue('apply', { code: 1, stderr: 'Error: Saved plan is stale' });
    assert.equal(apply(world)[0].result, 'Adopted');
    assert.match(world.ctx.log.text(), /went stale; planning once more/);
    const again = createWorld(t);
    prepare(again);
    again.tofu.queue('apply', { code: 1, stderr: 'Saved plan is stale' }, { code: 1, stderr: 'Saved plan is stale' });
    throwsCode(() => apply(again), 'PlanStale');
  });

  test('applies nothing when GitHub changed since prepare (S1.30)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.github.repositories.get(name)!.description = 'Changed by hand';
    const tofuCalls = world.tofu.calls.length;
    const [report] = apply(world);
    assert.equal(report.result, 'BaselineChanged');
    assert.deepEqual(report.changed, ['repository', 'settings']);
    assert.equal(report.classic, 'Kept');
    assert.equal(world.tofu.calls.length, tofuCalls);
    throwsCode(() => run(['apply'], world.ctx, world.machine), 'BaselineChanged');
  });

  test('once an apply started, only what tofu does not change counts (S1.30)', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.tofu.queue('apply', { code: 1, stderr: 'Error: boom' });
    throwsCode(() => apply(world), 'ApplyFailed');
    world.github.repositories.get(name)!.description = 'tofu sets this back';
    world.github.rulesets.get(name)!.push({
      id: 301, name: 'Extra', source_type: 'Repository', enforcement: 'active', target: 'branch', include: ['~ALL'], exclude: [],
      bypass_actors: [], rules: [{ type: 'required_signatures' }],
    });
    const [report] = apply(world);
    assert.deepEqual(report.changed, ['other_rulesets']);
  });

  test('a missing snapshot stops the record and keeps classic protection', (t) => {
    const world = createWorld(t);
    prepare(world);
    rmSync(snapshotPath(world.root, owner, name));
    const [report] = apply(world);
    assert.deepEqual(report.changed, ['snapshot missing']);
    assert.equal(report.classic, 'Kept');
  });

  test('re-reads just before the delete and stops on a change since verify (S1.30)', (t) => {
    const world = createWorld(t);
    prepare(world);
    let reads = 0;
    world.github.before = (method, path) => {
      if (method === 'GET' && path === protection && ++reads === 2) {
        world.github.repositories.get(name)!.classic = classicFor(engineChecks, { required_signatures: { enabled: true } });
      }
    };
    const [report] = apply(world);
    assert.equal(report.result, 'BaselineChanged');
    assert.deepEqual(report.changed, ['classic_protection']);
    assert.equal(world.github.called('DELETE', protection), 0);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'verified');
  });

  test('stops when Main changes between verify and the delete (S1.30)', (t) => {
    const world = createWorld(t);
    prepare(world);
    let reads = 0;
    world.github.before = (method, path) => {
      if (method === 'GET' && path === `${base}/rulesets/77` && ++reads === 3) {
        world.github.rulesets.get(name)!.find((ruleset) => ruleset.id === 77)!.bypass_actors = [{ actor_type: 'RepositoryRole', actor_id: 5, bypass_mode: 'always' }];
      }
    };
    const [report] = apply(world);
    assert.deepEqual(report.changed, ['main_ruleset', 'rulesets']);
    assert.equal(world.github.called('DELETE', protection), 0);
  });

  test('refuses a record that is now excluded or answers with another id', (t) => {
    const world = createWorld(t);
    prepare(world);
    world.github.repositories.get(name)!.id = 4040;
    throwsCode(() => apply(world), 'IdentityMismatch');
    writeJson(join(world.root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner, name, id: 1001, baseline: {} }] });
    throwsCode(() => apply(world), 'Excluded');
    assert.ok(!world.tofu.commands().includes('plan') || world.tofu.calls.filter((call) => call.args[0] === 'plan').length === 1);
  });
});

describe('adopt:apply with a target', () => {
  const other = 'Example.Empty';
  const two = (t: TestContext) => {
    const world = createWorld(t, [[emptyRepository(), []], [engineRepository(), [mainRuleset(77)]]]);
    prepareAdoption({ owner, names: [other, name] }, world.ctx, world.machine);
    world.tofu.calls = [];
    world.github.calls = [];
    return world;
  };
  const targeted = (world: World, repository = name) => applyAdoptions(world.ctx, world.machine, { owner: owner as Owner, name: repository });
  const untouched = (world: World, repository: string) => {
    assert.equal(readProgress(world.root, owner, repository)?.phase, 'prepared');
    assert.equal(world.github.calls.filter((call) => call.includes(`/${repository}`)).length, 0);
    assert.ok(world.tofu.calls.every((call) => !call.adopt.includes(repository)));
  };

  test('adopts the named record and leaves another pending one alone', (t) => {
    const world = two(t);
    assert.deepEqual(targeted(world).map((entry) => [entry.name, entry.result]), [[name, 'Adopted']]);
    untouched(world, other);
  });

  test('refuses while another repository stopped applying, before any call or write', (t) => {
    const world = two(t);
    writeJson(progressPath(world.root, owner, other), { phase: 'applying', at: '', state_serial: 7 });
    throwsCode(() => targeted(world), 'AdoptionPending');
    assert.deepEqual(world.tofu.calls, []);
    assert.deepEqual(world.github.calls, []);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'prepared');
    assert.ok(!existsSync(lockFile(world)));
  });

  test('finishes the target own stopped apply', (t) => {
    const world = two(t);
    writeJson(progressPath(world.root, owner, name), { phase: 'applying', at: '', state_serial: 7 });
    assert.equal(targeted(world)[0].result, 'Adopted');
    untouched(world, other);
  });

  test('a completed target changes nothing, whatever else is pending', (t) => {
    const world = two(t);
    targeted(world);
    writeJson(progressPath(world.root, owner, other), { phase: 'applying', at: '', state_serial: 7 });
    world.tofu.calls = [];
    world.github.calls = [];
    assert.equal(targeted(world)[0].result, 'AlreadyAdopted');
    assert.deepEqual(world.tofu.calls, []);
    assert.deepEqual(world.github.calls, []);
  });

  test('refuses a target without a record, by exact owner and name', (t) => {
    const world = two(t);
    for (const target of [{ owner, name: 'Example.Missing' }, { owner, name: name.toLowerCase() }, { owner: organization, name }]) {
      throwsCode(() => applyAdoptions(world.ctx, world.machine, target as ApplyTarget), 'InvalidOption');
    }
    assert.deepEqual(world.tofu.calls, []);
    assert.deepEqual(world.github.calls, []);
  });

  test('refuses a plan that reaches the other repository', (t) => {
    const world = two(t);
    const own = world.tofu.planFor;
    world.tofu.planFor = (adopt) => [...own(adopt), ...own([other])];
    throwsCode(() => targeted(world), 'PlanRefused');
    assert.ok(!world.tofu.commands().includes('apply'));
  });

  test('takes --owner and --name together or not at all', (t) => {
    const world = two(t);
    for (const args of [['--name', name], ['--owner', owner], ['--owner', owner, '--name', '']]) {
      assert.throws(() => run(['apply', ...args], world.ctx, world.machine), /--(owner|name) is required/);
    }
    assert.deepEqual(world.tofu.calls, []);
    run(['apply', '--owner', owner, '--name', name], world.ctx, world.machine);
    untouched(world, other);
  });
});

describe('adopt:rebind', () => {
  test('records the Main ruleset recreated outside tofu, and apply imports it', (t) => {
    const world = adopted(t);
    world.tofu.state.delete(rulesetAddress(name));
    world.tofu.rulesetIds.delete(name);
    world.github.rulesets.set(name, [mainRuleset(950)]);
    assert.deepEqual(rebindAdoption(owner, name, world.ctx, world.machine), { old: 77, current: 950 });
    assert.equal(record(world).main_ruleset_id, 950);
    assert.deepEqual(record(world).previous_ruleset_ids, [77]);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'applying');
    assert.equal(snapshotFor(world).classic_protection, null);
    const [report] = apply(world);
    assert.equal(report.result, 'Adopted');
    assert.equal(report.classic, 'None');
    assert.equal(world.tofu.rulesetIds.get(name), 950);
  });

  test('with no Main on GitHub, apply creates one', (t) => {
    const world = adopted(t);
    world.tofu.state.delete(rulesetAddress(name));
    world.tofu.rulesetIds.delete(name);
    world.github.rulesets.set(name, []);
    run(['rebind', '--owner', owner, '--name', name], world.ctx, world.machine);
    assert.equal(record(world).main_ruleset_id, null);
    assert.equal(apply(world)[0].result, 'Adopted');
    assert.equal(world.tofu.rulesetIds.get(name), 900);
  });

  // A plan refreshes in memory only, so after a delete on GitHub the state still names the
  // old ruleset until something writes the state; rebind removes that stale address itself.
  test('removes a deleted Main ruleset the state still holds, and apply creates one', (t) => {
    const world = adopted(t);
    world.github.rulesets.set(name, []);
    assert.deepEqual(rebindAdoption(owner, name, world.ctx, world.machine), { old: 77, current: null });
    assert.ok(world.tofu.calls.some((call) => call.args.join(' ') === `state rm ${rulesetAddress(name)}`));
    assert.equal(world.tofu.state.has(rulesetAddress(name)), false);
    assert.equal(record(world).main_ruleset_id, null);
    assert.deepEqual(record(world).previous_ruleset_ids, [77]);
    assert.equal(apply(world)[0].result, 'Adopted');
    assert.equal(world.tofu.rulesetIds.get(name), 900);
  });

  test('removes a replaced Main ruleset the state still holds, and apply imports the new one', (t) => {
    const world = adopted(t);
    world.github.rulesets.set(name, [mainRuleset(950)]);
    assert.deepEqual(rebindAdoption(owner, name, world.ctx, world.machine), { old: 77, current: 950 });
    assert.equal(world.tofu.state.has(rulesetAddress(name)), false);
    assert.equal(apply(world)[0].result, 'Adopted');
    assert.equal(world.tofu.rulesetIds.get(name), 950);
  });

  // apply never changes a record, so a Main that apply created is known only to the state.
  test('takes the old id from the state when the record has none', (t) => {
    const world = adopted(t, [[engineRepository(), []]]);
    assert.equal(record(world).main_ruleset_id, null);
    assert.equal(world.tofu.rulesetIds.get(name), 900);
    world.github.rulesets.set(name, [mainRuleset(950)]);
    assert.deepEqual(rebindAdoption(owner, name, world.ctx, world.machine), { old: 900, current: 950 });
    assert.equal(record(world).main_ruleset_id, 950);
    assert.deepEqual(record(world).previous_ruleset_ids, [900]);
    assert.equal(apply(world)[0].result, 'Adopted');
    assert.equal(world.tofu.rulesetIds.get(name), 950);
  });

  test('refuses to remove a state ruleset GitHub still has, or one whose id the state does not give', (t) => {
    const world = adopted(t);
    const kept = mainRuleset(77);
    kept.name = 'Old Main';
    world.github.rulesets.set(name, [kept, mainRuleset(950)]);
    throwsCode(() => rebindAdoption(owner, name, world.ctx, world.machine), 'InvalidOption');
    world.tofu.queue('output', { stdout: '{}' });
    throwsCode(() => rebindAdoption(owner, name, world.ctx, world.machine), 'InvalidOption');
    assert.equal(world.tofu.state.has(rulesetAddress(name)), true);
    assert.equal(record(world).main_ruleset_id, 77);
  });

  // new-repository records a repository it created without a snapshot (D22).
  test('takes a snapshot for a created repository that has none, before progress applying (S7.8)', (t) => {
    const world = adopted(t);
    rmSync(snapshotPath(world.root, owner, name));
    world.github.rulesets.set(name, [mainRuleset(950)]);
    const before = readFileSync(join(world.root, 'config', 'adoptions.json'), 'utf8');
    // The snapshot's atomic write cannot create its temporary file, so the run stops there.
    mkdirSync(`${snapshotPath(world.root, owner, name)}.adopt-tmp`);
    assert.throws(() => rebindAdoption(owner, name, world.ctx, world.machine));
    assert.equal(readProgress(world.root, owner, name)?.phase, 'complete');
    assert.equal(readFileSync(join(world.root, 'config', 'adoptions.json'), 'utf8'), before);
    rmSync(`${snapshotPath(world.root, owner, name)}.adopt-tmp`, { recursive: true });

    assert.deepEqual(rebindAdoption(owner, name, world.ctx, world.machine), { old: 77, current: 950 });
    assert.equal(snapshotFor(world).classic_protection, null);
    assert.equal(readProgress(world.root, owner, name)?.phase, 'applying');
    const [report] = apply(world);
    assert.equal(report.result, 'Adopted');
    assert.equal(world.tofu.rulesetIds.get(name), 950);
  });

  test('refuses what has nothing to rebind', (t) => {
    const world = createWorld(t);
    throwsCode(() => rebindAdoption(owner, name, world.ctx, world.machine), 'InvalidOption');
    prepare(world);
    throwsCode(() => rebindAdoption(owner, name, world.ctx, world.machine), 'InvalidOption');
    const done = adopted(t);
    throwsCode(() => rebindAdoption(owner, name, done.ctx, done.machine), 'InvalidOption');
    done.tofu.state.delete(rulesetAddress(name));
    done.github.repositories.get(name)!.id = 31;
    throwsCode(() => rebindAdoption(owner, name, done.ctx, done.machine), 'IdentityMismatch');
    assert.equal(existsSync(lockFile(done)), false);
  });
});

describe('command line', () => {
  test('prepare and apply log their reports', (t) => {
    const world = createWorld(t);
    run(['prepare', '--owner', owner, '--name', name, '--pin', 'engine / Result=15368'], world.ctx, world.machine);
    assert.match(world.ctx.log.text(), /"result": "Prepared"/);
    assert.deepEqual(record(world).pins, { 'engine / Result': 15368 });
    run(['apply'], world.ctx, world.machine);
    assert.match(world.ctx.log.text(), /"result": "Adopted"/);
  });

  test('prepare takes reductions and refresh', (t) => {
    const world = createWorld(t);
    run(['prepare', '--owner', owner, '--name', name, '--reduce', 'required_checks=docs / Build:gone', '--refresh'], world.ctx, world.machine);
    assert.match(world.ctx.log.text(), /"result": "Refreshed"/);
    throwsCode(() => run(['prepare', '--owner', owner, '--name', name, '--pin', 'unknown / Check=any'], world.ctx, world.machine), 'ChecksConflict');
  });

  test('takeover makes this host the state host', (t) => {
    const world = createWorld(t);
    rmSync(join(world.root, '.adoption', 'host.json'));
    run(['takeover', '--from', 'none'], world.ctx, { ...world.machine, host: 'new-host' }, () => 'none');
    assert.equal(readJsonFile(join(world.root, '.adoption', 'host.json')).host, 'new-host');
  });

  test('refuses an unknown command or owner', (t) => {
    const world = createWorld(t);
    throwsCode(() => run([], world.ctx, world.machine), 'InvalidOption');
    throwsCode(() => run(['adopt'], world.ctx, world.machine), 'InvalidOption');
    throwsCode(() => run(['prepare', '--owner', 'Somebody', '--name', name], world.ctx, world.machine), 'InvalidOption');
    assert.throws(() => run(['rebind', '--owner', owner], world.ctx, world.machine), /--name is required/);
  });

  test('parses pins', () => {
    assert.deepEqual(parsePin('engine / Result=15368'), ['engine / Result', 15368]);
    assert.deepEqual(parsePin('a=b=any'), ['a=b', null]);
    for (const text of ['engine', '=1', 'engine=app']) throwsCode(() => parsePin(text), 'InvalidOption');
  });
});

describe('snapshots and protection', () => {
  test('snapshotChanges ignores the main branch apply created itself', (t) => {
    const world = createWorld(t, [[emptyRepository(), []]]);
    const before = takeSnapshot(world.ctx, owner, 'Example.Empty');
    world.github.repositories.get('Example.Empty')!.main = true;
    world.github.repositories.get('Example.Empty')!.branches = ['main'];
    const now = takeSnapshot(world.ctx, owner, 'Example.Empty');
    const base: AdoptionRecord = {
      owner, name: 'Example.Empty', id: 1002, main_ruleset_id: null, previous_ruleset_ids: [], checks: [], pins: {}, reductions: [], initialise_main: true,
    };
    assert.deepEqual(snapshotChanges(before, now, base, true), []);
    assert.deepEqual(snapshotChanges(before, now, { ...base, initialise_main: false }, true), ['branch_facts']);
    assert.ok(snapshotChanges(before, now, base, false).includes('branch_facts'));
  });

  test('protectionFor lowers what a reduction names', () => {
    const before = { ...emptyProtection(), strict_required_checks: true, required_approving_review_count: 2, allowed_merge_methods: ['squash'] };
    assert.deepEqual(protectionFor(before, []), { strict_required_checks: true, required_approving_review_count: 2, allowed_merge_methods: ['squash'] });
    assert.deepEqual(protectionFor(before, [
      parseReduction('strict_required_checks=false:slow'), parseReduction('required_approving_review_count=0:solo'),
      parseReduction('allowed_merge_methods=["merge","squash","rebase"]:any'),
    ]), {});
    assert.deepEqual(protectionFor(before, [
      parseReduction('required_approving_review_count=1:one'), parseReduction('allowed_merge_methods=["rebase","squash"]:two'),
    ]), { strict_required_checks: true, required_approving_review_count: 1, allowed_merge_methods: ['squash', 'rebase'] });
  });

  test('checksFor drops a check a reduction names', () => {
    const checks = [{ context: 'a' }, { context: 'b', integration_id: 1 }];
    assert.deepEqual(checksFor(checks, [parseReduction('required_checks=a:gone')]), [{ context: 'b', integration_id: 1 }]);
  });
});
