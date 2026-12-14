// check:adoption: reads GitHub, the state and the configuration, and reports every way they
// have drifted from what the adoption promises (I9, design/20-contract.md). It changes
// nothing: a plan is saved only to read it back, then deleted. Exit 0 means converged.
//
//   npm run check:adoption

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readProgress, snapshotPath, stateAddresses, tofuRunner } from './adopt-repository.ts';
import type { Snapshot, Tofu } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { fail } from './lib/errors.ts';
import {
  assertAccess, assertProviderEnvironment, githubToken, listOwnerRepositories, observeChecks, readBaseline, readClassicProtection,
  readMainRuleset, requiredCheck,
} from './lib/github.ts';
import type { Observation, RequiredCheck } from './lib/github.ts';
import { definitionPath, moduleAddress, owners, readAdoptions, readExclusions } from './lib/owners.ts';
import type { AdoptionRecord, Owner } from './lib/owners.ts';
import { parseOptions } from './lib/options.ts';
import { judgeMainRules, readMainState } from './lib/plan-guard.ts';
import { emptyProtection } from './lib/protection.ts';
import type { EffectiveProtection, Reduction } from './lib/protection.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';
import { readDefinitionProtection } from './lib/yaml.ts';

type SetName = 'preexisting' | 'adopted' | 'excluded';

export type Finding =
  | { kind: 'PlanNotEmpty'; addresses: string[]; outputs: string[] }
  | { kind: 'CanaryFailed'; owner: Owner; got: string | null }
  | { kind: 'Undefined'; owner: Owner; name: string }
  | { kind: 'Uncategorised'; owner: Owner; name: string; in: SetName[] }
  | { kind: 'PreexistingIncomplete'; name: string; missing: Array<'yaml' | 'state'> }
  | { kind: 'RecordIncomplete'; owner: Owner; name: string; missing: Array<'yaml' | 'state' | 'progress'> }
  | { kind: 'RecordMissing'; owner: Owner; name: string }
  | { kind: 'IdentityMismatch'; owner: Owner; name: string; recorded: number; actual: number }
  | { kind: 'BindingLost'; owner: Owner; name: string; recorded_ruleset: number; live_ruleset: number | null }
  | { kind: 'ClassicProtectionLeft'; owner: Owner; name: string }
  | { kind: 'VerifyMismatch'; owner: Owner; name: string; reasons: string[] }
  | { kind: 'ChecksDropped'; owner: Owner; name: string; missing: RequiredCheck[] }
  | { kind: 'ExcludedChanged'; name: string; fields: Array<{ path: string; before: unknown; after: unknown }> };

export interface CheckReport { findings: Finding[]; observations: Record<string, Observation[]> }

// The pre-existing repositories are all The-Running-Dev's (config/adoptions.json).
const preexistingOwner: Owner = 'The-Running-Dev';

export function checkAdoption(ctx: Context = defaultContext(), machine: Machine = defaultMachine()): CheckReport {
  assertProviderEnvironment(ctx.env);
  const token = githubToken(ctx.env);
  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) fail('InvalidOption', 'set TF_VAR_state_passphrase (16+ characters) before running.');
  const lock = acquireRunLock(ctx.root, 'check:adoption', machine, ctx.log);
  try {
    return inspect(ctx, tofuRunner(ctx, token));
  } finally {
    lock.release();
  }
}

