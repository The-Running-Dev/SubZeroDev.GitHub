// Creates a GitHub repository with the standard settings and "Main" ruleset.
//
// Writes repositories/<owner>/<name>.yaml, then plans and applies the whole
// configuration. The plan is refused if it would destroy or replace anything, unless --force
// is given. Each saved plan is also checked immediately before apply: only this repository
// and its Main ruleset may be created, then only that ruleset's enforcement may change from
// disabled to active. --force cannot bypass this guard. --target-scoped is accepted for
// callers that still pass it; the guard is always on.
//
// --owner picks The-Running-Dev (the default) or AbsoluteZeroDev (D21): the YAML folder, the
// module the guard expects, the push remote, the record and the nuget policy all follow it.
// --visibility private is refused under The-Running-Dev (PlanForbidden), before the run lock:
// the Free plan cannot keep a Main ruleset on a private repository.
//
// It runs only on the state host's primary checkout, holds .adoption/run.lock throughout
// (RunLocked while another run holds it), and refuses while any adoption is not complete
// (AdoptionPending), before any plan. A name that is pre-existing, has an adoption record or
// has a YAML under the other owner is refused (Managed), and so is an excluded one
// (Excluded), even with --force.
//
// After the creation apply it reads the repository back from GitHub, then writes progress
// `complete` and appends a full adoption record to config/adoptions.json (D22), so
// check:adoption accepts the repository and adopt:rebind can recover its Main ruleset. With
// --path both are written before main is pushed. Commit the YAML and the record together.
//
// With --path, the repository is created empty, the ruleset is applied disabled, the
// local main branch is pushed, and the ruleset is then switched to active.
//
// --publish adds `publish: true`, which creates the release environment (deployable from
// main and v* tags, with the owner as required reviewer on a public repository), and prints
// the nuget.org trusted publishing policy to add by hand: nuget.org has no API for it.
//
// Requires TF_VAR_state_passphrase (16+ characters). GITHUB_TOKEN is taken from
// `gh auth token` when it is not already set; it is passed to tofu only.
//
//   node scripts/new-repository.ts --name SubZeroDev.Thing --description 'Does a thing' --topics typescript,tooling
//   node scripts/new-repository.ts --name SubZeroDev.Thing --path ../SubZeroDev.Thing
//   node scripts/new-repository.ts --name SubZeroDev.Thing --owner AbsoluteZeroDev --visibility private

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertNoAdoptionPending, writeProgress } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { AdoptionError, fail } from './lib/errors.ts';
import { childEnvironment, githubToken, readRepository, requiredCheck } from './lib/github.ts';
import { choiceOption, listOption, parseOptions, requiredOption } from './lib/options.ts';
import { assertNonDestructivePlan, assertTargetScopedPlan } from './lib/plan-guard.ts';
import type { Phase, Plan } from './lib/plan-guard.ts';
import type { ProcessOptions } from './lib/process.ts';
import { assertNotExcluded, definitionPath, ownerOption, owners, readAdoptions, readExclusions, writeAdoptions } from './lib/owners.ts';
import type { AdoptionRecord, Owner } from './lib/owners.ts';
import { assertName } from './lib/project.ts';
import { defaultOwner, nugetPolicyLines } from './lib/publishing.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { repositoryYaml } from './lib/yaml.ts';

export interface RepositoryOptions {
  name: string;
  // The owner it is created under; The-Running-Dev when left out (D21).
  owner?: Owner;
  description?: string;
  visibility?: 'public' | 'private';
  topics?: string[];
  // "context" or "context@integration_id".
  requiredChecks?: string[];
  // An existing local repository whose main branch is pushed as the initial history.
  path?: string;
  // Show the plan and stop without applying.
  planOnly?: boolean;
  // Accepted and ignored: every saved plan is restricted to the requested creation /
  // ruleset-activation transition.
  targetScoped?: boolean;
  // Overwrite an existing YAML file and allow a plan that destroys or replaces resources.
  force?: boolean;
  // Create the release environment a publishing workflow deploys from.
  publish?: boolean;
}

// Callers such as AgentKit's /setup-project ask for this before relying on --target-scoped,
// and for owners before passing --owner.
export const capabilities = { targetScoped: true, owners };

// GitHub Free answers 403 for a ruleset on a private repository of a user account, so the
// Main ruleset would fail after the repository exists. Checked before the run lock.
export function assertVisibilityAllowed(owner: Owner, visibility: 'public' | 'private'): void {
  if (owner === 'The-Running-Dev' && visibility === 'private') {
    fail('PlanForbidden', 'a private repository under The-Running-Dev cannot have its Main ruleset on the Free plan; pass --owner AbsoluteZeroDev or --visibility public.');
  }
}

export function createRepository(options: RepositoryOptions, ctx: Context, machine: Machine = defaultMachine()): void {
  assertName(options.name);
  assertVisibilityAllowed(options.owner ?? defaultOwner, options.visibility ?? 'public');
  const lock = acquireRunLock(ctx.root, 'new-repository', machine, ctx.log);
  try {
    assertNoAdoptionPending(ctx.root);
    createRepositoryLocked(options, ctx);
  } finally {
    lock.release();
  }
}

