// adopt:record (D24, D25) against the adoption tests' in-memory GitHub, tofu and git.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkAdoption } from '../scripts/check-adoption.ts';
import { readAdoptions } from '../scripts/lib/owners.ts';
import type { AdoptionRecord, Owner } from '../scripts/lib/owners.ts';
import { acquireRunLock } from '../scripts/lib/run-lock.ts';
import { recordRepository, run } from '../scripts/record-repository.ts';
import {
  createWorld, engineRepository, mainRuleset, organization, owner, readJsonFile, repositoryAddress, rulesetAddress, testMachine, writeJson,
} from './adoption-fakes.ts';
import type { World } from './adoption-fakes.ts';
import { repositoryRoot, testRoot } from './helpers.ts';

const name = 'Example.Created';
const definition = "description: ''\nvisibility: public\nrequired_checks:\n  - context: 'build'\n  - context: 'test'\n    integration_id: 15368\n";

interface Fixture {
  stateId?: number | null;
  // The Main ruleset the state holds; null is an apply that stopped before it.
  stateRuleset?: number | null;
  output?: { owner: string; ruleset_id: string | null } | null;
  yaml?: boolean;
}

function write(world: World, path: string, text: string): void {
  mkdirSync(dirname(join(world.root, path)), { recursive: true });
  writeFileSync(join(world.root, path), text);
}

function entry(recordOwner: Owner, recordName: string): AdoptionRecord {
  return {
    owner: recordOwner, name: recordName, id: 9, main_ruleset_id: 1, previous_ruleset_ids: [], checks: [], pins: {},
    reductions: [], initialise_main: false,
  };
}

function progress(world: World, progressOwner: Owner, progressName: string, phase: string): void {
  writeJson(join(world.root, '.adoption', 'progress', progressOwner, `${progressName}.json`), { phase, at: '2026-12-01T00:00:00Z', state_serial: 1 });
}

// A creation under AbsoluteZeroDev that stopped before its record.
function setup(t: TestContext, fixture: Fixture = {}): World {
  const { stateId = 101, stateRuleset = 202, output = { owner: organization, ruleset_id: '202' }, yaml = true } = fixture;
  const world = createWorld(t, [[engineRepository({ id: 101, name, owner: organization }), [mainRuleset(202)]]]);
  // The lock's release writes the state's identity here; matching it keeps the file as it is.
  writeJson(join(world.root, '.adoption', 'host.json'), { host: world.machine.host, since: '2026-12-01T00:00:00Z', state_serial: 7, state_lineage: 'lineage' });
  if (yaml) write(world, `repositories/${organization}/${name}.yaml`, definition);
  const address = repositoryAddress(name, organization);
  const resources: Array<{ address: string; values: Record<string, number> }> = [];
  if (stateId !== null) resources.push({ address, values: { repo_id: stateId } });
  if (stateRuleset !== null) resources.push({ address: rulesetAddress(name, organization), values: { ruleset_id: stateRuleset } });
  world.tofu.queue('init', {});
  world.tofu.queue('show', {
    stdout: JSON.stringify({ values: { root_module: { child_modules: [{ address: `module.organization_repository["${name}"]`, resources }] } } }),
  });
  world.tofu.queue('output', { stdout: JSON.stringify(output === null ? {} : { [name]: output }) });
  return world;
}

const record = (world: World) => recordRepository({ owner: organization, name }, world.ctx, world.machine);

// Every file under the checkout, so a refusal can be shown to have written nothing.
function files(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((found) => found.isFile())
    .map((found) => join(found.parentPath, found.name)).sort().map((path) => [path, readFileSync(path, 'utf8')]));
}

function refuses(world: World, expected: RegExp, action: () => unknown = () => record(world)): void {
  const before = files(world.root);
  assert.throws(action, expected);
  assert.deepEqual(files(world.root), before);
}

