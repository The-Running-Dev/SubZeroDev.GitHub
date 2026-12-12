// Moves a repository from one owner to another (design/10-design.md, Transfer;
// design/20-contract.md, I4 and I6).
//
//   transfer:prepare -- --from <Owner> --to <Owner> --name <repo>...
//     On a branch: reads each source repository and writes its entry, with its id, to
//     config/transfers.json. Changes nothing on GitHub. The operator merges the entry through
//     a pull request.
//   transfer -- --name <repo>...
//     For entries on origin/main only: proves the source is the listed id and the target name
//     is vacant, snapshots what GitHub may change on transfer (.adoption/transfers/<repo>.json),
//     refuses a risk the entry does not accept, asks the operator at a terminal to type the
//     source id, sends the request, waits for arrival and compares the snapshot under the new
//     owner. A stopped run is finished by running it again; it resumes from the phase file.
//
// Requires GITHUB_TOKEN; transfer also requires TF_VAR_state_passphrase (16+ characters), to
// read the state. Adoption under the new owner is a separate adopt:prepare and adopt:apply.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promptLine, removeLeftovers, stateAddresses, tofuRunner } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { AdoptionError, fail } from './lib/errors.ts';
import {
  assertProviderEnvironment, awaitArrival, childEnvironment, githubToken, proveVacant, readRepository, readRepositoryById,
  readTransferSnapshot, requestTransfer,
} from './lib/github.ts';
import type { Member, RepositoryState, TransferSnapshot } from './lib/github.ts';
import { listOption, parseOptions, requiredOption } from './lib/options.ts';
import {
  assertNotExcluded, definitionPath, jsonText, moduleAddress, owners, readAdoptions, readExclusions, writeFileAtomic,
} from './lib/owners.ts';
import type { Exclusion, Owner } from './lib/owners.ts';
import { assertName } from './lib/project.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';

export type TransferRiskCategory = 'outside_collaborators' | 'non_member_assignees' | 'packages' | 'oidc_workflows';
export const riskCategories: readonly TransferRiskCategory[] = ['outside_collaborators', 'non_member_assignees', 'packages', 'oidc_workflows'];

export interface TransferEntry {
  name: string; source_id: number; from: Owner; to: Owner;
  accept: TransferRiskCategory[]; accepted_losses?: string[];
}

export type TransferPhase = 'snapshot' | 'requested' | 'arrived' | 'verified' | 'loss';
export interface TransferProgress {
  phase: TransferPhase; phases: Partial<Record<TransferPhase, string>>;
  source_id: number; from: Owner; to: Owner; snapshot: TransferSnapshot; losses?: string[];
}
export interface TransferReport { name: string; phase: TransferPhase; result: 'Transferred' | 'AlreadyAtTarget' | 'Resumed'; losses: string[] }
export interface TransferOptions { waitSeconds?: number; wait?: (ms: number) => void }

// How long a run waits for GitHub to show the repository under the new owner.
export const defaultWaitSeconds = 120;

const listPath = 'config/transfers.json';

export function transferProgressPath(root: string, name: string): string {
  return join(root, '.adoption', 'transfers', `${name}.json`);
}

export function readTransferProgress(root: string, name: string): TransferProgress | null {
  const path = transferProgressPath(root, name);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as TransferProgress : null;
}

// --- config/transfers.json -----------------------------------------------------------------

