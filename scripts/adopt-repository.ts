// Brings an existing repository under OpenTofu (design/10-design.md, design/20-contract.md).
//
//   adopt:prepare -- --owner <The-Running-Dev|AbsoluteZeroDev> --name <repo>... [--pin <check>=<app id>|any]
//                    [--reduce <field>=<value>:<reason>] [--refresh]
//     On a branch: reads the repository and its protection into .adoption/snapshots/, writes
//     repositories/<owner>/<repo>.yaml and the record in config/adoptions.json, and checks the import
//     plan. Changes nothing on GitHub or in the state.
//   adopt:apply [--owner <owner> --name <repo>]
//     From origin/main, for every record not yet complete: compares GitHub with the snapshot,
//     imports, verifies the Main ruleset, and only then removes classic protection on main.
//     A stopped run is finished by running it again. With --owner and --name it does this for
//     that one record only, and refuses while another repository's apply is stopped.
//   adopt:rebind -- --owner <owner> --name <repo>
//     Records the new id of a Main ruleset that was deleted and recreated outside tofu.
//   adopt:takeover -- --from <old host>|none
//     Makes this host the state host, at a terminal.
//
// Requires TF_VAR_state_passphrase (16+ characters) and GITHUB_TOKEN.

import { existsSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { fail } from './lib/errors.ts';
import {
  assertAccess, assertProviderEnvironment, childEnvironment, githubToken, initialiseMain, normalise, observeChecks,
  readBranchFacts, readClassicProtection, readMainRuleset, readRepository, readRuleset, readRulesForBranch,
  removeClassicProtection, rulesetExists, unionChecks,
} from './lib/github.ts';
import type { BranchFacts, BranchRule, ClassicProtection, InitResult, Observation, RemoveResult, RepositoryState, RequiredCheck, Ruleset } from './lib/github.ts';
import {
  assertNotExcluded, definitionPath, jsonText, legacyTemplates, moduleAddress, owners, readAdoptions, readExclusions, writeAdoptions, writeFileAtomic,
} from './lib/owners.ts';
import type { AdoptionRecord, Exclusion, Owner } from './lib/owners.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { assertAdoptionPlan, judgeMainRules, readMainState } from './lib/plan-guard.ts';
import type { MainState, Plan, PlanBaseline, VerifyResult } from './lib/plan-guard.ts';
import type { ProcessOptions } from './lib/process.ts';
import { assertName } from './lib/project.ts';
import {
  canonical, compareProtection, effectiveProtection, keptStricter, mergeMethods, parseReduction, standardRules, unlisted,
} from './lib/protection.ts';
import type { EffectiveProtection, Reduction, RepositoryProtection } from './lib/protection.ts';
import { acquireRunLock, defaultMachine, takeOver } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';
import { adoptionYaml } from './lib/yaml.ts';

// At most this many records may be incomplete at once (prepared and not yet adopted).
export const pendingLimit = 10;
const recentPullRequests = 3;

export interface Snapshot {
  taken_at: string;
  repository: RepositoryState;
  branch_facts: BranchFacts;
  settings: unknown;
  main_ruleset: Ruleset | null;
  rules_for_main: BranchRule[];
  other_rulesets: Ruleset[];
  classic_protection: ClassicProtection | null;
  effective_protection: EffectiveProtection;
}

// prepared: adopt:prepare ran on the state host; the plan gating (main.tf) needs a progress
// file for every record there, so a lost file stops plans instead of archiving a repository.
export type Phase = 'prepared' | 'applying' | 'in_state' | 'verified' | 'complete';
export interface Progress { phase: Phase; at: string; state_serial: number | null }
const phases: readonly Phase[] = ['prepared', 'applying', 'in_state', 'verified', 'complete'];

export interface PrepareOptions { owner: Owner; names: string[]; pins?: Record<string, number | null>; reduce?: Reduction[]; refresh?: boolean }
export interface PrepareReport {
  name: string; result: 'Prepared' | 'AlreadyPrepared' | 'Completed' | 'Refreshed' | 'Amended';
  checks: RequiredCheck[]; protection: RepositoryProtection; reductions: Reduction[];
  observations: Observation[]; retained: Array<{ id: number; name: string; source: string }>; initialiseMain: boolean;
}
export interface ApplyReport {
  name: string; result: 'Adopted' | 'AlreadyAdopted' | 'BaselineChanged' | 'VerifyFailed';
  changed?: string[]; initialised: InitResult | 'NotNeeded'; verify?: VerifyResult; classic?: RemoveResult | 'None' | 'Kept';
}

// --- files under .adoption/ --------------------------------------------------------------

export function snapshotPath(root: string, owner: Owner, name: string): string {
  return join(root, '.adoption', 'snapshots', owner, `${name}.json`);
}

export function progressPath(root: string, owner: Owner, name: string): string {
  return join(root, '.adoption', 'progress', owner, `${name}.json`);
}

function readJson<T>(path: string): T | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null;
}

export function readProgress(root: string, owner: Owner, name: string): Progress | null {
  return readJson<Progress>(progressPath(root, owner, name));
}

