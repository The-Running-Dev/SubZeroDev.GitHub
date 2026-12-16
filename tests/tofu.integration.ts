// Needs OpenTofu, so it runs on its own (npm run test:tofu) and is skipped where tofu is
// not installed. The github provider is mocked inside tofu test, so nothing here needs a
// token or the real state.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { findExecutable, run } from '../scripts/lib/process.ts';
import type { ProcessResult } from '../scripts/lib/process.ts';
import { createRepository } from '../scripts/new-repository.ts';
import { acceptedPlans, createGitRepository, repositoryRoot, stateHostRoot, testContext, testEnv, tofuMock } from './helpers.ts';

const tofu = findExecutable('tofu');
const skip = tofu ? false : 'tofu is not installed';
// Any 16+ characters satisfy validation; tofu test sets its own passphrase.
const env = testEnv({ TF_VAR_state_passphrase: 'test-passphrase-0123' });
const realTofu = (...args: string[]): ProcessResult => run(tofu!, [`-chdir=${repositoryRoot}`, ...args, '-no-color'], { env });

describe('OpenTofu configuration', { skip }, () => {
  let init: ProcessResult;
  before(() => { init = realTofu('init', '-input=false', '-backend=false'); });

  test('initializes', () => {
    assert.equal(init.code, 0, init.stdout + init.stderr);
  });

  test('is formatted', () => {
    const result = realTofu('fmt', '-check', '-recursive', '-diff');
    assert.equal(result.code, 0, result.stdout + result.stderr);
  });

  test('validates', () => {
    const result = realTofu('validate');
    assert.equal(result.code, 0, result.stdout + result.stderr);
  });

  test('passes tofu test (standard settings, Main ruleset, bootstrap, definitions)', () => {
    const result = realTofu('test');
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Success! \d+ passed, 0 failed/);
  });
});