export function parseTransfers(text: string, source: string): TransferEntry[] {
  let file: any;
  try { file = JSON.parse(text); } catch (error) { return fail('InvalidOption', `${source} is not JSON: ${(error as Error).message}`); }
  if (!Array.isArray(file?.transfers)) fail('InvalidOption', `${source} needs a "transfers" list.`);
  const seen = new Set<string>();
  return (file.transfers as any[]).map((entry, index) => {
    const where = `${source} entry ${index + 1}`;
    if (typeof entry?.name !== 'string') fail('InvalidOption', `${where} needs a name.`);
    assertName(entry.name);
    if (seen.has(entry.name)) fail('InvalidOption', `${where}: ${entry.name} is listed twice.`);
    seen.add(entry.name);
    if (!Number.isInteger(entry.source_id) || entry.source_id <= 0) fail('InvalidOption', `${where} (${entry.name}) needs the source_id transfer:prepare writes.`);
    if (!owners.includes(entry.from) || !owners.includes(entry.to) || entry.from === entry.to) {
      fail('InvalidOption', `${where} (${entry.name}) needs from and to, two different owners of ${owners.join(', ')}.`);
    }
    const accept = entry.accept ?? [];
    if (!Array.isArray(accept) || accept.some((category: unknown) => !riskCategories.includes(category as TransferRiskCategory))) {
      fail('InvalidOption', `${where} (${entry.name}): accept may list only ${riskCategories.join(', ')}.`);
    }
    const losses = entry.accepted_losses;
    if (losses !== undefined && (!Array.isArray(losses) || losses.some((loss: unknown) => typeof loss !== 'string'))) {
      fail('InvalidOption', `${where} (${entry.name}): accepted_losses must be a list of the differences transfer printed.`);
    }
    return { name: entry.name, source_id: entry.source_id, from: entry.from, to: entry.to, accept, ...(losses ? { accepted_losses: losses } : {}) };
  });
}

export function readWorkingTransfers(root: string): TransferEntry[] {
  const path = join(root, listPath);
  return existsSync(path) ? parseTransfers(readFileSync(path, 'utf8'), listPath) : [];
}

// I4: only what origin/main holds after a fetch approves a transfer.
export function readApprovedTransfers(ctx: Context): TransferEntry[] {
  const git = (args: string[]) => ctx.run('git', ['-C', ctx.root, ...args], { env: childEnvironment(ctx.env) });
  if (git(['fetch', '--quiet', 'origin', 'main']).code !== 0) fail('NotApproved', 'git fetch origin main failed, so no entry can be shown to be approved.');
  const shown = git(['show', `origin/main:${listPath}`]);
  if (shown.code === 0) return parseTransfers(shown.stdout, `origin/main:${listPath}`);
  if (/does not exist|not in 'origin\/main'/.test(shown.stderr)) return [];
  return fail('NotApproved', `git show origin/main:${listPath} failed: ${shown.stderr.trim()}`);
}

// --- transfer:prepare ----------------------------------------------------------------------

function excludedById(exclusions: ReadonlyMap<string, Exclusion>, repository: RepositoryState): void {
  const entry = [...exclusions.values()].find((exclusion) => exclusion.id === repository.id);
  if (entry) fail('Excluded', `${repository.full_name} is ${entry.name} (id ${entry.id}), which config/adoption-exclusions.json excludes.`);
}

function begin(ctx: Context, names: readonly string[]): { token: string; exclusions: ReadonlyMap<string, Exclusion> } {
  if (!names.length) fail('InvalidOption', 'name at least one repository with --name.');
  for (const name of names) assertName(name);
  assertProviderEnvironment(ctx.env);
  const token = githubToken(ctx.env);
  const exclusions = readExclusions(ctx.root);
  for (const name of names) assertNotExcluded(exclusions, name);
  return { token, exclusions };
}

export function prepareTransfers(names: string[], from: Owner, to: Owner, ctx: Context, machine: Machine = defaultMachine()): TransferEntry[] {
  if (from === to) fail('InvalidOption', `--from and --to are both ${from}.`);
  const { exclusions } = begin(ctx, names);
  const lock = acquireRunLock(ctx.root, 'transfer:prepare', machine, ctx.log);
  try {
    removeLeftovers(ctx.root, ctx.log);
    const entries = readWorkingTransfers(ctx.root);
    for (const name of names) {
      // I12: a redirect is a repository under another name, never this one.
      const source = readRepository(ctx, from, name);
      excludedById(exclusions, source);
      const existing = entries.find((entry) => entry.name === name);
      if (!existing) {
        entries.push({ name, source_id: source.id, from, to, accept: [] });
        continue;
      }
      if (existing.from !== from || existing.to !== to) {
        fail('InvalidOption', `${name} is already listed from ${existing.from} to ${existing.to}; entries are never removed or redirected.`);
      }
      if (existing.source_id !== source.id) {
        ctx.log.warn(`${from}/${name} is now id ${source.id}, not ${existing.source_id}: another repository took the name. Review the change before merging.`);
        existing.source_id = source.id;
      }
    }
    writeFileAtomic(join(ctx.root, listPath), jsonText({ transfers: entries }));
    ctx.log.success(`Wrote ${listPath}; merge it through a pull request before running transfer.`);
    return entries.filter((entry) => names.includes(entry.name));
  } finally {
    lock.release();
  }
}

