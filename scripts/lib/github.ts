// Every GitHub read and write the adoption scripts make. Each call runs `gh api --include`
// with GH_TOKEN set to GITHUB_TOKEN and an environment without the provider's owner and host
// variables, and turns the status into a result or an AdoptionError (design/20-contract.md).

import type { Context } from './context.ts';
import { AdoptionError, fail } from './errors.ts';
import { legacyTemplates, pause } from './owners.ts';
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

export function readMainHead(ctx: Context, owner: Owner, name: string): string {
  const body = call(ctx, `repos/${owner}/${name}/git/ref/heads/main`).body;
  if (body.ref !== 'refs/heads/main' || body.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(body.object?.sha)) {
    fail('ApiFailed', `${owner}/${name}: GitHub did not return the exact main commit.`);
  }
  return body.object.sha;
}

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

// False only on a 404 for that id: GitHub no longer has the ruleset.
export function rulesetExists(ctx: Context, owner: Owner, name: string, id: number): boolean {
  return call(ctx, `repos/${owner}/${name}/rulesets/${id}`, { allow: [404] }).status !== 404;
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

// --- transfers (S3) --------------------------------------------------------------------------

// GitHub's message plus any validation errors, so a refusal says what GitHub said.
function detail(response: Response): string {
  const errors = Array.isArray(response.body?.errors) ? response.body.errors.map((error: any) => error?.message ?? JSON.stringify(error)) : [];
  return [message(response), ...errors].filter(Boolean).join('; ');
}

// I12: by id, so a rename or a transfer cannot point the read at another repository. The
// owner is whatever GitHub reports, which during a transfer may be either owner.
export function readRepositoryById(ctx: Context, id: number): RepositoryState {
  const body = call(ctx, `repositories/${id}`).body;
  return {
    id: body.id, owner: body.owner.login as Owner, name: body.name, full_name: body.full_name,
    visibility: body.private ? 'private' : 'public', description: body.description ?? '', homepage_url: body.homepage || null,
    topics: body.topics ?? [], default_branch_name: body.default_branch, archived: body.archived === true, admin: body.permissions?.admin === true,
  };
}

export type Vacancy =
  | { kind: 'Vacant'; listed: number; owned_private: number; public: number }
  | { kind: 'Taken'; id: number }
  | { kind: 'Unproven'; reason: string };

// Every page of a list endpoint; a short page is the last. A refused page ends the list.
function pages(ctx: Context, path: string, key?: string, perPage = 100): Array<{ status: number; items: any[] }> {
  const result: Array<{ status: number; items: any[] }> = [];
  for (let page = 1; ; page++) {
    const response = call(ctx, `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`, { allow: [403, 404] });
    if (response.status >= 300) return [...result, { status: response.status, items: [] }];
    const items = key ? response.body?.[key] : response.body;
    if (!Array.isArray(items)) fail('ApiFailed', `GET ${path}: page ${page} did not contain a list.`);
    result.push({ status: response.status, items });
    if (items.length < perPage) return result;
  }
}

function list(ctx: Context, path: string, key?: string, perPage = 100, what = 'the transfer snapshot'): any[] {
  const all = pages(ctx, path, key, perPage);
  const refused = all.find((page) => page.status >= 300);
  if (refused) fail('ApiFailed', `GET ${path}: ${refused.status}; ${what} would be incomplete.`);
  return all.flatMap((page) => page.items);
}

// I13: a name is vacant only when every check below can be made and none finds it.
export function proveVacant(ctx: Context, organization: Owner, name: string): Vacancy {
  const direct = call(ctx, `repos/${organization}/${name}`, { allow: [404] });
  // A redirect answers with another full_name: the name itself is free.
  if (direct.status === 200 && String(direct.body.full_name).toLowerCase() === `${organization}/${name}`.toLowerCase()) return { kind: 'Taken', id: direct.body.id };
  const membership = call(ctx, `user/memberships/orgs/${organization}`, { allow: [403, 404] });
  if (membership.status !== 200 || membership.body.role !== 'admin' || membership.body.state !== 'active') {
    return { kind: 'Unproven', reason: `the token is not an active admin of ${organization}, so the listing may hide repositories.` };
  }
  const listing = pages(ctx, `orgs/${organization}/repos?type=all`);
  const refused = listing.find((page) => page.status >= 300);
  if (refused) return { kind: 'Unproven', reason: `the repository listing of ${organization} answered ${refused.status}.` };
  const repositories = listing.flatMap((page) => page.items);
  const taken = repositories.find((repository) => String(repository.name).toLowerCase() === name.toLowerCase());
  if (taken) return { kind: 'Taken', id: taken.id };
  const counts = call(ctx, `orgs/${organization}`, { allow: [403, 404] });
  const owned = counts.body?.owned_private_repos;
  const open = counts.body?.public_repos;
  if (counts.status !== 200 || typeof owned !== 'number' || typeof open !== 'number') {
    return { kind: 'Unproven', reason: `${organization} does not show its repository counts to this token.` };
  }
  if (owned + open !== repositories.length) {
    return { kind: 'Unproven', reason: `the listing of ${organization} has ${repositories.length} repositories but its counts say ${owned} private + ${open} public.` };
  }
  return { kind: 'Vacant', listed: repositories.length, owned_private: owned, public: open };
}

export function assertBootstrapVacant(ctx: Context, owner: Owner, name: string): void {
  const target = `${owner}/${name}`;
  if (owner === 'AbsoluteZeroDev') {
    const result = proveVacant(ctx, owner, name);
    if (result.kind === 'Unproven') fail('IdentityMismatch', result.reason);
    if (result.kind === 'Taken') fail('Managed', `${target} already exists (id ${result.id}).`);
    return;
  }
  const direct = call(ctx, `repos/${target}`, { allow: [404] });
  if (direct.status !== 404) fail('Managed', `${target} already exists or redirects to another repository.`);
  const { login, owned_private_repos: owned, public_repos: open } = call(ctx, 'user').body;
  if (login !== owner || !Number.isSafeInteger(owned) || !Number.isSafeInteger(open)) {
    fail('NoAdmin', `${owner} did not expose a complete repository inventory to this token.`);
  }
  const repositories = list(ctx, 'user/repos?affiliation=owner', undefined, 100, 'the bootstrap vacancy check');
  if (repositories.some((item) => String(item.name).toLowerCase() === name.toLowerCase())) {
    fail('Managed', `${target} appears in the authenticated repository inventory.`);
  }
  if (repositories.length !== owned + open) {
    fail('NoAdmin', `${owner}'s authenticated repository listing does not match its public and private counts.`);
  }
}

export type TransferRequestResult = 'Requested' | 'AlreadyRequested';

// GitHub has no read for a pending transfer; a second request while one is pending answers
// 422, which counts as AlreadyRequested.
export function requestTransfer(ctx: Context, sourceId: number, from: Owner, to: Owner): TransferRequestResult {
  const current = readRepositoryById(ctx, sourceId);
  if (current.owner === to) return 'AlreadyRequested';
  if (current.owner !== from) fail('IdentityMismatch', `repository ${sourceId} is ${current.full_name}, under neither ${from} nor ${to}.`);
  const response = call(ctx, `repos/${from}/${current.name}/transfer`, { method: 'POST', input: { new_owner: to }, allow: [422] });
  if (response.status !== 422) return 'Requested';
  if (/pending|already|in progress/i.test(detail(response))) return 'AlreadyRequested';
  return fail('TransferRefused', `GitHub refused to transfer ${from}/${current.name} to ${to}: ${detail(response)}`);
}

// Polls by id until GitHub reports the new owner; a timeout is retryable (the phase stays
// requested).
export function awaitArrival(ctx: Context, sourceId: number, to: Owner, waitSeconds: number, wait: (ms: number) => void = pause): 'Arrived' {
  for (let waited = 0; ; ) {
    const response = call(ctx, `repositories/${sourceId}`, { allow: [404] });
    if (response.status === 200 && response.body.owner?.login === to) return 'Arrived';
    if (waited >= waitSeconds) {
      fail('TransferTimeout', `repository ${sourceId} is not under ${to} after ${waitSeconds}s; run transfer again to resume.`);
    }
    const step = Math.min(5, waitSeconds - waited);
    wait(step * 1000);
    waited += step;
  }
}

export interface Member { login: string; org_member: boolean }
export interface TransferSnapshot {
  collaborators: Array<Member & { permission: string }>;
  invitations: Array<{ login: string; permission: string }>;
  open_issues: Array<{ number: number; assignees: Member[] }>;
  open_pull_requests: Array<{ number: number; assignees: Member[] }>;
  environments: Array<{ name: string; protection_rules: unknown[]; secret_names: string[]; variable_names: string[] }>;
  secret_names: string[];
  variable_names: string[];
  deploy_keys: Array<{ title: string; read_only: boolean }>;
  webhooks: Array<{ url: string; events: string[]; active: boolean }>;
  pages: unknown;
  packages: Array<{ name: string; package_type: string }>;
  oidc_workflows: string[];
}

const packageTypes = ['npm', 'maven', 'rubygems', 'docker', 'nuget', 'container'];

// The-Running-Dev is the token's own account; its private packages list only under user/.
function packagesPath(owner: Owner, type: string): string {
  return `${owner === 'The-Running-Dev' ? 'user' : `orgs/${owner}`}/packages?package_type=${type}`;
}

const byText = <T>(items: T[], key: (item: T) => string): T[] => [...items].sort((a, b) => key(a).localeCompare(key(b)));

// What GitHub may change on transfer, read under the repository's current owner. Membership is
// always judged against the destination organization, before and after.
export function readTransferSnapshot(ctx: Context, owner: Owner, name: string, organization: Owner, id: number): TransferSnapshot {
  const base = `repos/${owner}/${name}`;
  const members = new Map<string, boolean>();
  const member = (login: string): Member => {
    if (!members.has(login)) members.set(login, call(ctx, `orgs/${organization}/members/${login}`, { allow: [404] }).status === 204);
    return { login, org_member: members.get(login)! };
  };
  // The owner of a personal repository is listed as its collaborator; that access is ownership.
  const collaborators = list(ctx, `${base}/collaborators?affiliation=direct`)
    .filter((entry) => entry.login !== owner)
    .map((entry) => ({ ...member(entry.login), permission: String(entry.role_name) }));
  const invitations = list(ctx, `${base}/invitations`).map((entry) => ({ login: String(entry.invitee?.login ?? entry.email), permission: String(entry.permissions) }));
  const issues = list(ctx, `${base}/issues?state=open`)
    .map((entry) => ({ pull: !!entry.pull_request, number: entry.number as number, assignees: byText((entry.assignees ?? []).map((user: any) => member(user.login)), (item: Member) => item.login) }));
  const environments = list(ctx, `${base}/environments`, 'environments').map((environment) => {
    const path = `${base}/environments/${encodeURIComponent(environment.name)}`;
    return {
      name: String(environment.name),
      protection_rules: (environment.protection_rules ?? []).map(({ id: _id, node_id: _node, ...rule }: any) => normalise(rule)),
      secret_names: list(ctx, `${path}/secrets`, 'secrets').map((secret) => String(secret.name)).sort(),
      variable_names: list(ctx, `${path}/variables`, 'variables', 30).map((variable) => String(variable.name)).sort(),
    };
  });
  const pagesResponse = call(ctx, `${base}/pages`, { allow: [404] });
  const packages = packageTypes.flatMap((type) => {
    const response = call(ctx, packagesPath(owner, type), { allow: [400, 403, 404] });
    if (response.status === 403) {
      fail('ApiFailed', `GET ${packagesPath(owner, type)}: 403 ${message(response)}; give the token read:packages (gh auth refresh -s read:packages) so the snapshot can list packages.`);
    }
    // 400: GitHub does not offer that package type to this owner.
    if (response.status >= 300) return [];
    return (response.body as any[]).filter((entry) => entry.repository?.id === id).map((entry) => ({ name: String(entry.name), package_type: type }));
  });
  return {
    collaborators: byText(collaborators, (item) => item.login),
    invitations: byText(invitations, (item) => item.login),
    open_issues: issues.filter((issue) => !issue.pull).map(({ number, assignees }) => ({ number, assignees })),
    open_pull_requests: issues.filter((issue) => issue.pull).map(({ number, assignees }) => ({ number, assignees })),
    environments: byText(environments, (item) => item.name),
    secret_names: list(ctx, `${base}/actions/secrets`, 'secrets').map((secret) => String(secret.name)).sort(),
    variable_names: list(ctx, `${base}/actions/variables`, 'variables', 30).map((variable) => String(variable.name)).sort(),
    deploy_keys: byText(list(ctx, `${base}/keys`).map((key) => ({ title: String(key.title), read_only: key.read_only === true })), (item) => item.title),
    webhooks: byText(list(ctx, `${base}/hooks`).map((hook) => ({ url: String(hook.config?.url ?? ''), events: (hook.events ?? []).map(String).sort((a: string, b: string) => a.localeCompare(b)), active: hook.active === true })), (item) => item.url),
    pages: pagesResponse.status === 404 ? null : { cname: pagesResponse.body.cname ?? null, build_type: pagesResponse.body.build_type ?? null, source: pagesResponse.body.source ?? null, https_enforced: pagesResponse.body.https_enforced ?? null },
    packages: byText(packages, (item) => `${item.package_type}/${item.name}`),
    oidc_workflows: oidcWorkflows(ctx, base),
  };
}

// Workflows that ask for an OIDC token; an empty repository or one without workflows has none.
function oidcWorkflows(ctx: Context, base: string): string[] {
  const folder = call(ctx, `${base}/contents/.github/workflows`, { allow: [404] });
  if (folder.status === 404) return [];
  return (folder.body as any[])
    .filter((entry) => entry.type === 'file' && /\.ya?ml$/.test(entry.name))
    .filter((entry) => {
      const file = call(ctx, `${base}/contents/${entry.path}`).body;
      return /id-token:\s*write/.test(Buffer.from(String(file.content ?? ''), 'base64').toString('utf8'));
    })
    .map((entry) => String(entry.path))
    .sort();
}

// --- the check's reads ------------------------------------------------------------------------

export interface ListedRepository { id: number; name: string; private: boolean }

// The owner's unarchived SubZeroDev.* repositories, private ones included: the token is the
// user (affiliation=owner) or an organization admin (type=all).
export function listOwnerRepositories(ctx: Context, owner: Owner): ListedRepository[] {
  const path = owner === 'The-Running-Dev' ? 'user/repos?affiliation=owner' : `orgs/${owner}/repos?type=all`;
  return list(ctx, path, undefined, 100, `the ${owner} inventory`)
    .filter((repository) => repository.full_name === `${owner}/${repository.name}` && repository.archived !== true
      && (String(repository.name).startsWith('SubZeroDev.') || (owner === legacyTemplates.owner && repository.name === legacyTemplates.name)))
    .map((repository) => ({ id: repository.id, name: repository.name, private: repository.private === true }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function readActionsVariable(ctx: Context, repository: RepositoryState, name: string): string | null {
  const path = `repos/${repository.full_name}/actions/variables`;
  const seen = new Map<string, string>();
  let total: number | undefined;
  for (let page = 1; total === undefined || seen.size < total; page++) {
    const { status, body } = call(ctx, `${path}?per_page=100&page=${page}`);
    const count: unknown = body?.total_count;
    const items: unknown = body?.variables;
    if (status !== 200 || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
        || (total !== undefined && count !== total) || !Array.isArray(items) || items.length !== Math.min(100, count - seen.size)) {
      fail('ApiFailed', `GET ${path}: incomplete or invalid variable inventory on page ${page}.`);
    }
    total = count;
    for (const item of items) {
      if (typeof item?.name !== 'string' || typeof item.value !== 'string' || seen.has(item.name.toUpperCase())) {
        fail('ApiFailed', `GET ${path}: invalid or duplicate variable on page ${page}.`);
      }
      seen.set(item.name.toUpperCase(), item.value);
    }
  }
  return seen.get(name) ?? null;
}

type Retention = { days: number; maximum_allowed_days: number };

export function readActionsRetention(ctx: Context, scope: string): Retention {
  const path = `${scope}/actions/permissions/artifact-and-log-retention`;
  const { status, body } = call(ctx, path);
  const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 400;
  if (status !== 200 || !valid(body?.days) || !valid(body?.maximum_allowed_days) || body.days > body.maximum_allowed_days) {
    fail('ApiFailed', `GET ${path}: invalid artifact and log retention response.`);
  }
  return { days: body.days as number, maximum_allowed_days: body.maximum_allowed_days as number };
}

export function writeRepositoryRetention(ctx: Context, repository: RepositoryState, days: number): void {
  const path = `repos/${repository.full_name}/actions/permissions/artifact-and-log-retention`;
  const response = call(ctx, path, { method: 'PUT', input: { days } });
  if (response.status !== 204) fail('ApplyFailed', `PUT ${path}: expected 204, got ${response.status}; inspect live retention before retrying.`);
}

export interface Baseline {
  settings: unknown;
  rulesets: Record<string, unknown> | { unavailable: string };
  rules_for_main: unknown[] | { unavailable: string };
  classic_protection: unknown;
}

// What GitHub refuses on this plan is recorded as unavailable, so a later upgrade shows up as a
// change rather than a failure.
function available<T>(read: () => T): T | { unavailable: string } {
  try {
    return read();
  } catch (error) {
    if (error instanceof AdoptionError && error.code === 'PlanForbidden') return { unavailable: error.code };
    throw error;
  }
}

// An excluded repository's settings and protection, normalised as config/adoption-exclusions.json
// records them (design/20-contract.md). null when the repository is gone.
export function readBaseline(ctx: Context, owner: Owner, name: string): Baseline | null {
  let settings: unknown;
  try {
    settings = readRepository(ctx, owner, name).settings;
  } catch (error) {
    if (error instanceof AdoptionError && error.code === 'NotFound') return null;
    throw error;
  }
  const rulesets = available(() => Object.fromEntries((call(ctx, `repos/${owner}/${name}/rulesets?per_page=100`).body as Array<{ id: number }>)
    .map((entry) => [String(entry.id), readRuleset(ctx, owner, name, entry.id).raw])));
  const rules = available(() => normalise(readRulesForBranch(ctx, owner, name, 'main')) as unknown[]);
  const classic = available(() => readClassicProtection(ctx, owner, name, 'main')?.raw ?? 'none');
  const classicPart: unknown = typeof classic === 'object' && classic !== null && 'unavailable' in classic ? `unavailable:${classic.unavailable}` : classic;
  return { settings, rulesets, rules_for_main: rules, classic_protection: classicPart };
}
