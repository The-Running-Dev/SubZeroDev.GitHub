// Checks on a saved OpenTofu plan (`tofu show -json`) before new-repository.ts or
// adopt-repository.ts applies it, and the check that an adopted Main ruleset holds.

import type { Context } from './context.ts';
import { canonicalJson, policyVariable } from './artifact-policy.ts';
import { fail } from './errors.ts';
import { readBranchFacts, readRepository, readRuleset, readRulesForBranch, requiredCheck } from './github.ts';
import type { BranchFacts, BranchRule, RequiredCheck, Ruleset } from './github.ts';
import { moduleAddress } from './owners.ts';
import type { AdoptionRecord, Owner } from './owners.ts';
import { canonical as protectionCanonical, compareProtection, effectiveProtection, standardRules, unlisted } from './protection.ts';
import type { EffectiveProtection, Reduction, RepositoryProtection } from './protection.ts';

type PlanValue = unknown;

export interface ResourceChange {
  address: string;
  mode?: string;
  previous_address?: string;
  change: {
    actions: string[];
    before?: Record<string, PlanValue> | null;
    after?: Record<string, PlanValue> | null;
    after_unknown?: PlanValue;
    importing?: PlanValue;
  };
}

export interface Plan {
  resource_changes?: ResourceChange[];
  resource_drift?: ResourceChange[];
  output_changes?: Record<string, { actions: string[] }>;
}

export interface StateModule {
  resources?: Array<{ address: string; values?: Record<string, unknown> }>;
  child_modules?: StateModule[];
}

export function stateValues(module: StateModule | undefined, address: string): Record<string, unknown> | undefined {
  if (!module) return undefined;
  const found = module.resources?.find((resource) => resource.address === address);
  if (found) return found.values;
  for (const child of module.child_modules ?? []) {
    const values = stateValues(child, address);
    if (values !== undefined) return values;
  }
  return undefined;
}

export function policyVariableAddress(owner: Owner, name: string): string {
  return `${moduleAddress(owner, name)}.github_actions_variable.artifact_policy[0]`;
}

export function assertArtifactVariablePlan(plan: Plan, owner: Owner, name: string, value: string,
  previous: string | null, operation: 'create' | 'update' | 'import', repositoryId: number): void {
  const target = policyVariableAddress(owner, name);
  const noop = (actions: string[]) => actions.length === 1 && actions[0] === 'no-op';
  const changes = (plan.resource_changes ?? []).filter(({ change, previous_address }) =>
    !noop(change.actions) || change.importing !== undefined || previous_address !== undefined);
  if ((plan.resource_drift ?? []).some(({ mode, change }) => mode !== 'data' && !noop(change.actions))) {
    fail('PlanRefused', 'the saved plan includes resource drift; review and reconcile it separately.');
  }
  if (changes.length !== 1 || Object.values(plan.output_changes ?? {}).some(({ actions }) => !noop(actions))) {
    fail('PlanRefused', 'the saved plan must change exactly one reserved Actions variable and no outputs.');
  }
  const [resource] = changes;
  const { change } = resource;
  const after = change.after;
  const before = change.before;
  const input = (state: typeof after, expected: string | null) =>
    state?.repository === name && state.variable_name === policyVariable && state.value === expected;
  const expectedImport = `${name}:${policyVariable}`;
  const importId = (change.importing as { id?: string } | undefined)?.id;
  const unknown = change.after_unknown as Record<string, unknown> | undefined;
  if (resource.address !== target || resource.mode !== 'managed' || resource.previous_address !== undefined
      || change.actions.length !== 1 || change.actions[0] !== (operation === 'import' ? 'no-op' : operation)
      || (operation === 'import' ? importId !== expectedImport : change.importing !== undefined)
      || !input(after, value) || ['repository', 'variable_name', 'value'].some((key) => hasUnknown(unknown?.[key]))
      || (operation === 'create' ? before != null : !input(before, previous) || before?.repository_id !== repositoryId)
      || (operation !== 'create' && after?.repository_id !== repositoryId)
      || (operation === 'update' && canonicalJson({ ...before, value, updated_at: null }) !== canonicalJson({ ...after, updated_at: null }))) {
    fail('PlanRefused', `${target} does not match the reviewed ${operation} and policy payload.`);
  }
}

export type Phase = 'Create' | 'Activate';

// Refuses a plan that destroys or replaces anything, unless forced.
export function assertNonDestructivePlan(plan: Plan, force: boolean): void {
  const destructive = (plan.resource_changes ?? []).filter((resource) => resource.change.actions.includes('delete'));
  if (destructive.length && !force) {
    throw new Error(`Plan destroys or replaces: ${destructive.map((resource) => resource.address).join(', ')}. Re-run with --force if that is intended.`);
  }
}