// --- risks and the compare -----------------------------------------------------------------

const unique = (items: string[]): string[] => [...new Set(items)].sort();

const assignees = (snapshot: TransferSnapshot): Member[] =>
  [...snapshot.open_issues, ...snapshot.open_pull_requests].flatMap((item) => item.assignees);

// What the snapshot holds in each category GitHub changes on transfer.
export function transferRisks(snapshot: TransferSnapshot): Record<TransferRiskCategory, string[]> {
  return {
    outside_collaborators: unique(snapshot.collaborators.filter((entry) => !entry.org_member).map((entry) => entry.login)),
    non_member_assignees: unique(assignees(snapshot).filter((entry) => !entry.org_member).map((entry) => entry.login)),
    packages: unique(snapshot.packages.map((entry) => `${entry.package_type}/${entry.name}`)),
    oidc_workflows: unique(snapshot.oidc_workflows),
  };
}

export interface Difference { text: string; category?: TransferRiskCategory }

const stable = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

// What the snapshot had that is now missing or changed. Additions are not losses.
export function compareTransfer(before: TransferSnapshot, after: TransferSnapshot): Difference[] {
  const differences: Difference[] = [];
  const add = (text: string, category?: TransferRiskCategory) => differences.push(category ? { text, category } : { text });
  const missing = (label: string, was: string[], now: string[]) => {
    for (const item of was.filter((entry) => !now.includes(entry))) add(`${label}: missing ${item}`);
  };

  for (const collaborator of before.collaborators) {
    const now = after.collaborators.find((entry) => entry.login === collaborator.login);
    if (!now) add(`collaborators: missing ${collaborator.login}`, collaborator.org_member ? undefined : 'outside_collaborators');
    else if (now.permission !== collaborator.permission) add(`collaborators: ${collaborator.login} permission ${collaborator.permission} -> ${now.permission}`);
  }
  missing('invitations', before.invitations.map((entry) => entry.login), after.invitations.map((entry) => entry.login));
  for (const kind of ['open_issues', 'open_pull_requests'] as const) {
    for (const item of before[kind]) {
      const now = after[kind].find((entry) => entry.number === item.number);
      if (!now) { add(`${kind}: missing #${item.number}`); continue; }
      for (const assignee of item.assignees.filter((entry) => !now.assignees.some((other) => other.login === entry.login))) {
        add(`${kind}: #${item.number} lost assignee ${assignee.login}`, assignee.org_member ? undefined : 'non_member_assignees');
      }
    }
  }
  for (const environment of before.environments) {
    const now = after.environments.find((entry) => entry.name === environment.name);
    if (!now) { add(`environments: missing ${environment.name}`); continue; }
    if (stable(now.protection_rules) !== stable(environment.protection_rules)) add(`environments: ${environment.name} protection rules changed`);
    missing(`environments: ${environment.name} secret`, environment.secret_names, now.secret_names);
    missing(`environments: ${environment.name} variable`, environment.variable_names, now.variable_names);
  }
  missing('secret_names', before.secret_names, after.secret_names);
  missing('variable_names', before.variable_names, after.variable_names);
  for (const key of before.deploy_keys) {
    const now = after.deploy_keys.find((entry) => entry.title === key.title);
    if (!now) add(`deploy_keys: missing ${key.title}`);
    else if (now.read_only !== key.read_only) add(`deploy_keys: ${key.title} read_only ${key.read_only} -> ${now.read_only}`);
  }
  for (const hook of before.webhooks) {
    const now = after.webhooks.find((entry) => entry.url === hook.url);
    if (!now) add(`webhooks: missing ${hook.url}`);
    else if (stable(now) !== stable(hook)) add(`webhooks: ${hook.url} changed`);
  }
  if (before.pages !== null && stable(before.pages) !== stable(after.pages)) add(after.pages === null ? 'pages: missing' : 'pages: changed');
  for (const item of transferRisks(before).packages.filter((entry) => !transferRisks(after).packages.includes(entry))) add(`packages: missing ${item}`, 'packages');
  for (const item of before.oidc_workflows.filter((entry) => !after.oidc_workflows.includes(entry))) add(`oidc_workflows: missing ${item}`, 'oidc_workflows');
  return differences;
}