// The repositories whose apply stopped while it was importing: state may hold them already.
function stoppedApplies(root: string): string[] {
  return owners.flatMap((owner) => {
    const dir = join(root, '.adoption', 'progress', owner);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => file.endsWith('.json') && readJson<Progress>(join(dir, file))?.phase === 'applying')
      .map((file) => `${owner}/${file.slice(0, -'.json'.length)}`);
  });
}

// new-repository and new-project plan the whole configuration, so they wait until every
// adoption is complete and none is half applied (AdoptionPending).
export function assertNoAdoptionPending(root: string): void {
  const pending = readAdoptions(root).adoptions
    .filter((record) => readProgress(root, record.owner, record.name)?.phase !== 'complete')
    .map((record) => `${record.owner}/${record.name}`);
  pending.push(...stoppedApplies(root));
  const names = [...new Set(pending)];
  if (names.length) fail('AdoptionPending', `adoptions not complete: ${names.join(', ')}; finish each with adopt:apply --owner <owner> --name <name>, authorized on its own.`);
}

function stateSerial(root: string): number | null {
  return readJson<{ serial?: number }>(join(root, 'terraform.tfstate'))?.serial ?? null;
}

// new-repository also writes `complete` for a repository it created (D22).
export function writeProgress(ctx: Context, owner: Owner, name: string, phase: Phase): void {
  const progress: Progress = { phase, at: new Date().toISOString(), state_serial: stateSerial(ctx.root) };
  writeFileAtomic(progressPath(ctx.root, owner, name), jsonText(progress));
}

function atLeast(progress: Progress | null, phase: Phase): boolean {
  return !!progress && phases.indexOf(progress.phase) >= phases.indexOf(phase);
}

// A run stopped inside writeFileAtomic leaves <file>.adopt-tmp; the next run deletes it.
export function removeLeftovers(root: string, log: Context['log']): void {
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      if (statSync(path).isDirectory()) walk(path);
      else if (file.endsWith('.adopt-tmp')) {
        rmSync(path);
        log.warn(`Deleted ${path}, left by a stopped run.`);
      }
    }
  };
  for (const dir of ['.adoption', 'repositories', 'config']) walk(join(root, dir));
}

// --- what GitHub holds ---------------------------------------------------------------------

export function takeSnapshot(ctx: Context, owner: Owner, name: string): Snapshot {
  const { settings, ...repository } = readRepository(ctx, owner, name);
  const facts = readBranchFacts(ctx, owner, name);
  const mainRuleset = readMainRuleset(ctx, owner, name);
  const rules = readRulesForBranch(ctx, owner, name, 'main');
  const otherIds = [...new Set(rules.map((rule) => rule.ruleset_id))].filter((id) => id !== mainRuleset?.id);
  const others = otherIds.map((id) => readRuleset(ctx, owner, name, id));
  // A branchless repository has no main to protect; GitHub answers "Branch not found".
  const classic = facts.kind === 'HasMain' ? readClassicProtection(ctx, owner, name, 'main') : null;
  return {
    taken_at: new Date().toISOString(), repository, branch_facts: facts, settings, main_ruleset: mainRuleset,
    rules_for_main: rules, other_rulesets: others, classic_protection: classic,
    effective_protection: effectiveProtection(classic, rules, [...(mainRuleset ? [mainRuleset] : []), ...others]),
  };
}

function stable(value: unknown): string {
  return canonical(normalise(value));
}

// The fields of two snapshots that differ. Before anything was applied every field counts;
// once an apply started, only what tofu does not change: the branch, the default branch,
// classic protection and the rulesets other than Main. A branch adopt:apply created itself
// is not a change; before an apply started, any new branch was made by someone else.
export function snapshotChanges(before: Snapshot, now: Snapshot, record: AdoptionRecord, applied: boolean): string[] {
  const initialised = applied && record.initialise_main && before.branch_facts.kind === 'Branchless' && now.branch_facts.kind === 'HasMain';
  const fields: Array<[string, unknown, unknown]> = [
    ['branch_facts', initialised ? null : before.branch_facts, initialised ? null : now.branch_facts],
    ['default_branch', before.repository.default_branch_name, now.repository.default_branch_name],
    ['classic_protection', before.classic_protection, now.classic_protection],
    ['other_rulesets', before.other_rulesets, now.other_rulesets],
  ];
  if (!applied) {
    const { default_branch_name: _before, ...beforeRepository } = before.repository;
    const { default_branch_name: _now, ...nowRepository } = now.repository;
    fields.push(
      ['repository', beforeRepository, nowRepository],
      ['settings', before.settings, now.settings],
      ['main_ruleset', before.main_ruleset, now.main_ruleset],
      ['rules_for_main', before.rules_for_main, now.rules_for_main],
    );
  }
  return fields.filter(([, a, b]) => stable(a) !== stable(b)).map(([field]) => field);
}

