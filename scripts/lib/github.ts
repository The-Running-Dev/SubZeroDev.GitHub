// Every GitHub read and write the adoption scripts make. Each call runs `gh api --include`
// with GH_TOKEN set to GITHUB_TOKEN and an environment without the provider's owner and host
// variables, and turns the status into a result or an AdoptionError (design/20-contract.md).

import type { Context } from './context.ts';
import { fail } from './errors.ts';
import type { Owner } from './owners.ts';

const providerVariables = ['GITHUB_OWNER', 'GITHUB_ORGANIZATION', 'GITHUB_BASE_URL', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

// I14: a provider variable would point tofu or gh at another owner or host.
export function assertProviderEnvironment(env: NodeJS.ProcessEnv): void {
  const set = providerVariables.filter((name) => env[name]);
  if (set.length) fail('ProviderEnvironment', `unset ${set.join(', ')} before running; the adoption scripts pin the owner and host themselves.`);
}

export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  for (const name of providerVariables) delete child[name];
  return child;
}

export function githubToken(env: NodeJS.ProcessEnv): string {
  const token = env.GITHUB_TOKEN;
  if (!token) fail('NoToken', 'set GITHUB_TOKEN to a token with admin rights on the repositories.');
  if (env.GH_TOKEN && env.GH_TOKEN !== token) fail('TokenMismatch', 'GH_TOKEN is set to another token than GITHUB_TOKEN; unset it or make them equal.');
  return token;
}

interface Response { status: number; headers: Record<string, string>; body: any }

function call(ctx: Context, path: string, options: { method?: string; input?: unknown; allow?: number[] } = {}): Response {
  const method = options.method ?? 'GET';
  const args = ['api', '--include', '--method', method, ...(options.input === undefined ? [] : ['--input', '-']), path];
  const result = ctx.run('gh', args, {
    env: { ...childEnvironment(ctx.env), GH_TOKEN: githubToken(ctx.env) },
    input: options.input === undefined ? undefined : JSON.stringify(options.input),
  });
  if (!result.found) fail('ApiFailed', "'gh' was not found. Install the GitHub CLI and make sure it is on PATH.");
  const status = /^HTTP\/\S+ (\d{3})/.exec(result.stdout);
  if (!status) fail('ApiFailed', `${method} ${path}: ${(result.stderr || result.stdout).trim()}`);
  const blank = /\r?\n\r?\n/.exec(result.stdout);
  const head = blank ? result.stdout.slice(0, blank.index) : result.stdout;
  const text = blank ? result.stdout.slice(blank.index + blank[0].length).trim() : '';
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    const at = line.indexOf(':');
    headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  let body: unknown = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* a body that is not JSON stays text */ }
  const response = { status: Number(status[1]), headers, body };
  if (response.status < 300 || options.allow?.includes(response.status)) return response;
  const reason = `${method} ${path}: ${response.status} ${message(response)}`;
  if ((response.status === 403 || response.status === 429) && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'])) {
    fail('RateLimited', `${reason}; re-run after ${headers['x-ratelimit-reset'] ?? headers['retry-after']}.`);
  }
  if (response.status === 403 && message(response).includes('Upgrade to GitHub Pro')) fail('PlanForbidden', reason);
  if (response.status === 404) fail('NotFound', reason);
  return fail('ApiFailed', reason);
}

function message(response: Response): string {
  return String(response.body?.message ?? response.body ?? '');
}

const noisy = new Set(['created_at', 'updated_at', 'pushed_at', 'node_id', 'url', '_links', 'size', 'permissions', 'forks', 'forks_count',
  'stargazers_count', 'watchers', 'watchers_count', 'open_issues', 'open_issues_count', 'subscribers_count', 'network_count', 'temp_clone_token']);

// Drops what changes without anyone changing the repository's settings or protection.
export function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalise);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !noisy.has(key) && !key.endsWith('_url')).map(([key, item]) => [key, normalise(item)]));
}