// --- transfer ------------------------------------------------------------------------------

interface Run {
  ctx: Context; entry: TransferEntry; exclusions: ReadonlyMap<string, Exclusion>;
  confirm: (prompt: string) => string; machine: Machine; waitSeconds: number; wait?: (ms: number) => void;
}

function writePhase(run: Run, phase: TransferPhase, snapshot: TransferSnapshot, losses?: string[]): TransferProgress {
  const { ctx, entry, machine } = run;
  const previous = readTransferProgress(ctx.root, entry.name);
  // A fresh snapshot starts a new history; later phases add to it.
  const phases = phase === 'snapshot' ? {} : { ...previous?.phases };
  const progress: TransferProgress = {
    phase, phases: { ...phases, [phase]: machine.now().toISOString() },
    source_id: entry.source_id, from: entry.from, to: entry.to, snapshot, ...(losses ? { losses } : {}),
  };
  writeFileAtomic(transferProgressPath(ctx.root, entry.name), jsonText(progress));
  return progress;
}

// D9: a merge does not prove review, so the operator types the source id at a terminal.
function confirmTransfer(run: Run): void {
  const { entry, machine, confirm } = run;
  if (!machine.isTTY) fail('ConfirmationRequired', `transfer needs the operator at an interactive terminal to confirm ${entry.name}; nothing was sent.`);
  const typed = confirm(`Transfer ${entry.from}/${entry.name} (id ${entry.source_id}) to ${entry.to}. Type its id to confirm: `);
  if (typed.trim() !== String(entry.source_id)) fail('ConfirmationRequired', `typed '${typed.trim()}', not ${entry.source_id}; nothing was sent.`);
}

function arrive(run: Run): void {
  awaitArrival(run.ctx, run.entry.source_id, run.entry.to, run.waitSeconds, run.wait);
}

// Step 8: the same reads under the new owner, compared with the snapshot. Every resume from
// arrived or loss runs it again.
function compare(run: Run, snapshot: TransferSnapshot, result: TransferReport['result']): TransferReport {
  const { ctx, entry } = run;
  const now = readRepositoryById(ctx, entry.source_id);
  if (now.full_name !== `${entry.to}/${entry.name}`) fail('IdentityMismatch', `repository ${entry.source_id} is ${now.full_name}, not ${entry.to}/${entry.name}.`);
  const differences = compareTransfer(snapshot, readTransferSnapshot(ctx, entry.to, entry.name, entry.to, entry.source_id));
  const losses = differences.map((difference) => difference.text);
  const unaccepted = differences.filter((difference) =>
    !(difference.category && entry.accept.includes(difference.category)) && !(entry.accepted_losses ?? []).includes(difference.text));
  if (unaccepted.length) {
    writePhase(run, 'loss', snapshot, losses);
    fail('TransferLoss', `${entry.to}/${entry.name} lost what the snapshot had: ${unaccepted.map((difference) => difference.text).join('; ')}. Restore it, or add each line to accepted_losses in ${listPath} through a pull request, then run transfer again.`);
  }
  writePhase(run, 'verified', snapshot, losses);
  run.ctx.log.success(`${entry.from}/${entry.name} is ${entry.to}/${entry.name}${losses.length ? `; accepted: ${losses.join('; ')}` : ''}.`);
  return { name: entry.name, phase: 'verified', result, losses };
}