// Compares all attributes, including nested rules, without depending on object key order.
function canonical(value: PlanValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, PlanValue>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function hasUnknown(value: PlanValue): boolean {
  if (Array.isArray(value)) return value.some(hasUnknown);
  if (value !== null && typeof value === 'object') return Object.values(value).some(hasUnknown);
  return value === true;
}

function withoutEnforcement(value: Record<string, PlanValue>): Record<string, PlanValue> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'enforcement'));
}

// The release environment and its two deployment policies, created with the repository
// when it publishes, and the attributes each create must carry.
function releaseTargets(owner: Owner, name: string): Record<string, Record<string, PlanValue>> {
  const module = moduleAddress(owner, name);
  return {
    [`${module}.github_repository_environment.release[0]`]: { repository: name, environment: 'release' },
    [`${module}.github_repository_environment_deployment_policy.release_branch[0]`]: { repository: name, environment: 'release', branch_pattern: 'main' },
    [`${module}.github_repository_environment_deployment_policy.release_tag[0]`]: { repository: name, environment: 'release', tag_pattern: 'v*' },
  };
}

// Create allows only a fresh create of this repository and its Main ruleset, and with
// publish its release environment and deployment policies; Activate only that ruleset's
// enforcement changing from disabled to active. Nothing can bypass it.
// withPath: the repository is pushed from a local folder, so its ruleset is created disabled.
// owner: the module the repository is created in; an address under the other one is refused.
export function assertTargetScopedPlan(plan: Plan, phase: Phase, name: string, withPath: boolean, publish = false, owner: Owner = 'The-Running-Dev'): void {
  const module = moduleAddress(owner, name);
  const repositoryAddress = `${module}.github_repository.this`;
  const rulesetAddress = `${module}.github_repository_ruleset.main`;
  const release = publish && phase === 'Create' ? releaseTargets(owner, name) : {};
  const expected = phase === 'Create' ? [repositoryAddress, rulesetAddress, ...Object.keys(release)] : [rulesetAddress];
  const seen: string[] = [];

  for (const resource of plan.resource_changes ?? []) {
    const { address, change } = resource;
    const actions = change.actions;
    // Moves and imports are mutations too, even if their action is reported as no-op.
    if (resource.previous_address || change.importing) {
      throw new Error(`Target-scoped ${phase} plan refuses a move or import at ${address}.`);
    }
    if (actions.length === 1 && actions[0] === 'no-op') continue;
    if (!expected.includes(address) || seen.includes(address) || resource.mode !== 'managed') {
      throw new Error(`Target-scoped ${phase} plan refuses change at ${address}.`);
    }
    seen.push(address);

    if (phase === 'Create') {
      if (actions.length !== 1 || actions[0] !== 'create' || change.before != null) {
        throw new Error(`Target-scoped Create plan requires a fresh create at ${address}.`);
      }
      const after = change.after ?? {};
      const enforcement = withPath ? 'disabled' : 'active';
      const releaseAttributes = release[address];
      if ((address === repositoryAddress && after.name !== name)
        || (address === rulesetAddress && (after.name !== 'Main' || after.repository !== name
          || after.target !== 'branch' || after.enforcement !== enforcement))
        || (releaseAttributes && Object.entries(releaseAttributes).some(([key, value]) => after[key] !== value))) {
        throw new Error(`Target-scoped Create plan has unexpected target attributes at ${address}.`);
      }
    } else {
      const before = change.before ?? {};
      const after = change.after ?? {};
      if (actions.length !== 1 || actions[0] !== 'update'
        || before.enforcement !== 'disabled' || after.enforcement !== 'active'
        || before.name !== 'Main' || before.repository !== name || before.target !== 'branch'
        || hasUnknown(change.after_unknown)) {
        throw new Error(`Target-scoped Activate plan requires known disabled-to-active enforcement at ${address}.`);
      }
      // Removing the one permitted difference must leave identical objects.
      if (canonical(withoutEnforcement(before)) !== canonical(withoutEnforcement(after))) {
        throw new Error(`Target-scoped Activate plan changes attributes other than enforcement at ${address}.`);
      }
    }
  }
  if (seen.length !== expected.length) {
    throw new Error(`Target-scoped ${phase} plan is missing the required target transition.`);
  }
}