export function assertAccess(ctx: Context, owner: Owner): void {
  if (owner === 'The-Running-Dev') {
    const login = call(ctx, 'user').body.login;
    if (login !== owner) fail('NoAdmin', `GITHUB_TOKEN belongs to ${login}, not ${owner}.`);
    return;
  }
  const membership = call(ctx, `user/memberships/orgs/${owner}`).body;
  if (membership.role !== 'admin' || membership.state !== 'active') fail('NoAdmin', `GITHUB_TOKEN is not an active admin of ${owner}.`);
}

export interface RequiredCheck { context: string; integration_id?: number }

export function requiredCheck(context: string, integrationId: number | null | undefined): RequiredCheck {
  return integrationId === null || integrationId === undefined || integrationId <= 0 ? { context } : { context, integration_id: integrationId };
}

export interface RepositoryState {
  id: number; owner: Owner; name: string; full_name: string; visibility: 'public' | 'private';
  description: string; homepage_url: string | null; topics: string[];
  default_branch_name: string; archived: boolean; admin: boolean;
}

// I12: a redirect answers with the repository's new full_name, which is never accepted.
// settings: the normalised repository object, for snapshots and exclusion baselines.
export function readRepository(ctx: Context, owner: Owner, name: string): RepositoryState & { settings: unknown } {
  const body = call(ctx, `repos/${owner}/${name}`).body;
  if (body.full_name !== `${owner}/${name}`) fail('IdentityMismatch', `${owner}/${name} answers as ${body.full_name} (id ${body.id}).`);
  return {
    id: body.id, owner, name, full_name: body.full_name, visibility: body.private ? 'private' : 'public',
    description: body.description ?? '', homepage_url: body.homepage || null, topics: body.topics ?? [],
    default_branch_name: body.default_branch, archived: body.archived === true, admin: body.permissions?.admin === true,
    settings: normalise(body),
  };
}

export type BranchFacts = { kind: 'HasMain' } | { kind: 'Branchless' } | { kind: 'MainMissing'; branches: string[] };

// I13: a repository counts as branchless only when GitHub says the git repository is empty.
export function readBranchFacts(ctx: Context, owner: Owner, name: string): BranchFacts {
  const ref = call(ctx, `repos/${owner}/${name}/git/ref/heads/main`, { allow: [404, 409] });
  if (ref.status === 200) return { kind: 'HasMain' };
  const branches = (call(ctx, `repos/${owner}/${name}/branches?per_page=100`).body as Array<{ name: string }>).map((branch) => branch.name);
  if (ref.status === 409 && message(ref).includes('Git Repository is empty') && !branches.length) return { kind: 'Branchless' };
  if (ref.status === 404 && branches.length) return { kind: 'MainMissing', branches };
  return fail('ApiFailed', `${owner}/${name}: the main ref answered ${ref.status} "${message(ref)}" with branches [${branches.join(', ')}].`);
}

export interface Ruleset {
  id: number; name: string; source: 'Repository' | 'Organization';
  enforcement: 'active' | 'disabled' | 'evaluate'; target: string;
  include: string[]; exclude: string[]; bypass_actors: unknown[];
  checks: RequiredCheck[]; raw: any;
}
export interface BranchRule { type: string; ruleset_id: number; parameters: any }
export interface ClassicProtection { checks: RequiredCheck[]; raw: any }

export function readRuleset(ctx: Context, owner: Owner, name: string, id: number): Ruleset {
  const body = call(ctx, `repos/${owner}/${name}/rulesets/${id}`).body;
  const status = (body.rules ?? []).find((rule: BranchRule) => rule.type === 'required_status_checks');
  return {
    id: body.id, name: body.name, source: body.source_type, enforcement: body.enforcement, target: body.target,
    include: body.conditions?.ref_name?.include ?? [], exclude: body.conditions?.ref_name?.exclude ?? [],
    bypass_actors: body.bypass_actors ?? [],
    checks: (status?.parameters.required_status_checks ?? []).map((check: any) => requiredCheck(check.context, check.integration_id)),
    raw: normalise(body),
  };
}