// Step 7 on resume. GitHub has no read for a pending transfer: the run polls by id first and
// asks again only when the id is still under the old owner after the wait. A transfer still
// pending answers 422, which requestTransfer reports as AlreadyRequested, so nothing new is
// started while one is in progress.
function resumeRequested(run: Run, snapshot: TransferSnapshot): TransferReport {
  const { ctx, entry } = run;
  try {
    arrive(run);
  } catch (error) {
    if (!(error instanceof AdoptionError) || error.code !== 'TransferTimeout') throw error;
    const now = readRepositoryById(ctx, entry.source_id);
    if (now.owner !== entry.from) fail('IdentityMismatch', `repository ${entry.source_id} is ${now.full_name}, under neither ${entry.from} nor ${entry.to}.`);
    confirmTransfer(run);
    ctx.log.info(`${entry.name}: ${requestTransfer(ctx, entry.source_id, entry.from, entry.to)}.`);
    arrive(run);
  }
  writePhase(run, 'arrived', snapshot);
  return compare(run, snapshot, 'Resumed');
}

// Step 3: the source by name. A source that moved to the new owner outside this run is
// compared only when a snapshot exists to compare with.
function readSource(run: Run, progress: TransferProgress | null): RepositoryState | TransferReport {
  const { ctx, entry } = run;
  try {
    return readRepository(ctx, entry.from, entry.name);
  } catch (error) {
    if (!(error instanceof AdoptionError) || (error.code !== 'NotFound' && error.code !== 'IdentityMismatch')) throw error;
    const now = readRepositoryById(ctx, entry.source_id);
    if (now.full_name === `${entry.to}/${entry.name}` && progress) {
      writePhase(run, 'arrived', progress.snapshot);
      return compare(run, progress.snapshot, 'Resumed');
    }
    return fail('IdentityMismatch', `${entry.from}/${entry.name} no longer answers as repository ${entry.source_id}, which is now ${now.full_name}${now.full_name === `${entry.to}/${entry.name}` ? ' and has no snapshot to compare with' : ''}.`);
  }
}

function transferOne(run: Run): TransferReport {
  const { ctx, entry } = run;
  const progress = readTransferProgress(ctx.root, entry.name);
  if (progress && (progress.source_id !== entry.source_id || progress.from !== entry.from || progress.to !== entry.to)) {
    fail('IdentityMismatch', `.adoption/transfers/${entry.name}.json is for id ${progress.source_id} from ${progress.from} to ${progress.to}, not the entry's id ${entry.source_id} from ${entry.from} to ${entry.to}.`);
  }
  if (progress?.phase === 'verified') return { name: entry.name, phase: 'verified', result: 'AlreadyAtTarget', losses: progress.losses ?? [] };
  if (progress?.phase === 'arrived' || progress?.phase === 'loss') return compare(run, progress.snapshot, 'Resumed');
  if (progress?.phase === 'requested') return resumeRequested(run, progress.snapshot);

  // No phase file, or phase snapshot: no transfer began, so start again with a fresh snapshot.
  const source = readSource(run, progress);
  if ('result' in source) return source;
  if (source.id !== entry.source_id) {
    fail('IdentityMismatch', `${entry.from}/${entry.name} is id ${source.id}, not the approved ${entry.source_id}: the repository was replaced.`);
  }
  excludedById(run.exclusions, source);

  const vacancy = proveVacant(ctx, entry.to, entry.name);
  if (vacancy.kind === 'Taken') fail('TargetNameTaken', `${entry.to}/${entry.name} is already repository ${vacancy.id}.`);
  if (vacancy.kind === 'Unproven') fail('VacancyUnproven', `${entry.to}/${entry.name} cannot be shown to be free: ${vacancy.reason}`);

  // I6: the snapshot is complete before phase requested and never overwritten after it.
  const snapshot = readTransferSnapshot(ctx, entry.from, entry.name, entry.to, entry.source_id);
  writePhase(run, 'snapshot', snapshot);

  const risks = transferRisks(snapshot);
  const unaccepted = riskCategories.filter((category) => risks[category].length && !entry.accept.includes(category));
  if (unaccepted.length) {
    fail('TransferRisk', `${entry.from}/${entry.name} has ${unaccepted.map((category) => `${category} (${risks[category].join(', ')})`).join(', ')}, which GitHub changes on transfer. Deal with them, or add the category to accept in ${listPath} through a pull request.`);
  }

  confirmTransfer(run);
  writePhase(run, 'requested', snapshot);
  ctx.log.info(`${entry.name}: ${requestTransfer(ctx, entry.source_id, entry.from, entry.to)}.`);
  arrive(run);
  writePhase(run, 'arrived', snapshot);
  return compare(run, snapshot, 'Transferred');
}