// For a caller that already holds .adoption/run.lock and has checked for pending adoptions
// (new-project).
export function createRepositoryLocked(options: RepositoryOptions, ctx: Context): void {
  const { name, owner = defaultOwner, planOnly = false, force = false, publish = false } = options;
  assertName(name);
  assertVisibilityAllowed(owner, options.visibility ?? 'public');
  const { root } = ctx;
  // A name already listed is never created again, not even with --force (D22).
  // GitHub names ignore case, so these comparisons do too.
  const same = (other: string): boolean => other.toLowerCase() === name.toLowerCase();
  const adoptions = readAdoptions(root);
  const preexisting = adoptions.preexisting.find(same);
  if (preexisting) fail('Managed', `${preexisting} is a pre-existing repository in config/adoptions.json.`);
  const listed = adoptions.adoptions.find((record) => same(record.name));
  if (listed) fail('Managed', `${listed.name} has an adoption record under ${listed.owner} (id ${listed.id}).`);
  const exclusions = readExclusions(root);
  assertNotExcluded(exclusions, [...exclusions.keys()].find(same) ?? name);
  // I7: a name has one owner.
  for (const other of owners.filter((candidate) => candidate !== owner)) {
    if (existsSync(definitionPath(root, other, name))) fail('Managed', `${name} is defined under ${other} in repositories/${other}/${name}.yaml; a name has one owner.`);
  }
  const definition = definitionPath(root, owner, name);
  const planFile = join(root, 'new-repository.tfplan');
  let creationApplied = false;
  let recorded = false;
  let mainPushed = false;
  let applyStarted = false;

  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) {
    throw new Error('Set TF_VAR_state_passphrase (16+ characters) before running.');
  }

  // The token goes into tofu's environment only; the caller's environment is left alone.
  let token = ctx.env.GITHUB_TOKEN;
  if (!token) {
    const result = ctx.run('gh', ['auth', 'token']);
    token = result.code === 0 ? result.stdout.trim() : '';
    if (!token) throw new Error('GITHUB_TOKEN is not set and `gh auth token` failed.');
  }
  // The read after the apply uses this token; a different GH_TOKEN would stop it only then.
  const githubEnv: NodeJS.ProcessEnv = { ...ctx.env, GITHUB_TOKEN: token };
  githubToken(githubEnv);
  // The provider's owner and host come from providers.tf alone.
  const tofuEnv: NodeJS.ProcessEnv = { ...childEnvironment(ctx.env), GITHUB_TOKEN: token };

  let path: string | undefined;
  if (options.path) {
    path = resolve(options.path);
    if (!existsSync(path)) throw new Error(`${path} does not exist.`);
    if (ctx.run('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'refs/heads/main']).code !== 0) {
      throw new Error(`${path} has no local main branch to push.`);
    }
    if (ctx.run('git', ['-C', path, 'remote']).stdout.split(/\r?\n/).includes('origin')) {
      throw new Error(`${path} already has an origin remote; remove it or create the repository without --path.`);
    }
  }

  if (existsSync(definition) && !force) {
    throw new Error(`${definition} already exists. Edit it and run tofu apply, or re-run with --force to overwrite.`);
  }

  const tofu = (args: string[], processOptions: ProcessOptions = {}): string => {
    const result = ctx.run('tofu', [`-chdir=${root}`, ...args], { env: tofuEnv, ...processOptions });
    if (!result.found) throw new Error("'tofu' was not found. Install OpenTofu and make sure it is on PATH.");
    if (result.code !== 0) throw new Error(`tofu ${args[0]} failed with exit code ${result.code}.`);
    return result.stdout;
  };
  const git = (args: string[], processOptions: ProcessOptions = {}): void => {
    const result = ctx.run('git', ['-C', path!, ...args], processOptions);
    if (result.code !== 0) throw new Error(`git ${args[0]} failed with exit code ${result.code}.`);
  };

  const planAndApply = (phase: Phase): void => {
    tofu(['plan', '-input=false', `-out=${planFile}`], { stdio: 'inherit' });
    try {
      const plan = JSON.parse(tofu(['show', '-json', planFile])) as Plan;
      assertNonDestructivePlan(plan, force);
      assertTargetScopedPlan(plan, phase, name, !!path, publish, owner);
      if (planOnly) return;
      applyStarted = true;
      tofu(['apply', '-input=false', planFile], { stdio: 'inherit' });
    } finally {
      rmSync(planFile, { force: true });
    }
  };

  const yaml = repositoryYaml({
    description: options.description ?? '',
    visibility: options.visibility ?? 'public',
    topics: options.topics ?? [],
    requiredChecks: options.requiredChecks ?? [],
    pushedFromPath: !!path,
    publish,
  });

  // The record says what was created: GitHub's id, the Main ruleset from the state, and the
  // YAML's required checks (D22). Progress comes first: a progress file with no record is
  // harmless, while a record with no progress stops every plain plan.
  const recordCreated = (): CreatedOutput => {
    // Keyed by name, unique across owners; each value also names its owner.
    const outputs = JSON.parse(tofu(['output', '-json', 'repositories'])) as Record<string, CreatedOutput>;
    const output = outputs[name];
    if (output?.owner !== owner) fail('IdentityMismatch', `the repositories output gives ${name} the owner ${output?.owner ?? 'none'}, not ${owner}.`);
    const repository = readRepository({ ...ctx, env: githubEnv }, owner, name);
    const rulesetId = Number(output.ruleset_id);
    const record: AdoptionRecord = {
      owner, name, id: repository.id,
      main_ruleset_id: output.ruleset_id !== null && Number.isInteger(rulesetId) && rulesetId > 0 ? rulesetId : null,
      previous_ruleset_ids: [], checks: (options.requiredChecks ?? []).map(checkFrom), pins: {}, reductions: [], initialise_main: false,
    };
    writeProgress(ctx, owner, name, 'complete');
    const latest = readAdoptions(root);
    latest.adoptions = [...latest.adoptions, record].sort((a, b) => a.name < b.name ? -1 : 1);
    writeAdoptions(root, latest);
    recorded = true;
    ctx.log.success(`${name}: adoption record written; commit ${definition} and config/adoptions.json together.`);
    return output;
  };

  const printPublishing = (): void => {
    if (!publish || planOnly) return;
    for (const line of nugetPolicyLines(name, owner)) ctx.log.info(line);
  };

  // A plan-only run puts the definition back the way it found it.
  const previous = existsSync(definition) ? readFileSync(definition) : undefined;
  mkdirSync(dirname(definition), { recursive: true });
  writeFileSync(definition, yaml);

  try {
    tofu(['init', '-input=false'], { stdio: 'inherit' });

    if (!path) {
      planAndApply('Create');
      if (planOnly) return;
      creationApplied = true;
      recordCreated();
      printPublishing();
      return;
    }

    tofuEnv.TF_VAR_bootstrap_repositories = JSON.stringify([name]);
    try {
      planAndApply('Create');
      if (planOnly) return;
      creationApplied = true;

      const output = recordCreated();
      git(['remote', 'add', 'origin', output.http_clone_url]);
      git(['push', '-u', 'origin', 'main'], { stdio: 'inherit' });
      mainPushed = true;
    } finally {
      delete tofuEnv.TF_VAR_bootstrap_repositories;
    }

    // Ruleset back to active now that main exists.
    planAndApply('Activate');
    printPublishing();
  } catch (error) {
    if (!planOnly) {
      const progress = mainPushed
        ? 'Creation apply and main push completed; ruleset activation did not complete.'
        : creationApplied
          ? recorded ? 'Creation apply completed; main push did not complete.' : 'Creation apply completed; the adoption record was not written.'
          : applyStarted
            ? 'Creation apply did not complete and may have partially changed remote resources.'
            : 'No apply ran.';
      // An AdoptionError keeps its code, so a caller still sees IdentityMismatch or NoToken.
      const coded = error instanceof AdoptionError ? error : undefined;
      const reason = coded ? coded.message.slice(coded.code.length + 2) : (error as Error).message;
      const message = `Target-scoped setup stopped: ${reason} ${progress} Definition retained at ${definition}. Verify remote state before retrying; no rollback was attempted.`;
      throw coded ? new AdoptionError(coded.code, message) : new Error(message);
    }
    throw error;
  } finally {
    if (planOnly) {
      if (previous === undefined) rmSync(definition, { force: true });
      else writeFileSync(definition, previous);
    }
  }
}