// The repository's own ruleset named Main; null only when the list has none.
export function readMainRuleset(ctx: Context, owner: Owner, name: string): Ruleset | null {
  const list = call(ctx, `repos/${owner}/${name}/rulesets?per_page=100`).body as Array<{ id: number; name: string; source_type: string }>;
  const main = list.filter((entry) => entry.name === 'Main' && entry.source_type === 'Repository');
  if (main.length > 1) fail('ApiFailed', `${owner}/${name} has ${main.length} rulesets named Main: ${main.map((entry) => entry.id).join(', ')}.`);
  return main.length ? readRuleset(ctx, owner, name, main[0].id) : null;
}

export function readRulesForBranch(ctx: Context, owner: Owner, name: string, branch: string): BranchRule[] {
  return (call(ctx, `repos/${owner}/${name}/rules/branches/${branch}?per_page=100`).body as any[])
    .map((rule) => ({ type: rule.type, ruleset_id: rule.ruleset_id, parameters: rule.parameters ?? null }));
}

// null only on GitHub's "Branch not protected"; any other 404 is a failure (I13).
export function readClassicProtection(ctx: Context, owner: Owner, name: string, branch: string): ClassicProtection | null {
  const response = call(ctx, `repos/${owner}/${name}/branches/${branch}/protection`, { allow: [404] });
  if (response.status === 404) {
    if (message(response) === 'Branch not protected') return null;
    fail('ApiFailed', `GET repos/${owner}/${name}/branches/${branch}/protection: 404 ${message(response)}`);
  }
  const status = response.body.required_status_checks;
  const checks = status?.checks
    ? status.checks.map((check: any) => requiredCheck(check.context, check.app_id))
    : (status?.contexts ?? []).map((context: string) => requiredCheck(context, null));
  return { checks, raw: normalise(response.body) };
}

// One entry per context, in context order; a context two sources pin differently needs a pin
// (null = any app).
export function unionChecks(ruleset: RequiredCheck[], classic: RequiredCheck[], pins: Readonly<Record<string, number | null>>): RequiredCheck[] {
  const byContext = new Map<string, Set<number | null>>();
  for (const check of [...ruleset, ...classic]) {
    byContext.set(check.context, (byContext.get(check.context) ?? new Set()).add(check.integration_id ?? null));
  }
  for (const context of Object.keys(pins)) {
    if (!byContext.has(context)) fail('ChecksConflict', `--pin ${context} names a check no source requires.`);
  }
  return [...byContext.keys()].sort().map((context) => {
    const ids = [...byContext.get(context)!];
    if (!(context in pins) && ids.length > 1) {
      fail('ChecksConflict', `${context} is required as ${ids.map((id) => id ?? 'any app').join(' and ')}; re-run with --pin ${context}=<id>|any.`);
    }
    return requiredCheck(context, context in pins ? pins[context] : ids[0]);
  });
}

export type CheckObservation = 'Observed' | 'ObservedOtherApp' | 'NotObserved' | 'NoMergedPullRequests' | 'HistoryMissing';
export type CommitKind = 'head' | 'merge' | 'test_merge';
export interface Seen { kind: CommitKind; sha: string; via: 'check_run' | 'status'; app: number | null; context: string }
export interface Observation { check: RequiredCheck; observation: CheckObservation; apps: number[]; seen: Array<Omit<Seen, 'app' | 'context'>> }