export function transferListed(names: string[], ctx: Context, confirm: (prompt: string) => string, machine: Machine = defaultMachine(), options: TransferOptions = {}): TransferReport[] {
  const { token, exclusions } = begin(ctx, names);
  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) fail('InvalidOption', 'set TF_VAR_state_passphrase (16+ characters) before running.');
  const lock = acquireRunLock(ctx.root, 'transfer', machine, ctx.log);
  try {
    removeLeftovers(ctx.root, ctx.log);
    const approved = readApprovedTransfers(ctx);
    const working = readWorkingTransfers(ctx.root);
    const entries = names.map((name) => approved.find((entry) => entry.name === name) ?? (working.some((entry) => entry.name === name)
      ? fail('NotApproved', `${name} is in the working copy's ${listPath} but not origin/main's; merge the entry through a pull request first.`)
      : fail('NotListed', `${name} is not in origin/main's ${listPath}; run transfer:prepare and merge the entry first.`)));

    // Checked for every name before any GitHub call. A verified transfer reports
    // AlreadyAtTarget even once the repository is adopted under its new owner.
    const adoptions = readAdoptions(ctx.root);
    const inState = stateAddresses(tofuRunner(ctx, token));
    for (const entry of entries.filter((item) => readTransferProgress(ctx.root, item.name)?.phase !== 'verified')) {
      const managed = adoptions.preexisting.includes(entry.name)
        || [entry.from, entry.to].some((owner) => inState.has(`${moduleAddress(owner, entry.name)}.github_repository.this`) || existsSync(definitionPath(ctx.root, owner, entry.name)));
      if (managed) fail('Managed', `${entry.name} is managed by tofu or defined in repositories/; a managed repository is never transferred.`);
    }

    const run = { ctx, exclusions, confirm, machine, waitSeconds: options.waitSeconds ?? defaultWaitSeconds, wait: options.wait };
    return entries.map((entry) => transferOne({ ...run, entry }));
  } finally {
    lock.release();
  }
}

// --- command line --------------------------------------------------------------------------

const cliOptions = {
  prepare: { from: { type: 'string' }, to: { type: 'string' }, name: { type: 'string', multiple: true } },
  transfer: { name: { type: 'string', multiple: true } },
} as const;

function ownerOption(value: string | undefined, name: string): Owner {
  const owner = owners.find((entry) => entry === requiredOption(value, name));
  return owner ?? fail('InvalidOption', `--${name} must be one of ${owners.join(', ')}; got '${value}'.`);
}

export function run(args: string[], ctx: Context = defaultContext(), machine: Machine = defaultMachine(), confirm: (prompt: string) => string = promptLine): void {
  const [command, ...rest] = args;
  switch (command) {
    case 'prepare': {
      const values = parseOptions(cliOptions.prepare, rest);
      const entries = prepareTransfers(listOption(values.name), ownerOption(values.from, 'from'), ownerOption(values.to, 'to'), ctx, machine);
      ctx.log.info(JSON.stringify(entries, null, 2));
      return;
    }
    case 'transfer': {
      const values = parseOptions(cliOptions.transfer, rest);
      ctx.log.info(JSON.stringify(transferListed(listOption(values.name), ctx, confirm, machine), null, 2));
      return;
    }
    default:
      fail('InvalidOption', `the first argument must be prepare or transfer; got '${command ?? ''}'.`);
  }
}

/* node:coverage ignore next */
if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