// D8: the YAML keeps what is stricter than the standard; a reduction lowers it on purpose.
export function protectionFor(before: EffectiveProtection, reductions: readonly Reduction[]): RepositoryProtection {
  const protection = keptStricter(before);
  for (const reduction of reductions) {
    if (reduction.field === 'strict_required_checks' && reduction.after === false) delete protection.strict_required_checks;
    if (reduction.field === 'required_approving_review_count') {
      if (Number(reduction.after) > 0) protection.required_approving_review_count = Number(reduction.after);
      else delete protection.required_approving_review_count;
    }
    if (reduction.field === 'allowed_merge_methods' && Array.isArray(reduction.after)) {
      const methods = mergeMethods.filter((method) => (reduction.after as string[]).includes(method));
      if (methods.length < mergeMethods.length) protection.allowed_merge_methods = methods;
      else delete protection.allowed_merge_methods;
    }
  }
  return protection;
}

export function checksFor(checks: RequiredCheck[], reductions: readonly Reduction[]): RequiredCheck[] {
  return checks.filter((check) => !reductions.some((reduction) => reduction.field === 'required_checks' && reduction.after === check.context));
}

// The protection main will have once Main carries the definition and classic is gone.
// The rules on main that tofu leaves alone: every rule not from the Main ruleset.
function baselineOf(snapshot: Snapshot): PlanBaseline {
  const kept = snapshot.rules_for_main.filter((rule) => rule.ruleset_id !== snapshot.main_ruleset?.id);
  return { protection: snapshot.effective_protection, kept, others: snapshot.other_rulesets };
}

function plannedProtection(snapshot: Snapshot, checks: RequiredCheck[], protection: RepositoryProtection): EffectiveProtection {
  const planned = { id: -1, bypass_actors: [] } as unknown as Ruleset;
  const { kept, others } = baselineOf(snapshot);
  return effectiveProtection(null, [...standardRules(-1, checks, protection), ...kept], [planned, ...others]);
}

// --- shared steps ----------------------------------------------------------------------------

interface Session { token: string; exclusions: ReadonlyMap<string, Exclusion> }

// Checked in this order, before any file or lock is touched: the provider's environment, the
// token, the exclusions, the passphrase.
function begin(ctx: Context, names: readonly string[]): Session {
  assertProviderEnvironment(ctx.env);
  const token = githubToken(ctx.env);
  const exclusions = readExclusions(ctx.root);
  for (const name of names) assertNotExcluded(exclusions, name);
  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) fail('InvalidOption', 'set TF_VAR_state_passphrase (16+ characters) before running.');
  return { token, exclusions };
}

function assertNotExcludedById(exclusions: ReadonlyMap<string, Exclusion>, repository: RepositoryState): void {
  const entry = [...exclusions.values()].find((exclusion) => exclusion.id === repository.id);
  if (entry) fail('Excluded', `${repository.full_name} is ${entry.name} (id ${entry.id}), which config/adoption-exclusions.json excludes.`);
}

export type Tofu = (args: string[], adopt: readonly string[], options?: ProcessOptions) => { code: number; stdout: string; stderr: string };

export function tofuRunner(ctx: Context, token: string): Tofu {
  return (args, adopt, options = {}) => {
    // var.adopt goes in the environment, so no shell or Windows quoting touches the list.
    const env = { ...childEnvironment(ctx.env), GITHUB_TOKEN: token, TF_VAR_adopt: JSON.stringify(adopt) };
    const result = ctx.run('tofu', [`-chdir=${ctx.root}`, ...args], { env, ...options });
    if (!result.found) fail('ApiFailed', "'tofu' was not found. Install OpenTofu and make sure it is on PATH.");
    return result;
  };
}