// Advisory: which app reported each check on recent pull requests' commits. Never removes a check.
export function observeChecks(ctx: Context, owner: Owner, name: string, checks: RequiredCheck[], pullRequests: number): Observation[] {
  const base = `repos/${owner}/${name}`;
  const merged = (call(ctx, `${base}/pulls?state=closed&sort=updated&direction=desc&per_page=100`).body as any[])
    .filter((pull) => pull.merged_at).slice(0, pullRequests);
  const open = (call(ctx, `${base}/pulls?state=open&per_page=5`).body as any[]).slice(0, 5);
  const commits: Array<{ kind: CommitKind; sha: string }> = [
    ...merged.flatMap((pull) => [{ kind: 'head' as const, sha: pull.head.sha }, { kind: 'merge' as const, sha: pull.merge_commit_sha }]),
    ...open.filter((pull) => pull.merge_commit_sha).map((pull) => ({ kind: 'test_merge' as const, sha: pull.merge_commit_sha })),
  ];
  const seen: Seen[] = [];
  let missing = false;
  for (const { kind, sha } of commits) {
    const runs = call(ctx, `${base}/commits/${sha}/check-runs?per_page=100`, { allow: [404, 422] });
    const statuses = call(ctx, `${base}/commits/${sha}/status`, { allow: [404, 422] });
    if (runs.status >= 400 || statuses.status >= 400) { missing = true; continue; }
    for (const run of runs.body.check_runs) seen.push({ kind, sha, via: 'check_run', app: run.app?.id ?? null, context: run.name });
    for (const status of statuses.body.statuses) seen.push({ kind, sha, via: 'status', app: null, context: status.context });
  }
  return checks.map((check) => {
    const mine = seen.filter((entry) => entry.context === check.context);
    const apps = [...new Set(mine.map((entry) => entry.app).filter((app) => app !== null))];
    let observation: CheckObservation = 'Observed';
    if (!mine.length) observation = missing ? 'HistoryMissing' : merged.length ? 'NotObserved' : 'NoMergedPullRequests';
    else if (check.integration_id !== undefined && !apps.includes(check.integration_id)) observation = 'ObservedOtherApp';
    return { check, observation, apps, seen: mine.map(({ kind, sha, via }) => ({ kind, sha, via })) };
  });
}

export type RemoveResult = 'Removed' | 'AlreadyAbsent';

export function removeClassicProtection(ctx: Context, owner: Owner, name: string, branch: string): RemoveResult {
  const response = call(ctx, `repos/${owner}/${name}/branches/${branch}/protection`, { method: 'DELETE', allow: [404] });
  if (response.status === 404) {
    if (message(response) === 'Branch not protected') return 'AlreadyAbsent';
    fail('ApiFailed', `DELETE repos/${owner}/${name}/branches/${branch}/protection: 404 ${message(response)}`);
  }
  if (readClassicProtection(ctx, owner, name, branch)) fail('ApiFailed', `${owner}/${name}: classic protection on ${branch} is still there after the delete.`);
  return 'Removed';
}

export type InitResult = 'Initialised' | 'AlreadyHasBranch';

// Create-only: the contents call sends no sha, so it cannot overwrite a file someone pushed.
export function initialiseMain(ctx: Context, owner: Owner, name: string): InitResult {
  const facts = readBranchFacts(ctx, owner, name);
  if (facts.kind === 'HasMain') return 'AlreadyHasBranch';
  if (facts.kind === 'MainMissing') fail('BaselineChanged', `${owner}/${name} gained branches ${facts.branches.join(', ')} since prepare.`);
  const response = call(ctx, `repos/${owner}/${name}/contents/README.md`, {
    method: 'PUT', allow: [409, 422],
    input: { message: 'Start main', content: Buffer.from(`# ${name}\n`).toString('base64') },
  });
  if (response.status < 300) return 'Initialised';
  if (readBranchFacts(ctx, owner, name).kind !== 'Branchless') fail('BaselineChanged', `${owner}/${name} gained a main branch before the first commit was created.`);
  return fail('InitFailed', `${owner}/${name}: the first commit was refused: ${response.status} ${message(response)}`);
}