describe('adopt:record', () => {
  test('writes the record and progress of a stopped creation (S10.2)', (t) => {
    const world = setup(t);
    writeJson(join(world.root, 'config', 'adoptions.json'),
      { preexisting: ['SubZeroDev.GitHub'], adoptions: [entry(owner, 'Aaa'), entry(owner, 'Zzz')] });
    for (const other of ['Aaa', 'Zzz']) progress(world, owner, other, 'complete');

    const returned = record(world);

    const expected: AdoptionRecord = {
      owner: organization, name, id: 101, main_ruleset_id: 202, previous_ruleset_ids: [],
      checks: [{ context: 'build' }, { context: 'test', integration_id: 15368 }], pins: {}, reductions: [], initialise_main: false,
    };
    assert.deepEqual(returned, expected);
    const adoptions = readAdoptions(world.root);
    assert.deepEqual(adoptions.adoptions.map((found) => found.name), ['Aaa', name, 'Zzz']);
    assert.deepEqual(adoptions.adoptions[1], expected);
    assert.deepEqual(adoptions.preexisting, ['SubZeroDev.GitHub']);
    const written = readJsonFile(join(world.root, '.adoption', 'progress', organization, `${name}.json`));
    assert.equal(written.phase, 'complete');
    assert.equal(written.state_serial, 7);

    // S10.8: it reads the state and GitHub, and writes to neither.
    assert.deepEqual(world.tofu.commands(), ['init', 'show', 'output']);
    assert.deepEqual(world.git.calls, []);
    assert.deepEqual(world.github.calls.filter((call) => !call.startsWith('GET ')), []);
  });

  test('leaves check:adoption with no RecordMissing or Undefined for it (S10.2)', (t) => {
    const world = setup(t);
    record(world);
    world.tofu.state.add(repositoryAddress(name, organization));
    world.tofu.planFor = () => [];
    const about = checkAdoption(world.ctx, world.machine).findings.filter((finding) => 'name' in finding && finding.name === name);
    assert.deepEqual(about.filter((finding) => finding.kind === 'RecordMissing' || finding.kind === 'Undefined'), []);
  });

  test('accepts progress already complete and rewrites it (S10.3)', (t) => {
    const world = setup(t);
    progress(world, organization, name, 'complete');
    record(world);
    assert.equal(readJsonFile(join(world.root, '.adoption', 'progress', organization, `${name}.json`)).state_serial, 7);
    assert.equal(readAdoptions(world.root).adoptions.length, 1);
  });
});

describe('adopt:record refusals from the files, before tofu or gh (S10.4)', () => {
  const cases: Array<[string, RegExp, (world: World) => void, Fixture?]> = [
    ['a pre-existing name in another case', /^AdoptionError: Managed/, (world) =>
      writeJson(join(world.root, 'config', 'adoptions.json'), { preexisting: [name.toUpperCase()], adoptions: [] })],
    ...[owner, organization].map((at): [string, RegExp, (world: World) => void] => [`a record under ${at}`, /^AdoptionError: Managed/, (world) => {
      writeJson(join(world.root, 'config', 'adoptions.json'), { preexisting: [], adoptions: [entry(at as Owner, name.toLowerCase())] });
      progress(world, at as Owner, name.toLowerCase(), 'complete');
    }]),
    ['a YAML under the other owner', /^AdoptionError: Managed/, (world) => write(world, `repositories/${owner}/${name.toLowerCase()}.yaml`, definition)],
    ['an excluded name', /^AdoptionError: Excluded/, (world) =>
      writeJson(join(world.root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner: organization, name, id: 101, baseline: {} }] })],
    ['no YAML', /^AdoptionError: NotCreated/, () => {}, { yaml: false }],
    ...['prepared', 'in_state', 'verified'].map((phase): [string, RegExp, (world: World) => void] =>
      [`progress at ${phase}`, /^AdoptionError: NotCreated/, (world) => progress(world, organization, name, phase)]),
    ['progress at applying', /^AdoptionError: AdoptionPending/, (world) => progress(world, organization, name, 'applying')],
  ];

  for (const [label, expected, arrange, fixture] of cases) {
    test(`refuses ${label}`, (t) => {
      const world = setup(t, fixture);
      arrange(world);
      refuses(world, expected);
      assert.deepEqual(world.tofu.calls, []);
      assert.deepEqual(world.github.calls, []);
    });
  }
});