function checked(result: { code: number; stdout: string; stderr: string }, what: string, code: 'PlanRefused' | 'ApplyFailed' | 'StateLocked'): string {
  if (result.code !== 0) fail(code, `tofu ${what} failed with exit code ${result.code}: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

export function stateAddresses(tofu: Tofu): Set<string> {
  return new Set(checked(tofu(['state', 'list'], []), 'state list', 'StateLocked').split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
}

// Plans with var.adopt, shows the saved plan, and refuses it unless it is the adoption the
// records describe; apply then runs that saved plan.
function planAdoption(ctx: Context, tofu: Tofu, records: AdoptionRecord[], before: ReadonlyMap<string, PlanBaseline>, apply: boolean): void {
  const names = records.map((record) => record.name);
  const planFile = join(ctx.root, 'adopt-repository.tfplan');
  try {
    ctx.log.info(checked(tofu(['plan', '-input=false', '-no-color', `-out=${planFile}`], names), 'plan', 'PlanRefused'));
    const plan = JSON.parse(checked(tofu(['show', '-json', planFile], names), 'show', 'PlanRefused')) as Plan;
    assertAdoptionPlan(plan, records, before);
    if (!apply) return;
    const result = tofu(['apply', '-input=false', '-no-color', planFile], names);
    if (result.code !== 0 && /stale/i.test(result.stderr + result.stdout)) fail('PlanStale', `the saved plan for ${names.join(', ')} went stale.`);
    ctx.log.info(checked(result, 'apply', 'ApplyFailed'));
  } finally {
    rmSync(planFile, { force: true });
  }
}

// --- adopt:prepare ---------------------------------------------------------------------------

export function prepareAdoption(options: PrepareOptions, ctx: Context, machine: Machine = defaultMachine()): PrepareReport[] {
  const { owner, names } = options;
  for (const name of names) assertName(name);
  if (!names.length) fail('InvalidOption', 'name at least one repository with --name.');
  const session = begin(ctx, names);
  const adoptions = readAdoptions(ctx.root);
  for (const name of names) {
    if (adoptions.preexisting.includes(name)) fail('Managed', `${name} was managed before adoption began (config/adoptions.json preexisting).`);
    for (const other of owners.filter((candidate) => candidate !== owner)) {
      if (existsSync(definitionPath(ctx.root, other, name))) fail('Managed', `${name} is already defined under ${other} in repositories/${other}/; one name has one owner.`);
    }
  }
  const lock = acquireRunLock(ctx.root, 'adopt:prepare', machine, ctx.log);
  try {
    removeLeftovers(ctx.root, ctx.log);
    const incomplete = adoptions.adoptions.filter((record) => readProgress(ctx.root, record.owner, record.name)?.phase !== 'complete').map((record) => record.name);
    const pending = new Set([...incomplete, ...names]);
    if (pending.size > pendingLimit) fail('TooManyPending', `${pending.size} adoptions would be incomplete; finish some with adopt:apply first (limit ${pendingLimit}).`);
    assertAccess(ctx, owner);
    const tofu = tofuRunner(ctx, session.token);
    const inState = stateAddresses(tofu);
    const reports: PrepareReport[] = [];
    const before = new Map<string, PlanBaseline>();
    for (const name of names) {
      const report = prepareOne(ctx, options, name, session, inState);
      before.set(name, report.before);
      reports.push(report.report);
    }
    const records = readAdoptions(ctx.root).adoptions.filter((record) => names.includes(record.name));
    const unapplied = records.filter((record) => !atLeast(readProgress(ctx.root, owner, record.name), 'in_state'));
    if (unapplied.length) planAdoption(ctx, tofu, unapplied, before, false);
    return reports;
  } finally {
    lock.release();
  }
}

function prepareOne(ctx: Context, options: PrepareOptions, name: string, session: Session, inState: ReadonlySet<string>): { report: PrepareReport; before: PlanBaseline } {
  const { owner, refresh = false } = options;
  const { root } = ctx;
  const adoptions = readAdoptions(root);
  const existing = adoptions.adoptions.find((record) => record.owner === owner && record.name === name);
  const progress = readProgress(root, owner, name);
  const applied = atLeast(progress, 'in_state');
  if (!existing && inState.has(`${moduleAddress(owner, name)}.github_repository.this`)) {
    fail('Managed', `${name} is already in the state without an adoption record.`);
  }
  if (applied && !refresh) fail('Managed', `${name} is already adopted (progress ${progress!.phase}); use --refresh to amend its record.`);
  if (existing && !progress && inState.has(`${moduleAddress(owner, name)}.github_repository.this`)) {
    fail('Managed', `${name} is in the state but has no .adoption/progress file; restore it from Dropbox version history.`);
  }

  const snapshot = takeSnapshot(ctx, owner, name);
  const { repository } = snapshot;
  if (owner === legacyTemplates.owner && name.toLowerCase() === legacyTemplates.name.toLowerCase() && repository.id !== legacyTemplates.id) {
    fail('IdentityMismatch', `${repository.full_name} has id ${repository.id}; the legacy template repository has id ${legacyTemplates.id}.`);
  }
  assertNotExcludedById(session.exclusions, repository);
  if (!repository.admin) fail('NoAdmin', `GITHUB_TOKEN has no admin rights on ${repository.full_name}.`);
  if (existing && existing.id !== repository.id) fail('IdentityMismatch', `${repository.full_name} has id ${repository.id}; its record says ${existing.id}.`);
  const facts = snapshot.branch_facts;
  if (facts.kind === 'MainMissing') fail('DefaultBranchNotMain', `${repository.full_name} has branches ${facts.branches.join(', ')} and no main.`);
  if (repository.default_branch_name !== 'main') fail('DefaultBranchNotMain', `${repository.full_name}'s default branch is ${repository.default_branch_name}.`);

  const pins = { ...existing?.pins, ...options.pins };
  const reductions = options.reduce ?? existing?.reductions ?? [];
  const before = snapshot.effective_protection;
  const checks = checksFor(unionChecks(snapshot.main_ruleset?.checks ?? [], snapshot.classic_protection?.checks ?? [], pins), reductions);
  const protection = protectionFor(before, reductions);
  const weaker = unlisted(compareProtection(before, plannedProtection(snapshot, checks, protection)), reductions);
  if (weaker.length) {
    fail('ReductionNotApproved', `adopting ${name} would weaken ${weaker.map((entry) => `${entry.field} (${canonical(entry.before)} -> ${canonical(entry.after)})`).join(', ')}; approve each with --reduce <field>=<value>:<reason>.`);
  }

  const record: AdoptionRecord = {
    owner, name, id: repository.id, main_ruleset_id: snapshot.main_ruleset?.id ?? null,
    previous_ruleset_ids: existing?.previous_ruleset_ids ?? [], checks, pins, reductions,
    initialise_main: facts.kind === 'Branchless',
  };
  // Amending an adopted record only adds: the old Main id moves to previous_ruleset_ids.
  if (applied && existing) {
    if (existing.main_ruleset_id !== null && existing.main_ruleset_id !== record.main_ruleset_id) {
      record.previous_ruleset_ids = [...existing.previous_ruleset_ids, existing.main_ruleset_id];
    }
    record.reductions = [...existing.reductions, ...reductions.filter((reduction) => !existing.reductions.some((old) => canonical(old) === canonical(reduction)))];
    record.initialise_main = existing.initialise_main;
  }
  const yaml = adoptionYaml({
    description: repository.description, homepage_url: repository.homepage_url, visibility: repository.visibility,
    topics: repository.topics, required_checks: checks, protection,
  });

  const yamlPath = definitionPath(root, owner, name);
  const snapPath = snapshotPath(root, owner, name);
  const oldYaml = existsSync(yamlPath) ? readFileSync(yamlPath, 'utf8') : null;
  const oldSnapshot = readJson<Snapshot>(snapPath);
  const sameYaml = oldYaml === yaml;
  const sameRecord = !!existing && canonical(existing) === canonical(record);
  const sameSnapshot = !!oldSnapshot && snapshotChanges(oldSnapshot, snapshot, record, false).length === 0;

  let result: PrepareReport['result'];
  if (refresh) {
    result = applied ? 'Amended' : 'Refreshed';
  } else {
    if (oldYaml !== null && !sameYaml) fail('DefinitionDiffers', `${yamlPath} differs from what GitHub holds now; re-run with --refresh to rewrite it.`);
    if (existing && !sameRecord) fail('DefinitionDiffers', `the record for ${name} in config/adoptions.json differs from what GitHub holds now; re-run with --refresh.`);
    if (oldSnapshot && !sameSnapshot) {
      fail('DefinitionDiffers', `${snapPath} differs from what GitHub holds now (${snapshotChanges(oldSnapshot, snapshot, record, false).join(', ')}); re-run with --refresh.`);
    }
    result = sameYaml && sameRecord && sameSnapshot ? 'AlreadyPrepared' : oldYaml !== null || existing || oldSnapshot ? 'Completed' : 'Prepared';
  }

  // Snapshot, then YAML, then record, each atomic: a stopped run leaves a prefix of the three.
  if (refresh || !sameSnapshot) writeFileAtomic(snapPath, jsonText(snapshot));
  if (refresh || !sameYaml) writeFileAtomic(yamlPath, yaml);
  if (refresh || !sameRecord) {
    const latest = readAdoptions(root);
    latest.adoptions = [...latest.adoptions.filter((entry) => !(entry.owner === owner && entry.name === name)), record]
      .sort((a, b) => a.name < b.name ? -1 : 1);
    writeAdoptions(root, latest);
  }
  if (!progress) writeProgress(ctx, owner, name, 'prepared');

  const observations = observeChecks(ctx, owner, name, checks, recentPullRequests);
  ctx.log.success(`${name}: ${result}.`);
  return {
    before: baselineOf(snapshot),
    report: {
      name, result, checks, protection, reductions: record.reductions, observations,
      retained: snapshot.other_rulesets.map((ruleset) => ({ id: ruleset.id, name: ruleset.name, source: ruleset.source })),
      initialiseMain: record.initialise_main,
    },
  };
}

// --- adopt:apply -----------------------------------------------------------------------------

// I8: apply runs only from a clean checkout of origin/main, so what it applies was reviewed.
export function assertOnMain(ctx: Context): string {
  const git = (args: string[]) => ctx.run('git', ['-C', ctx.root, ...args], { env: childEnvironment(ctx.env) });
  if (git(['fetch', '--quiet', 'origin', 'main']).code !== 0) fail('NotOnMain', 'git fetch origin main failed.');
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const origin = git(['rev-parse', 'origin/main']).stdout.trim();
  if (!head || head !== origin) fail('NotOnMain', `HEAD is ${head || 'unknown'}, not origin/main (${origin || 'unknown'}); merge the adoption pull request and run from main.`);
  if (git(['status', '--porcelain', '--untracked-files=no']).stdout.trim()) fail('NotOnMain', 'the checkout has uncommitted changes to tracked files.');
  // Variable files are ignored by git but override what adopt:apply passes in var.adopt.
  const variableFiles = readdirSync(ctx.root).filter((file) => /^terraform\.tfvars(\.json)?$|\.auto\.tfvars(\.json)?$/.test(file));
  if (variableFiles.length) fail('NotOnMain', `move ${variableFiles.join(', ')} out of the checkout; it can override what adopt:apply passes.`);
  return head;
}

function compareMainState(verified: MainState, now: MainState): string[] {
  const fields: Array<[string, unknown, unknown]> = [
    ['main_ruleset', verified.ruleset, now.ruleset],
    ['rules_for_main', verified.rules, now.rules],
    ['rulesets', verified.rulesets, now.rulesets],
    ['default_branch', verified.default_branch_name, now.default_branch_name],
  ];
  return fields.filter(([, a, b]) => stable(a) !== stable(b)).map(([field]) => field);
}

function rulesetIdFromState(tofu: Tofu, name: string): number {
  const outputs = JSON.parse(checked(tofu(['output', '-json', 'repositories'], []), 'output', 'ApplyFailed')) as Record<string, { ruleset_id: number | string }>;
  const id = Number(outputs[name]?.ruleset_id);
  if (!Number.isInteger(id) || id <= 0) fail('VerifyFailed', `tofu output has no Main ruleset id for ${name}.`);
  return id;
}

// The one record a targeted apply is authorized to act on, matched by exact owner and name.
export interface ApplyTarget { owner: Owner; name: string }

// Refuses before anything is touched: a target without a record, and another repository
// whose stopped apply would have to be finished first, which this run was not asked to do.
function targetRecord(root: string, records: AdoptionRecord[], { owner, name }: ApplyTarget): AdoptionRecord {
  const record = records.find((entry) => entry.owner === owner && entry.name === name);
  if (!record) fail('InvalidOption', `${owner}/${name} has no adoption record.`);
  if (readProgress(root, owner, name)?.phase === 'complete') return record;
  const others = stoppedApplies(root).filter((other) => other !== `${owner}/${name}`);
  if (others.length) {
    fail('AdoptionPending', `${others.join(', ')} stopped while applying and needs its own authorization; finish it with adopt:apply --owner <owner> --name <name> before ${owner}/${name}.`);
  }
  return record;
}

export function applyAdoptions(ctx: Context, machine: Machine = defaultMachine(), target?: ApplyTarget): ApplyReport[] {
  if (target) assertName(target.name);
  const session = begin(ctx, target ? [target.name] : []);
  const lock = acquireRunLock(ctx.root, 'adopt:apply', machine, ctx.log);
  try {
    assertOnMain(ctx);
    const records = readAdoptions(ctx.root).adoptions;
    const selected = target ? [targetRecord(ctx.root, records, target)] : records;
    removeLeftovers(ctx.root, ctx.log);
    const tofu = tofuRunner(ctx, session.token);
    const reports: ApplyReport[] = [];
    // A run cut short while applying may have left its repository in state. Every other
    // record's plan leaves it out and so plans to destroy it, which the guard refuses; it
    // goes first.
    const stopped = (record: AdoptionRecord) => readProgress(ctx.root, record.owner, record.name)?.phase === 'applying';
    for (const record of [...selected.filter(stopped), ...selected.filter((record) => !stopped(record))]) {
      reports.push(applyOne(ctx, record, session, tofu));
    }
    return reports;
  } finally {
    lock.release();
  }
}

function applyOne(ctx: Context, record: AdoptionRecord, session: Session, tofu: Tofu): ApplyReport {
  const { owner, name } = record;
  const progress = readProgress(ctx.root, owner, name);
  if (progress?.phase === 'complete') {
    ctx.log.info(`${name}: already adopted.`);
    return { name, result: 'AlreadyAdopted', initialised: 'NotNeeded' };
  }
  assertNotExcluded(session.exclusions, name);
  const snapshot = readJson<Snapshot>(snapshotPath(ctx.root, owner, name));
  if (!snapshot) {
    ctx.log.warn(`${name}: no snapshot in .adoption/snapshots; run adopt:prepare --refresh on this host.`);
    return { name, result: 'BaselineChanged', changed: ['snapshot missing'], initialised: 'NotNeeded', classic: 'Kept' };
  }

  // Step 2: GitHub now against the snapshot the pull request was reviewed with.
  const now = takeSnapshot(ctx, owner, name);
  assertNotExcludedById(session.exclusions, now.repository);
  if (now.repository.id !== record.id) fail('IdentityMismatch', `${now.repository.full_name} has id ${now.repository.id}; its record says ${record.id}.`);
  // A run that stopped right after removing classic protection left progress at verified.
  const removed = progress?.phase === 'verified' && snapshot.classic_protection !== null && now.classic_protection === null;
  if (removed) ctx.log.info(`${name}: classic protection is already gone; the last run removed it after verifying Main.`);
  const changed = snapshotChanges(removed ? { ...snapshot, classic_protection: null } : snapshot, now, record, atLeast(progress, 'applying'));
  if (changed.length) {
    ctx.log.warn(`${name}: GitHub changed since prepare (${changed.join(', ')}); nothing applied and classic protection kept. Re-run adopt:prepare --refresh.`);
    return { name, result: 'BaselineChanged', changed, initialised: 'NotNeeded', classic: 'Kept' };
  }
  const before = new Map([[name, baselineOf(snapshot)]]);

  // Steps 3 and 4: the first commit, then the import.
  let initialised: InitResult | 'NotNeeded' = 'NotNeeded';
  if (!atLeast(progress, 'in_state')) {
    // applying before the first commit, so a later run knows that main is its own.
    writeProgress(ctx, owner, name, 'applying');
    if (record.initialise_main && now.branch_facts.kind === 'Branchless') initialised = initialiseMain(ctx, owner, name);
    try {
      planAdoption(ctx, tofu, [record], before, true);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('PlanStale'))) throw error;
      ctx.log.warn(`${name}: the saved plan went stale; planning once more.`);
      planAdoption(ctx, tofu, [record], before, true);
    }
    writeProgress(ctx, owner, name, 'in_state');
  }

  // Step 5: verify, every run, until complete.
  const rulesetId = rulesetIdFromState(tofu, name);
  if (record.main_ruleset_id !== null && record.main_ruleset_id !== rulesetId) {
    fail('VerifyFailed', `${name}: the state holds Main ruleset ${rulesetId}, not the recorded ${record.main_ruleset_id}; run adopt:rebind.`);
  }
  const expected = { checks: record.checks, protection: protectionFor(snapshot.effective_protection, record.reductions) };
  const verifiedState = readMainState(ctx, owner, name, rulesetId);
  const verify = judgeMainRules(verifiedState, expected, snapshot.effective_protection, record.reductions);
  if (verify.kind !== 'Verified') {
    ctx.log.warn(`${name}: Main does not yet protect main (${verify.reasons.join('; ')}); classic protection kept.`);
    return { name, result: 'VerifyFailed', initialised, verify, classic: 'Kept' };
  }
  writeProgress(ctx, owner, name, 'verified');

  // Step 6: re-read just before the delete; any change since step 2 or verify stops it.
  const classicNow = now.branch_facts.kind === 'HasMain' || initialised === 'Initialised'
    ? readClassicProtection(ctx, owner, name, 'main') : null;
  const stateNow = readMainState(ctx, owner, name, rulesetId);
  const moved = [
    ...(stable(classicNow) === stable(now.classic_protection) ? [] : ['classic_protection']),
    ...compareMainState(verifiedState, stateNow),
  ];
  if (moved.length) {
    ctx.log.warn(`${name}: changed between verify and the classic removal (${moved.join(', ')}); classic protection kept. Re-run adopt:apply.`);
    return { name, result: 'BaselineChanged', changed: moved, initialised, verify, classic: 'Kept' };
  }
  let classic: RemoveResult | 'None' = 'None';
  if (classicNow) {
    classic = removeClassicProtection(ctx, owner, name, 'main');
    ctx.log.info(`${name}: removed classic protection: ${JSON.stringify(classicNow.raw)}`);
  }
  writeProgress(ctx, owner, name, 'complete');
  ctx.log.success(`${name}: adopted; Main ruleset ${rulesetId} protects main.`);
  return { name, result: 'Adopted', initialised, verify, classic };
}

