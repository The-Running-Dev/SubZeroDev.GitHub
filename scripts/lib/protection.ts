// What protects a repository's main branch, from classic protection and the rules GitHub
// reports for main, and whether one protection is weaker than another (I1, D8). Pure.

import type { BranchRule, ClassicProtection, RequiredCheck, Ruleset } from './github.ts';
import { fail } from './errors.ts';
import { requiredCheck } from './github.ts';

export interface EffectiveProtection {
  pull_request_required: boolean; required_approving_review_count: number;
  dismiss_stale_reviews: boolean; require_code_owner_review: boolean; require_last_push_approval: boolean;
  required_conversation_resolution: boolean; allowed_merge_methods: string[];
  required_checks: RequiredCheck[]; strict_required_checks: boolean;
  block_deletion: boolean; block_force_push: boolean; linear_history: boolean; signatures: boolean;
  lock_branch: boolean; push_restricted: boolean; bypass_actors: string[]; admins_bound: boolean;
}
type Field = keyof EffectiveProtection;
export interface Weakening { field: Field; before: unknown; after: unknown }
export interface Reduction extends Weakening { reason: string }
export interface RepositoryProtection { strict_required_checks?: boolean; required_approving_review_count?: number; allowed_merge_methods?: string[] }

export const mergeMethods = ['merge', 'squash', 'rebase'];
const flags: Field[] = ['pull_request_required', 'dismiss_stale_reviews', 'require_code_owner_review', 'require_last_push_approval',
  'required_conversation_resolution', 'strict_required_checks', 'block_deletion', 'block_force_push', 'linear_history', 'signatures',
  'lock_branch', 'push_restricted', 'admins_bound'];

// Key order does not matter: {a, b} and {b, a} are the same value.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function actor(entry: any): string {
  return `${entry.actor_type}:${entry.actor_id ?? ''}:${entry.bypass_mode ?? 'always'}`;
}

// The repository admin role (id 5) and organization admins skip a ruleset that lists them.
function bypassesAdmins(entry: any): boolean {
  return entry.actor_type === 'OrganizationAdmin' || (entry.actor_type === 'RepositoryRole' && entry.actor_id === 5);
}

export function effectiveProtection(classic: ClassicProtection | null, rules: BranchRule[], rulesets: Ruleset[]): EffectiveProtection {
  const c = classic?.raw ?? {};
  const on = (setting: { enabled?: boolean } | undefined) => setting?.enabled === true;
  const reviews = c.required_pull_request_reviews;
  const has = (type: string) => rules.some((rule) => rule.type === type);
  const pulls = rules.filter((rule) => rule.type === 'pull_request').map((rule) => rule.parameters);
  const statuses = rules.filter((rule) => rule.type === 'required_status_checks').map((rule) => rule.parameters);
  const contributing = rulesets.filter((ruleset) => rules.some((rule) => rule.ruleset_id === ruleset.id));
  const checks = [...(classic?.checks ?? []), ...statuses.flatMap((status) => status.required_status_checks.map((check: any) => requiredCheck(check.context, check.integration_id)))];
  return {
    pull_request_required: !!reviews || pulls.length > 0,
    required_approving_review_count: Math.max(reviews?.required_approving_review_count ?? 0, ...pulls.map((pull) => pull.required_approving_review_count)),
    dismiss_stale_reviews: reviews?.dismiss_stale_reviews === true || pulls.some((pull) => pull.dismiss_stale_reviews_on_push),
    require_code_owner_review: reviews?.require_code_owner_reviews === true || pulls.some((pull) => pull.require_code_owner_review),
    require_last_push_approval: reviews?.require_last_push_approval === true || pulls.some((pull) => pull.require_last_push_approval),
    required_conversation_resolution: on(c.required_conversation_resolution) || pulls.some((pull) => pull.required_review_thread_resolution),
    allowed_merge_methods: mergeMethods.filter((method) => pulls.every((pull) => (pull.allowed_merge_methods ?? mergeMethods).includes(method))),
    required_checks: [...new Map(checks.map((check) => [canonical(check), check])).values()].sort((a, b) => canonical(a) < canonical(b) ? -1 : 1),
    strict_required_checks: c.required_status_checks?.strict === true || statuses.some((status) => status.strict_required_status_checks_policy),
    block_deletion: (!!classic && !on(c.allow_deletions)) || has('deletion'),
    block_force_push: (!!classic && !on(c.allow_force_pushes)) || has('non_fast_forward'),
    linear_history: on(c.required_linear_history) || has('required_linear_history'),
    signatures: on(c.required_signatures) || has('required_signatures'),
    lock_branch: on(c.lock_branch) || has('update'),
    push_restricted: !!c.restrictions,
    bypass_actors: [...new Set(contributing.flatMap((ruleset) => ruleset.bypass_actors.map(actor)))].sort(),
    admins_bound: on(c.enforce_admins) || contributing.some((ruleset) => !ruleset.bypass_actors.some(bypassesAdmins)),
  };
}