// The Main ruleset's rules as GitHub reports them, from the plan's `after` object.
function plannedRules(after: Record<string, any>, id: number): BranchRule[] {
  const rules = after.rules?.[0] ?? {};
  const rule = (type: string, parameters: unknown = null): BranchRule => ({ type, ruleset_id: id, parameters });
  const flags = [['deletion', 'deletion'], ['non_fast_forward', 'non_fast_forward'], ['required_linear_history', 'required_linear_history'],
    ['required_signatures', 'required_signatures'], ['update', 'update']].filter(([key]) => rules[key] === true).map(([, type]) => rule(type));
  const pull = rules.pull_request?.[0];
  const status = rules.required_status_checks?.[0];
  return [
    ...flags,
    ...(pull ? [rule('pull_request', pull)] : []),
    ...(status ? [rule('required_status_checks', {
      strict_required_status_checks_policy: status.strict_required_status_checks_policy === true,
      required_status_checks: (status.required_check ?? []).map((check: any) => ({ context: check.context, integration_id: check.integration_id })),
    })] : []),
  ];
}

// What main had at prepare, and what stays on it besides Main: rules from rulesets tofu does
// not manage, which still apply after the import.
export interface PlanBaseline {
  protection: EffectiveProtection;
  kept: BranchRule[];
  others: Ruleset[];
}

// I5: an adoption plan imports and updates only the selected repositories and their Main
// rulesets, imports exactly the recorded ids, deletes and moves nothing, and leaves main no
// less protected than the snapshot, apart from the record's reductions.
export function assertAdoptionPlan(plan: Plan, selected: readonly AdoptionRecord[], before: ReadonlyMap<string, PlanBaseline>): void {
  const refuse = (address: string, why: string): never => fail('PlanRefused', `${address}: ${why}.`);
  const targets = new Map<string, { record: AdoptionRecord; kind: 'repository' | 'ruleset' }>();
  for (const record of selected) {
    targets.set(`${moduleAddress(record.owner, record.name)}.github_repository.this`, { record, kind: 'repository' });
    targets.set(`${moduleAddress(record.owner, record.name)}.github_repository_ruleset.main`, { record, kind: 'ruleset' });
  }
  for (const { address, previous_address: moved, change } of plan.resource_changes ?? []) {
    const { actions } = change;
    const importing = change.importing as { id?: string } | undefined;
    if (moved) refuse(address, `moves from ${moved}`);
    if (actions.includes('delete')) refuse(address, `plans ${actions.join(' and ')}`);
    if (actions.length === 1 && actions[0] === 'no-op' && !importing) continue;
    const target = targets.get(address) ?? refuse(address, 'is outside the selected adoptions');
    const { record, kind } = target;
    const after = change.after ?? {};
    // A restarted apply finds a resource the stopped one already put in state: no import,
    // and the id it holds must be the record's.
    const prior = change.before as Record<string, unknown> | null | undefined;
    const inState = !importing && !!prior && !actions.includes('create');
    if (kind === 'repository') {
      if (inState ? prior.repo_id !== record.id : importing?.id !== record.name || after.repo_id !== record.id) {
        refuse(address, inState
          ? `holds id ${String(prior?.repo_id)} in state, not ${record.id}`
          : `imports ${importing?.id ?? 'nothing'} with id ${String(after.repo_id)}, not ${record.name} with id ${record.id}`);
      }
      continue;
    }
    const expected = record.main_ruleset_id === null
      ? inState || (actions.includes('create') && !importing)
      : inState ? Number(prior.ruleset_id) === record.main_ruleset_id : importing?.id === `${record.name}:${record.main_ruleset_id}`;
    if (!expected) {
      refuse(address, `must ${record.main_ruleset_id === null ? 'create the ruleset' : `import ${record.name}:${record.main_ruleset_id}`}`);
    }
    const unknown = change.after_unknown as Record<string, unknown> | undefined;
    const unknownKeys = ['rules', 'bypass_actors', 'enforcement', 'conditions'].filter((key) => hasUnknown(unknown?.[key]));
    if (unknownKeys.length) refuse(address, `leaves ${unknownKeys.join(', ')} unknown until apply`);
    const include = (after.conditions as any)?.[0]?.ref_name?.[0]?.include;
    if (after.name !== 'Main' || after.target !== 'branch' || after.enforcement !== 'active' || canonical(include) !== canonical(['~DEFAULT_BRANCH'])) {
      refuse(address, 'must stay the active Main ruleset on ~DEFAULT_BRANCH');
    }
    const baseline = before.get(record.name)!;
    const ruleset = { id: 0, bypass_actors: (after.bypass_actors as unknown[] | undefined) ?? [] } as Ruleset;
    const planned = effectiveProtection(null, [...plannedRules(after, 0), ...baseline.kept], [ruleset, ...baseline.others]);
    const weaker = unlisted(compareProtection(baseline.protection, planned), record.reductions);
    if (weaker.length) {
      fail('ReductionNotApproved', `${address} weakens ${weaker.map((entry) => `${entry.field} (${protectionCanonical(entry.before)} -> ${protectionCanonical(entry.after)})`).join(', ')}; list it with --reduce or change the YAML.`);
    }
  }
}