describe('Definitions written by new-repository.ts, as OpenTofu reads them', { skip }, () => {
  let decoded: {
    description: string; visibility: string; topics: unknown[]; auto_init: unknown; publish: unknown;
    required_checks: { context: string; integration_id?: unknown }[];
  };

  const folder = mkdtempSync(join(tmpdir(), 'subzerodev-'));
  after(() => rmSync(folder, { recursive: true, force: true }));

  before(() => {
    const root = stateHostRoot(join(folder, 'root'));
    const local = join(folder, 'local');
    const remote = join(folder, 'remote.git');
    createGitRepository(local, { commit: true });
    createGitRepository(remote, { bare: true });
    // Private needs the organization (S8.3), so this definition is written under AbsoluteZeroDev.
    const { mock, runner } = tofuMock({ repositoryName: 'Example.Repository', cloneUrl: remote, owner: 'AbsoluteZeroDev' });
    mock.plans = acceptedPlans('Example.Repository', { withPath: true, publish: true, owner: 'AbsoluteZeroDev' });
    createRepository({
      name: 'Example.Repository',
      owner: 'AbsoluteZeroDev',
      description: "It's: a [thing] # not a comment",
      visibility: 'private',
      topics: ['TypeScript', 'yes', '123'],
      requiredChecks: ['build / Result@15368', 'lint: strict'],
      path: local,
      publish: true,
    }, testContext(root, { env: testEnv({ TF_VAR_state_passphrase: 'test-passphrase-0123', GITHUB_TOKEN: 'test-token' }), run: runner }));

    const definition = join(root, 'repositories', 'AbsoluteZeroDev', 'Example.Repository.yaml').replace(/\\/g, '/');
    const empty = join(folder, 'console');
    mkdirSync(empty);
    const result = spawnSync(tofu!, [`-chdir=${empty}`, 'console', '-no-color'], {
      input: `jsonencode(yamldecode(file("${definition}")))\n`, encoding: 'utf8', env, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    decoded = JSON.parse(JSON.parse(result.stdout.trim()) as string) as typeof decoded;
  });

  test('keeps the description verbatim', () => {
    assert.equal(decoded.description, "It's: a [thing] # not a comment");
  });

  test('keeps visibility', () => {
    assert.equal(decoded.visibility, 'private');
  });

  test('keeps topics as strings, even ones YAML would read as booleans or numbers', () => {
    assert.deepEqual(decoded.topics, ['typescript', 'yes', '123']);
  });

  test('keeps required checks and their integration_id as a number', () => {
    assert.deepEqual(decoded.required_checks, [
      { context: 'build / Result', integration_id: 15368 },
      { context: 'lint: strict' },
    ]);
  });

  test('turns auto_init off as a boolean', () => {
    assert.equal(decoded.auto_init, false);
  });

  test('turns publish on as a boolean', () => {
    assert.equal(decoded.publish, true);
  });
});

// S1.23, S2.9: a copy of the configuration with the fixture's definitions, adoption records
// and progress markers, so tofu test sees one pending and one completed adoption (gating), an
// adoption run that stopped while applying (stopped), on the state host a record whose
// progress file is gone (lost), the organization's files at their own module address
// (owners), one name in both owner folders (duplicate), or one name both preexisting and
// recorded for adoption (overlap).
describe('Adoption gating, as OpenTofu plans it (S1.23, S2.9)', { skip }, () => {
  const fixtures = join(repositoryRoot, 'tests', 'fixtures', 'adoption');
  const folder = mkdtempSync(join(tmpdir(), 'subzerodev-'));
  after(() => rmSync(folder, { recursive: true, force: true }));

  // progress keys are "<owner>/<name>". A scenario folder holds its *.tftest.hcl files, and
  // may hold repositories/ and config/ folders laid over the shared ones.
  function fixtureRoot(scenario: string, progress: Record<string, string>, name = scenario): string {
    const root = join(folder, name);
    for (const file of ['main.tf', 'artifact-policy.tf', 'outputs.tf', 'providers.tf', 'variables.tf', 'versions.tf', '.terraform.lock.hcl']) {
      cpSync(join(repositoryRoot, file), join(root, file));
    }
    for (const dir of ['modules', '.terraform']) cpSync(join(repositoryRoot, dir), join(root, dir), { recursive: true });
    for (const dir of ['repositories', 'config']) {
      cpSync(join(fixtures, dir), join(root, dir), { recursive: true });
      if (existsSync(join(fixtures, scenario, dir))) cpSync(join(fixtures, scenario, dir), join(root, dir), { recursive: true });
    }
    cpSync(join(repositoryRoot, 'config', 'artifact-policy.defaults.json'), join(root, 'config', 'artifact-policy.defaults.json'));
    if (!existsSync(join(root, 'config', 'artifact-policy.repositories.json'))) {
      cpSync(join(repositoryRoot, 'config', 'artifact-policy.repositories.json'), join(root, 'config', 'artifact-policy.repositories.json'));
    }
    mkdirSync(join(root, 'tests'));
    const tests = existsSync(join(fixtures, scenario)) ? readdirSync(join(fixtures, scenario)) : [];
    for (const file of tests.filter((entry) => entry.endsWith('.tftest.hcl'))) {
      cpSync(join(fixtures, scenario, file), join(root, 'tests', file));
    }
    // Only the state host has a state file; the plan reads no more than that it exists.
    writeFileSync(join(root, 'terraform.tfstate'), '{}\n');
    for (const [key, phase] of Object.entries(progress)) {
      const [owner, name] = key.split('/');
      mkdirSync(join(root, '.adoption', 'progress', owner), { recursive: true });
      writeFileSync(join(root, '.adoption', 'progress', owner, `${name}.json`), `${JSON.stringify({ phase })}\n`);
    }
    return root;
  }

  const complete = 'The-Running-Dev/Example.Complete';
  const pending = 'The-Running-Dev/Example.Pending';
  const orgPending = 'AbsoluteZeroDev/Example.OrgPending';
  const fixtureTofu = (root: string, ...args: string[]): ProcessResult => run(tofu!, [`-chdir=${root}`, ...args, '-no-color'], { env });

  for (const [scenario, progress] of [
    ['gating', { [complete]: 'complete', [pending]: 'prepared', [orgPending]: 'prepared' }],
    ['stopped', { [complete]: 'complete', [pending]: 'applying', [orgPending]: 'prepared' }],
    ['owners', { [complete]: 'complete', [pending]: 'prepared', [orgPending]: 'prepared' }],
  ] as const) {
    test(`passes the ${scenario} fixture`, () => {
      const root = fixtureRoot(scenario, progress);
      const init = fixtureTofu(root, 'init', '-input=false', '-backend=false');
      assert.equal(init.code, 0, init.stdout + init.stderr);
      const result = fixtureTofu(root, 'test');
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Success! \d+ passed, 0 failed/);
    });
  }

  test('refuses a policy variable at a mismatched repository ID', () => {
    const root = fixtureRoot('owners', { [complete]: 'complete', [pending]: 'prepared', [orgPending]: 'prepared' }, 'owners-wrong-id');
    const file = join(root, 'tests', 'owners.tftest.hcl');
    const source = readFileSync(file, 'utf8');
    const injected = source.replace(/repo_id\s*=\s*200\b/, 'repo_id = 999');
    assert.notEqual(source, injected);
    writeFileSync(file, injected);
    const init = fixtureTofu(root, 'init', '-input=false', '-backend=false');
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const result = fixtureTofu(root, 'test');
    assert.notEqual(result.code, 0);
    assert.match(result.stdout + result.stderr, /artifact policy binding must match the repository.s full name and numeric\s+ID/i);
  });

  // These preconditions read no variable, so OpenTofu refuses already at validate, before any
  // plan, and tofu test's expect_failures cannot catch that: validate itself is the check.
  for (const [scenario, progress, refusal] of [
    ['lost', { [pending]: 'prepared', [orgPending]: 'prepared' }, /No \.adoption\/progress file on the state host for:\s+The-Running-Dev\/Example\.Complete/],
    ['duplicate', { [complete]: 'complete', [pending]: 'prepared', [orgPending]: 'prepared' }, /A name is defined under both owners in repositories\/:\s+Example\.Managed/],
    ['overlap', { [complete]: 'complete', [pending]: 'prepared', [orgPending]: 'prepared' }, /config\/adoptions\.json lists a name as both preexisting and adopted:\s+Example\.Pending/],
  ] as const) {
    test(`refuses the ${scenario} fixture`, () => {
      const root = fixtureRoot(scenario, progress);
      const init = fixtureTofu(root, 'init', '-input=false', '-backend=false');
      assert.equal(init.code, 0, init.stdout + init.stderr);
      const result = fixtureTofu(root, 'validate');
      assert.notEqual(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, refusal);
    });
  }
});