// --- adopt:rebind ----------------------------------------------------------------------------

export function rebindAdoption(owner: Owner, name: string, ctx: Context, machine: Machine = defaultMachine()): { old: number | null; current: number | null } {
  assertName(name);
  const session = begin(ctx, [name]);
  const lock = acquireRunLock(ctx.root, 'adopt:rebind', machine, ctx.log);
  try {
    const adoptions = readAdoptions(ctx.root);
    const record = adoptions.adoptions.find((entry) => entry.owner === owner && entry.name === name);
    if (!record) fail('InvalidOption', `${name} has no adoption record.`);
    if (readProgress(ctx.root, owner, name)?.phase !== 'complete') fail('InvalidOption', `${name} is not adopted yet; run adopt:apply.`);
    const repository = readRepository(ctx, owner, name);
    if (repository.id !== record.id) fail('IdentityMismatch', `${repository.full_name} has id ${repository.id}; its record says ${record.id}.`);
    const tofu = tofuRunner(ctx, session.token);
    const address = `${moduleAddress(owner, name)}.github_repository_ruleset.main`;
    // apply never changes a record, so a Main that apply created is known only to the state.
    const stateId = stateAddresses(tofu).has(address) ? forgetDeletedRuleset(ctx, tofu, owner, name, address) : null;
    const current = readMainRuleset(ctx, owner, name)?.id ?? null;
    const old = record.main_ruleset_id ?? stateId;
    if (old !== null) record.previous_ruleset_ids = [...record.previous_ruleset_ids, old];
    record.main_ruleset_id = current;
    // The first adoption removed classic protection; the snapshot takes what main has now, so
    // apply does not read its own removal as a change. The baseline protection stays.
    // A repository new-repository created has no snapshot; rebind takes one now, so the
    // apply that follows has a baseline to compare against (D22).
    const snapshot = readJson<Snapshot>(snapshotPath(ctx.root, owner, name));
    if (snapshot) {
      snapshot.classic_protection = readClassicProtection(ctx, owner, name, 'main');
      writeFileAtomic(snapshotPath(ctx.root, owner, name), jsonText(snapshot));
    } else {
      writeFileAtomic(snapshotPath(ctx.root, owner, name), jsonText(takeSnapshot(ctx, owner, name)));
    }
    writeAdoptions(ctx.root, adoptions);
    writeProgress(ctx, owner, name, 'applying');
    ctx.log.success(`${name}: Main ruleset ${old ?? 'none'} -> ${current ?? 'none (apply creates one)'}; merge the record and run adopt:apply.`);
    return { old, current };
  } finally {
    lock.release();
  }
}