export type VerifyResult =
  | { kind: 'Verified'; ruleset_id: number; retained: Array<{ ruleset_id: number; rules: string[] }> }
  | { kind: 'Mismatch'; reasons: string[] };

// What judgeMainRules judges; apply keeps it to compare against just before removing classic.
export interface MainState { default_branch_name: string; facts: BranchFacts; ruleset: Ruleset; rules: BranchRule[]; rulesets: Ruleset[] }

export function readMainState(ctx: Context, owner: Owner, name: string, rulesetId: number): MainState {
  const repository = readRepository(ctx, owner, name);
  const facts = readBranchFacts(ctx, owner, name);
  const ruleset = readRuleset(ctx, owner, name, rulesetId);
  const rules = facts.kind === 'HasMain' ? readRulesForBranch(ctx, owner, name, 'main') : [];
  const others = [...new Set(rules.map((rule) => rule.ruleset_id))].filter((id) => id !== rulesetId);
  return { default_branch_name: repository.default_branch_name, facts, ruleset, rules, rulesets: [ruleset, ...others.map((id) => readRuleset(ctx, owner, name, id))] };
}

function comparableRules(rules: BranchRule[]): string {
  return protectionCanonical(rules.map((rule) => {
    const parameters = rule.parameters as Record<string, any> | null;
    if (rule.type === 'pull_request') {
      const { allowed_merge_methods, dismiss_stale_reviews_on_push, require_code_owner_review, require_last_push_approval,
        required_approving_review_count, required_review_thread_resolution } = parameters!;
      return { type: rule.type, parameters: { allowed_merge_methods: [...allowed_merge_methods as string[]].sort((a, b) => a.localeCompare(b)), dismiss_stale_reviews_on_push,
        require_code_owner_review, require_last_push_approval, required_approving_review_count, required_review_thread_resolution } };
    }
    if (rule.type === 'required_status_checks') {
      return { type: rule.type, parameters: {
        strict_required_status_checks_policy: parameters!.strict_required_status_checks_policy,
        required_status_checks: parameters!.required_status_checks.map((check: any) => requiredCheck(check.context, check.integration_id))
          .map(protectionCanonical).sort(),
      } };
    }
    return { type: rule.type, parameters: null };
  }).sort((a, b) => a.type < b.type ? -1 : 1));
}

// Verified only when the default branch is main and exists, the Main ruleset is active on
// ~DEFAULT_BRANCH with no bypass, GitHub applies its rules to main, those rules are the
// standard's with the expected checks and protection, and the rules alone, without classic
// protection, are no weaker than before apart from the reductions. Pure (pass-2 F16).
export function judgeMainRules(state: MainState, expected: { checks: RequiredCheck[]; protection: RepositoryProtection },
  before: EffectiveProtection, reductions: readonly Reduction[]): VerifyResult {
  const { ruleset, rules } = state;
  const id = ruleset.id;
  const reasons: string[] = [];
  if (state.default_branch_name !== 'main') reasons.push(`default branch is ${state.default_branch_name}`);
  if (state.facts.kind !== 'HasMain') reasons.push('main ref missing');
  if (ruleset.name !== 'Main' || ruleset.source !== 'Repository') reasons.push(`ruleset ${id} is ${ruleset.name} from ${ruleset.source}`);
  if (ruleset.enforcement !== 'active') reasons.push(`ruleset ${id} is ${ruleset.enforcement}`);
  if (ruleset.target !== 'branch' || canonical(ruleset.include) !== canonical(['~DEFAULT_BRANCH']) || ruleset.exclude.length) {
    reasons.push(`ruleset ${id} does not target exactly ~DEFAULT_BRANCH`);
  }
  if (ruleset.bypass_actors.length) reasons.push(`ruleset ${id} has bypass actors`);
  const own = rules.filter((rule) => rule.ruleset_id === id);
  if (!own.length) reasons.push(`ruleset ${id} not in rules for main`);
  else if (comparableRules(own) !== comparableRules(standardRules(id, expected.checks, expected.protection))) {
    reasons.push(`ruleset ${id} rules differ from the definition's checks and protection`);
  }
  for (const weaker of unlisted(compareProtection(before, effectiveProtection(null, rules, state.rulesets)), reductions)) {
    reasons.push(`${weaker.field} weaker than before (${protectionCanonical(weaker.before)} -> ${protectionCanonical(weaker.after)})`);
  }
  if (reasons.length) return { kind: 'Mismatch', reasons };
  const retained = [...new Set(rules.map((rule) => rule.ruleset_id))].filter((other) => other !== id)
    .map((other) => ({ ruleset_id: other, rules: rules.filter((rule) => rule.ruleset_id === other).map((rule) => rule.type) }));
  return { kind: 'Verified', ruleset_id: id, retained };
}