interface CreatedOutput { owner: string; http_clone_url: string; ruleset_id: number | string | null }

// "context" or "context@integration_id", as repositoryYaml reads it: an empty id is no id.
function checkFrom(check: string) {
  const at = check.indexOf('@');
  const id = at < 0 ? '' : check.slice(at + 1);
  return requiredCheck(at < 0 ? check : check.slice(0, at), id ? Number.parseInt(id, 10) : null);
}

export const cliOptions = {
  name: { type: 'string' },
  owner: { type: 'string' },
  description: { type: 'string' },
  visibility: { type: 'string' },
  topics: { type: 'string', multiple: true },
  'required-check': { type: 'string', multiple: true },
  path: { type: 'string' },
  'plan-only': { type: 'boolean' },
  'target-scoped': { type: 'boolean' },
  force: { type: 'boolean' },
  publish: { type: 'boolean' },
  capabilities: { type: 'boolean' },
} as const;

export function run(args: string[], ctx: Context = defaultContext()): void {
  const values = parseOptions(cliOptions, args);
  if (values.capabilities) {
    writeJson(capabilities);
    return;
  }
  createRepository({
    name: requiredOption(values.name, 'name'),
    owner: ownerOption(values.owner, defaultOwner),
    description: values.description,
    visibility: choiceOption(values.visibility, 'visibility', ['public', 'private'] as const, 'public'),
    topics: listOption(values.topics),
    requiredChecks: listOption(values['required-check']),
    path: values.path,
    planOnly: values['plan-only'],
    targetScoped: values['target-scoped'],
    force: values.force,
    publish: values.publish,
  }, ctx);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