// A plan refreshes in memory only, so a Main ruleset deleted on GitHub stays in the state
// until something writes the state (D20). Rebind removes that address, and only when GitHub
// answers 404 for the id the state holds; apply then imports or creates Main.
function forgetDeletedRuleset(ctx: Context, tofu: Tofu, owner: Owner, name: string, address: string): number {
  const output = JSON.parse(checked(tofu(['output', '-json', 'repositories'], []), 'output', 'PlanRefused')) as Record<string, { ruleset_id: number | string | null }>;
  const id = Number(output[name]?.ruleset_id);
  if (!Number.isInteger(id) || id <= 0) fail('InvalidOption', `${name}'s Main ruleset is in the state, which gives no id for it; there is nothing to rebind.`);
  if (rulesetExists(ctx, owner, name, id)) fail('InvalidOption', `${name}'s Main ruleset ${id} is in the state and on GitHub; there is nothing to rebind.`);
  checked(tofu(['state', 'rm', address], []), 'state rm', 'StateLocked');
  ctx.log.info(`${name}: removed ${address} from the state; GitHub no longer has ruleset ${id}.`);
  return id;
}

// --- command line ------------------------------------------------------------------------------

export const cliOptions = {
  prepare: {
    owner: { type: 'string' }, name: { type: 'string', multiple: true }, pin: { type: 'string', multiple: true },
    reduce: { type: 'string', multiple: true }, refresh: { type: 'boolean' },
  },
  apply: { owner: { type: 'string' }, name: { type: 'string' } },
  rebind: { owner: { type: 'string' }, name: { type: 'string' } },
  takeover: { from: { type: 'string' } },
} as const;