// A pinned check is kept only by the same pin; an unpinned one by any check of that name.
function keeps(after: RequiredCheck[], check: RequiredCheck): boolean {
  return after.some((other) => other.context === check.context && (check.integration_id === undefined || other.integration_id === check.integration_id));
}

export function compareProtection(before: EffectiveProtection, after: EffectiveProtection): Weakening[] {
  const weaker: Weakening[] = flags.filter((field) => before[field] && !after[field]).map((field) => ({ field, before: true, after: false }));
  if (after.required_approving_review_count < before.required_approving_review_count) {
    weaker.push({ field: 'required_approving_review_count', before: before.required_approving_review_count, after: after.required_approving_review_count });
  }
  if (after.allowed_merge_methods.some((method) => !before.allowed_merge_methods.includes(method))) {
    weaker.push({ field: 'allowed_merge_methods', before: before.allowed_merge_methods, after: after.allowed_merge_methods });
  }
  for (const check of before.required_checks.filter((check) => !keeps(after.required_checks, check))) {
    weaker.push({ field: 'required_checks', before: check, after: after.required_checks.find((other) => other.context === check.context) ?? null });
  }
  for (const added of after.bypass_actors.filter((entry) => !before.bypass_actors.includes(entry))) {
    weaker.push({ field: 'bypass_actors', before: null, after: added });
  }
  return weaker;
}

// A reduction names the field and the value after; a check is named by its context.
export function unlisted(weakenings: Weakening[], reductions: readonly Reduction[]): Weakening[] {
  return weakenings.filter((weakening) => !reductions.some((reduction) => reduction.field === weakening.field
    && (canonical(reduction.after) === canonical(weakening.after)
      || (weakening.field === 'required_checks' && reduction.after === (weakening.before as RequiredCheck).context))));
}

// D8: the values the YAML sets above the standard so the adopted ruleset is not weaker.
export function keptStricter(before: EffectiveProtection): RepositoryProtection {
  const kept: RepositoryProtection = {};
  if (before.strict_required_checks) kept.strict_required_checks = true;
  if (before.required_approving_review_count > 0) kept.required_approving_review_count = before.required_approving_review_count;
  if (before.allowed_merge_methods.length < mergeMethods.length) kept.allowed_merge_methods = before.allowed_merge_methods;
  return kept;
}

// The rules modules/repository gives the Main ruleset for these checks and protection values.
export function standardRules(rulesetId: number, checks: RequiredCheck[], protection: RepositoryProtection): BranchRule[] {
  const rules: BranchRule[] = [
    { type: 'deletion', ruleset_id: rulesetId, parameters: null },
    { type: 'non_fast_forward', ruleset_id: rulesetId, parameters: null },
    {
      type: 'pull_request', ruleset_id: rulesetId, parameters: {
        allowed_merge_methods: protection.allowed_merge_methods ?? mergeMethods, dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false, require_last_push_approval: false,
        required_approving_review_count: protection.required_approving_review_count ?? 0, required_review_thread_resolution: true,
      },
    },
  ];
  if (checks.length) {
    rules.push({
      type: 'required_status_checks', ruleset_id: rulesetId, parameters: {
        strict_required_status_checks_policy: protection.strict_required_checks ?? false,
        required_status_checks: checks.map((check) => ({ context: check.context, integration_id: check.integration_id })),
      },
    });
  }
  return rules;
}

// --reduce <field>=<value>:<reason>. The value is JSON when it parses, else text; the reason
// follows the last colon.
export function parseReduction(text: string): Reduction {
  const equals = text.indexOf('=');
  const colon = text.lastIndexOf(':');
  const field = text.slice(0, equals) as Field;
  if (equals < 1 || colon < equals || !(field in emptyProtection()) || !text.slice(colon + 1).trim()) {
    fail('InvalidOption', `--reduce '${text}' must be <field>=<value>:<reason> with a field of the effective protection.`);
  }
  const value = text.slice(equals + 1, colon);
  let after: unknown = value;
  try { after = JSON.parse(value); } catch { /* text */ }
  return { field, before: null, after, reason: text.slice(colon + 1).trim() };
}

export function emptyProtection(): EffectiveProtection {
  return effectiveProtection(null, [], []);
}