describe('adopt:record proof of identity', () => {
  test('refuses a name the state does not hold, before GitHub (S10.5)', (t) => {
    const world = setup(t, { stateId: null });
    refuses(world, /^AdoptionError: NotCreated: the state holds no /);
    assert.deepEqual(world.github.calls, []);
  });

  // An apply that failed on the ruleset may or may not have written the output.
  for (const [label, output] of [['and no output entry', null], ['and an output without its id', { owner: organization, ruleset_id: null }]] as const) {
    test(`refuses a repository with no Main ruleset in the state ${label}, before GitHub`, (t) => {
      const world = setup(t, { stateRuleset: null, output });
      refuses(world, /^AdoptionError: NotCreated: the state holds no module\..*\.github_repository_ruleset\.main, so the creation apply did not finish/);
      assert.deepEqual(world.github.calls, []);
    });
  }

  const cases: Array<[string, RegExp, Fixture, ((world: World) => void)?]> = [
    ['an output naming the other owner', /IdentityMismatch: .* owner The-Running-Dev, not AbsoluteZeroDev/, { output: { owner, ruleset_id: '202' } }],
    ['no output entry', /IdentityMismatch: .* owner none, not AbsoluteZeroDev/, { output: null }],
    ['another full_name', /IdentityMismatch: AbsoluteZeroDev\/Example\.Created answers as AbsoluteZeroDev\/Renamed/, {},
      (world) => { world.github.repositories.get(name)!.full_name = `${organization}/Renamed`; }],
    ['another id', /IdentityMismatch: .* id 101 on GitHub and 5 in the state/, { stateId: 5 }],
  ];

  for (const [label, expected, fixture, arrange] of cases) {
    test(`refuses ${label} (S10.6)`, (t) => {
      const world = setup(t, fixture);
      arrange?.(world);
      refuses(world, expected);
    });
  }

  test('stops with tofu\'s message, without its output, when a state read fails', (t) => {
    const world = setup(t);
    world.tofu.results.set('show', [{ code: 1, stdout: 'secret state', stderr: 'no passphrase', found: true }]);
    refuses(world, /^AdoptionError: ApiFailed: tofu show failed with exit code 1: no passphrase$/);
  });
});

describe('adopt:record preconditions (S10.7)', () => {
  test('refuses while a live run holds the lock', (t) => {
    const world = setup(t);
    const machine = testMachine({ alive: () => true });
    const lock = acquireRunLock(world.root, 'other', machine);
    t.after(() => lock.release());
    refuses(world, /^AdoptionError: RunLocked/, () => recordRepository({ owner: organization, name }, world.ctx, machine));
  });

  test('refuses while an adoption is pending', (t) => {
    const world = setup(t);
    writeJson(join(world.root, 'config', 'adoptions.json'), { preexisting: [], adoptions: [entry(owner, 'Unfinished')] });
    refuses(world, /^AdoptionError: AdoptionPending/);
  });

  const cases: Array<[string, string[], RegExp]> = [
    ['no --owner', ['--name', name], /--owner is required/],
    ['no --name', ['--owner', organization], /--name is required/],
    ['another owner', ['--owner', 'Someone', '--name', name], /--owner must be one of/],
  ];
  for (const [label, args, expected] of cases) {
    test(`refuses ${label}`, (t) => {
      const world = setup(t);
      refuses(world, expected, () => run(args, world.ctx));
    });
  }

  test('exits non-zero from the command line, naming the option', (t) => {
    const root = testRoot(t);
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'record-repository.ts')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /--owner is required/);
    assert.equal(existsSync(join(root, '.adoption', 'run.lock')), false);
  });

  test('is the adopt:record script in package.json', () => {
    const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    assert.equal(manifest.scripts['adopt:record'], 'node scripts/record-repository.ts');
  });
});