function ownerOption(value: string | undefined): Owner {
  const owner = owners.find((entry) => entry === requiredOption(value, 'owner'));
  return owner ?? fail('InvalidOption', `--owner must be one of ${owners.join(', ')}; got '${value}'.`);
}

export function parsePin(text: string): [string, number | null] {
  const at = text.lastIndexOf('=');
  const value = text.slice(at + 1);
  if (at < 1 || !(value === 'any' || /^\d+$/.test(value))) fail('InvalidOption', `--pin '${text}' must be <check>=<app id>|any.`);
  return [text.slice(0, at), value === 'any' ? null : Number(value)];
}

/* node:coverage ignore next 7 */
export function promptLine(prompt: string): string {
  process.stdout.write(prompt);
  const byte = Buffer.alloc(1);
  let line = '';
  while (readSync(0, byte, 0, 1, null) === 1 && byte[0] !== 10) line += String.fromCharCode(byte[0]);
  return line.replace(/\r$/, '');
}

export function run(args: string[], ctx: Context = defaultContext(), machine: Machine = defaultMachine(), confirm: (prompt: string) => string = promptLine): void {
  const [command, ...rest] = args;
  switch (command) {
    case 'prepare': {
      const values = parseOptions(cliOptions.prepare, rest);
      const reports = prepareAdoption({
        owner: ownerOption(values.owner), names: values.name ?? [],
        pins: Object.fromEntries((values.pin ?? []).map(parsePin)), reduce: (values.reduce ?? []).map(parseReduction),
        refresh: values.refresh,
      }, ctx, machine);
      ctx.log.info(JSON.stringify(reports, null, 2));
      return;
    }
    case 'apply': {
      const values = parseOptions(cliOptions.apply, rest);
      // Either both or neither: half a target must never widen to every record.
      const target = values.owner === undefined && values.name === undefined
        ? undefined
        : { owner: ownerOption(values.owner), name: requiredOption(values.name, 'name') };
      const reports = applyAdoptions(ctx, machine, target);
      ctx.log.info(JSON.stringify(reports, null, 2));
      const failed = reports.filter((report): report is ApplyReport & { result: 'BaselineChanged' | 'VerifyFailed' } => report.result === 'BaselineChanged' || report.result === 'VerifyFailed');
      if (failed.length) {
        fail(failed[0].result, `${failed.map((report) => `${report.name} ${report.result}`).join(', ')}; classic protection kept on each.`);
      }
      return;
    }
    case 'rebind': {
      const values = parseOptions(cliOptions.rebind, rest);
      rebindAdoption(ownerOption(values.owner), requiredOption(values.name, 'name'), ctx, machine);
      return;
    }
    case 'takeover': {
      const values = parseOptions(cliOptions.takeover, rest);
      takeOver(ctx.root, requiredOption(values.from, 'from'), confirm, machine, ctx.log);
      return;
    }
    default:
      fail('InvalidOption', `the first argument must be prepare, apply, rebind or takeover; got '${command ?? ''}'.`);
  }
}

/* node:coverage ignore next */
if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