function inspect(ctx: Context, tofu: Tofu): CheckReport {
  for (const owner of owners) assertAccess(ctx, owner);
  const findings = planFindings(ctx, tofu);
  const state = stateAddresses(tofu);
  const rulesetIds = stateRulesetIds(tofu);
  const adoptions = readAdoptions(ctx.root);
  const exclusions = [...readExclusions(ctx.root).values()];
  const observations: Record<string, Observation[]> = {};

  for (const owner of owners) {
    const live = new Map(listOwnerRepositories(ctx, owner).map((repository) => [repository.name, repository]));
    const preexisting = new Set(owner === preexistingOwner ? adoptions.preexisting : []);
    const records = new Map(adoptions.adoptions.filter((record) => record.owner === owner).map((record) => [record.name, record]));
    const excluded = new Map(exclusions.filter((exclusion) => exclusion.owner === owner).map((exclusion) => [exclusion.name, exclusion]));
    const sets: Array<[SetName, ReadonlySet<string> | ReadonlyMap<string, unknown>]> = [['preexisting', preexisting], ['adopted', records], ['excluded', excluded]];
    const names = [...new Set([...live.keys(), ...preexisting, ...records.keys(), ...excluded.keys()])].sort();
    const inState = (name: string) => state.has(`${moduleAddress(owner, name)}.github_repository.this`);

    // A name in two sets has no one meaning, so nothing else is checked of it.
    const uncategorised = new Set<string>();
    for (const name of names) {
      const within = sets.filter(([, set]) => set.has(name)).map(([set]) => set);
      if (within.length > 1) {
        uncategorised.add(name);
        findings.push({ kind: 'Uncategorised', owner, name, in: within });
      } else if (!within.length) findings.push({ kind: 'Undefined', owner, name });
    }
    for (const name of definitionNames(ctx.root, owner)) {
      if (!preexisting.has(name) && !records.has(name)) findings.push({ kind: 'RecordMissing', owner, name });
    }

    for (const name of [...preexisting].filter((entry) => !uncategorised.has(entry)).sort()) {
      const missing = [...(existsSync(definitionPath(ctx.root, owner, name)) ? [] : ['yaml' as const]), ...(inState(name) ? [] : ['state' as const])];
      if (missing.length) {
        findings.push({ kind: 'PreexistingIncomplete', name, missing });
        continue;
      }
      if (!live.has(name)) {
        findings.push({ kind: 'VerifyMismatch', owner, name, reasons: [`${owner}/${name} is not among the owner's unarchived repositories`] });
        continue;
      }
      findings.push(...managedFindings(ctx, owner, name, rulesetIds.get(name), null, emptyProtection(), [], observations));
    }

    for (const record of [...records.values()].filter((entry) => !uncategorised.has(entry.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const { name } = record;
      const missing = [
        ...(existsSync(definitionPath(ctx.root, owner, name)) ? [] : ['yaml' as const]),
        ...(inState(name) ? [] : ['state' as const]),
        ...(readProgress(ctx.root, owner, name)?.phase === 'complete' ? [] : ['progress' as const]),
      ];
      if (missing.length) {
        findings.push({ kind: 'RecordIncomplete', owner, name, missing });
        continue;
      }
      const listed = live.get(name);
      if (!listed) {
        findings.push({ kind: 'VerifyMismatch', owner, name, reasons: [`${owner}/${name} is not among the owner's unarchived repositories`] });
        continue;
      }
      if (listed.id !== record.id) {
        findings.push({ kind: 'IdentityMismatch', owner, name, recorded: record.id, actual: listed.id });
        continue;
      }
      const snapshot = readJson<Snapshot>(snapshotPath(ctx.root, owner, name));
      // Checks are compared by ChecksDropped against the record, so verify does not repeat them.
      const before = snapshot ? { ...snapshot.effective_protection, required_checks: [] } : emptyProtection();
      findings.push(...managedFindings(ctx, owner, name, rulesetIds.get(name), record, before, record.reductions, observations));
    }

    for (const exclusion of [...excluded.values()].filter((entry) => !uncategorised.has(entry.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const listed = live.get(exclusion.name);
      if (listed && listed.id !== exclusion.id) {
        findings.push({ kind: 'IdentityMismatch', owner, name: exclusion.name, recorded: exclusion.id, actual: listed.id });
        continue;
      }
      const fields = differences('', exclusion.baseline, readBaseline(ctx, owner, exclusion.name));
      if (fields.length) findings.push({ kind: 'ExcludedChanged', name: exclusion.name, fields });
    }
  }
  return { findings, observations };
}

// One managed repository: its Main ruleset is the one the state holds, it protects main as
// its definition says and no weaker than before, classic protection is gone, and every
// recorded check is still in the definition.
function managedFindings(ctx: Context, owner: Owner, name: string, stateId: number | undefined, record: AdoptionRecord | null,
  before: EffectiveProtection, reductions: readonly Reduction[], observations: Record<string, Observation[]>): Finding[] {
  const definition = readDefinitionProtection(readFileSync(definitionPath(ctx.root, owner, name), 'utf8'));
  const checks = definition.required_checks.map((check) => requiredCheck(check.context, check.integration_id));
  const findings: Finding[] = [];
  if (record) {
    const missing = record.checks.filter((kept) => !checks.some((check) => check.context === kept.context
      && (kept.integration_id === undefined || check.integration_id === kept.integration_id)));
    if (missing.length) findings.push({ kind: 'ChecksDropped', owner, name, missing });
  }
  const live = readMainRuleset(ctx, owner, name)?.id ?? null;
  const recorded = record?.main_ruleset_id ?? null;
  if (stateId === undefined || live !== stateId || (recorded !== null && recorded !== stateId)) {
    findings.push({ kind: 'BindingLost', owner, name, recorded_ruleset: recorded ?? stateId ?? 0, live_ruleset: live });
    return findings;
  }
  const mainState = readMainState(ctx, owner, name, stateId);
  const verify = judgeMainRules(mainState, { checks, protection: definition.protection }, before, reductions);
  if (verify.kind === 'Mismatch') findings.push({ kind: 'VerifyMismatch', owner, name, reasons: verify.reasons });
  if (record && mainState.facts.kind === 'HasMain' && readClassicProtection(ctx, owner, name, 'main')) {
    findings.push({ kind: 'ClassicProtectionLeft', owner, name });
  }
  if (checks.length) observations[`${owner}/${name}`] = observeChecks(ctx, owner, name, checks, 3);
  return findings;
}

// tofu plan with an empty var.adopt: no change, and both canaries resolve their repository.
function planFindings(ctx: Context, tofu: Tofu): Finding[] {
  const planFile = join(ctx.root, 'check-adoption.tfplan');
  try {
    const planned = tofu(['plan', '-input=false', '-no-color', `-out=${planFile}`], []);
    if (planned.code !== 0) {
      // OpenTofu frames and wraps a precondition's message; flatten it before matching.
      const text = `${planned.stderr}\n${planned.stdout}`.replace(/[│╷╵]/g, ' ').replace(/\s+/g, ' ').trim();
      const canaries = [...text.matchAll(/CanaryFailed: the (\S+) provider resolved \S+ to '([^']*)'/g)]
        .filter((match) => owners.includes(match[1] as Owner))
        .map((match): Finding => ({ kind: 'CanaryFailed', owner: match[1] as Owner, got: match[2] === '<none>' ? null : match[2] }));
      if (canaries.length) return canaries;
      fail(/state lock/i.test(text) ? 'StateLocked' : 'PlanRefused', `tofu plan failed with exit code ${planned.code}: ${text}`);
    }
    const shown = tofu(['show', '-json', planFile], []);
    if (shown.code !== 0) fail('PlanRefused', `tofu show failed with exit code ${shown.code}: ${(shown.stderr || shown.stdout).trim()}`);
    const plan = JSON.parse(shown.stdout) as {
      resource_changes?: Array<{ address: string; change: { actions: string[] } }>;
      output_changes?: Record<string, { actions: string[] }>;
    };
    const changes = (actions: string[]) => !(actions.length === 1 && (actions[0] === 'no-op' || actions[0] === 'read'));
    const addresses = (plan.resource_changes ?? []).filter((change) => changes(change.change.actions)).map((change) => change.address);
    const outputs = Object.entries(plan.output_changes ?? {}).filter(([, change]) => changes(change.actions)).map(([name]) => name);
    return addresses.length || outputs.length ? [{ kind: 'PlanNotEmpty', addresses, outputs }] : [];
  } finally {
    rmSync(planFile, { force: true });
  }
}

// The Main ruleset id the state holds for each managed repository, by name (I7: one owner each).
function stateRulesetIds(tofu: Tofu): Map<string, number> {
  const result = tofu(['output', '-json', 'repositories'], []);
  if (result.code !== 0) fail('PlanRefused', `tofu output failed with exit code ${result.code}: ${(result.stderr || result.stdout).trim()}`);
  const outputs = JSON.parse(result.stdout) as Record<string, { ruleset_id: number | string | null }>;
  return new Map(Object.entries(outputs).map(([name, value]) => [name, Number(value.ruleset_id)] as const)
    .filter(([, id]) => Number.isInteger(id) && id > 0));
}

function definitionNames(root: string, owner: Owner): string[] {
  const folder = join(root, 'repositories', owner);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((file) => file.endsWith('.yaml')).map((file) => file.slice(0, -'.yaml'.length)).sort();
}

function readJson<T>(path: string): T | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null;
}

function isUnavailable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'unavailable' in value;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

// Field by field; a part GitHub refused on one side and answered on the other differs as a whole.
export function differences(path: string, before: unknown, after: unknown): Array<{ path: string; before: unknown; after: unknown }> {
  if (isObject(before) && isObject(after) && Array.isArray(before) === Array.isArray(after) && !isUnavailable(before) && !isUnavailable(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((key) => differences(path ? `${path}.${key}` : key, before[key] ?? null, after[key] ?? null));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path: path || '(repository)', before, after }];
}

export function run(args: string[], ctx: Context = defaultContext(), machine: Machine = defaultMachine()): CheckReport {
  parseOptions({}, args);
  const report = checkAdoption(ctx, machine);
  ctx.log.info(JSON.stringify(report, null, 2));
  if (report.findings.length) {
    const kinds = [...new Set(report.findings.map((finding) => finding.kind))].join(', ');
    fail('AdoptionDrift', `${report.findings.length} finding(s): ${kinds}. Each finding above names the repository and what differs.`);
  }
  return report;
}

/* node:coverage ignore next */
if (isMain(import.meta.url)) await main(() => { run(process.argv.slice(2)); });
