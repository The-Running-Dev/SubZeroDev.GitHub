// A stand-in GitHub, tofu and git for the adoption tests: one in-memory world that `gh api`,
// `tofu` and `git` calls read and change, in a throwaway primary checkout that is its own
// state host. Nothing here reaches GitHub or the real state.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { protectionFor } from '../scripts/adopt-repository.ts';
import type { Snapshot } from '../scripts/adopt-repository.ts';
import type { Context } from '../scripts/lib/context.ts';
import { readAdoptions } from '../scripts/lib/owners.ts';
import type { AdoptionRecord } from '../scripts/lib/owners.ts';
import type { ProcessOptions, ProcessResult, Runner } from '../scripts/lib/process.ts';
import type { RepositoryProtection } from '../scripts/lib/protection.ts';
import type { RequiredCheck } from '../scripts/lib/github.ts';
import type { Machine } from '../scripts/lib/run-lock.ts';
import { memoryLog, tempDir, testEnv } from './helpers.ts';
import type { MemoryLog } from './helpers.ts';

export const owner = 'The-Running-Dev';
export const host = 'test-host';
export const engineChecks = [
  { context: 'docs / Build', app_id: 15368 },
  { context: 'engine / Result', app_id: 15368 },
];

export interface FakeRepository {
  id: number; name: string; full_name?: string; private: boolean; description: string | null; homepage: string | null;
  topics: string[]; default_branch: string; admin: boolean; main: boolean; branches: string[];
  // GitHub's branch protection body for main, or null for "Branch not protected".
  classic: any;
  noise?: Record<string, unknown>;
}

export interface FakeRuleset {
  id: number; name: string; source_type: string; enforcement: string; target: string;
  include: string[]; exclude: string[]; bypass_actors: unknown[]; rules: Array<{ type: string; parameters?: any }>;
}

export interface Reply { status: number; body?: unknown; headers?: Record<string, string> }

export interface FakePull { merged_at?: string | null; head: { sha: string }; merge_commit_sha: string | null }

export function classicFor(checks = engineChecks, extra: Record<string, unknown> = {}): any {
  return {
    url: 'https://api.github.com/x',
    required_status_checks: { strict: true, contexts: checks.map((check) => check.context), checks },
    enforce_admins: { enabled: false }, required_linear_history: { enabled: false }, allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false }, required_conversation_resolution: { enabled: false }, lock_branch: { enabled: false },
    required_signatures: { enabled: false }, ...extra,
  };
}

export function mainRuleset(id: number, checks = engineChecks, methods = ['squash', 'rebase']): FakeRuleset {
  return {
    id, name: 'Main', source_type: 'Repository', enforcement: 'active', target: 'branch', include: ['~DEFAULT_BRANCH'], exclude: [],
    bypass_actors: [],
    rules: [
      { type: 'deletion' }, { type: 'non_fast_forward' },
      {
        type: 'pull_request', parameters: {
          allowed_merge_methods: methods, dismiss_stale_reviews_on_push: false, require_code_owner_review: false,
          require_last_push_approval: false, required_approving_review_count: 0, required_review_thread_resolution: false,
        },
      },
      {
        type: 'required_status_checks', parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: checks.map((check) => ({ context: check.context, integration_id: check.app_id })),
        },
      },
    ],
  };
}

export function engineRepository(overrides: Partial<FakeRepository> = {}): FakeRepository {
  return {
    id: 1001, name: 'Example.Engine', private: false, description: 'An engine', homepage: 'https://example.com',
    topics: ['engine'], default_branch: 'main', admin: true, main: true, branches: ['main'], classic: classicFor(), ...overrides,
  };
}

export function emptyRepository(overrides: Partial<FakeRepository> = {}): FakeRepository {
  return {
    id: 1002, name: 'Example.Empty', private: false, description: null, homepage: null, topics: [],
    default_branch: 'main', admin: true, main: false, branches: [], classic: null, ...overrides,
  };
}

const json = (status: number, body?: unknown, headers: Record<string, string> = {}): ProcessResult => {
  const head = [`HTTP/2.0 ${status} X`, 'Content-Type: application/json', ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)];
  return { code: status < 400 ? 0 : 1, stdout: `${head.join('\r\n')}\r\n\r\n${body === undefined ? '' : JSON.stringify(body)}`, stderr: '', found: true };
};

export class FakeGitHub {
  login = owner;
  repositories = new Map<string, FakeRepository>();
  rulesets = new Map<string, FakeRuleset[]>();
  closed: FakePull[] = [];
  open: FakePull[] = [];
  checkRuns = new Map<string, Array<{ name: string; app?: { id: number } | null }>>();
  statuses = new Map<string, Array<{ context: string }>>();
  // Replies for `${method} ${path}`, used in order before the world answers.
  replies = new Map<string, Reply[]>();
  calls: string[] = [];
  tokens: Array<string | undefined> = [];
  // Runs before each call is answered, to change the world mid-run.
  before: (method: string, path: string) => void = () => {};

  add(repository: FakeRepository, rulesets: FakeRuleset[] = []): void {
    this.repositories.set(repository.name, repository);
    this.rulesets.set(repository.name, rulesets);
  }

  reply(method: string, path: string, ...replies: Reply[]): void {
    this.replies.set(`${method} ${path}`, [...(this.replies.get(`${method} ${path}`) ?? []), ...replies]);
  }

  called(method: string, path: string): number {
    return this.calls.filter((entry) => entry === `${method} ${path}`).length;
  }

  handle(args: string[], options: ProcessOptions): ProcessResult {
    const method = args[args.indexOf('--method') + 1];
    const path = args.at(-1)!;
    this.calls.push(`${method} ${path}`);
    this.tokens.push(options.env?.GH_TOKEN);
    this.before(method, path);
    const queued = this.replies.get(`${method} ${path}`);
    if (queued?.length) {
      const reply = queued.shift()!;
      return json(reply.status, reply.body, reply.headers);
    }
    return this.answer(method, path, options.input === undefined ? undefined : JSON.parse(options.input));
  }

  private answer(method: string, path: string, input: any): ProcessResult {
    if (path === 'user') return json(200, { login: this.login });
    const match = /^repos\/([^/]+)\/([^/?]+)(?:\/(.*))?$/.exec(path);
    const repository = match && match[1] === owner ? this.repositories.get(match[2]) : undefined;
    if (!match || !repository) return json(404, { message: 'Not Found' });
    const rest = match[3] ?? '';
    const name = repository.name;
    const rulesets = this.rulesets.get(name)!;
    if (rest === '') {
      return json(200, {
        id: repository.id, name, full_name: repository.full_name ?? `${owner}/${name}`, private: repository.private,
        description: repository.description, homepage: repository.homepage, topics: repository.topics,
        default_branch: repository.default_branch, archived: false, permissions: { admin: repository.admin, push: true },
        html_url: `https://github.com/${owner}/${name}`, ...repository.noise,
      });
    }
    if (rest === 'git/ref/heads/main') {
      if (repository.main) return json(200, { ref: 'refs/heads/main' });
      return repository.branches.length ? json(404, { message: 'Not Found' }) : json(409, { message: 'Git Repository is empty.' });
    }
    if (rest === 'branches?per_page=100') return json(200, repository.branches.map((branch) => ({ name: branch })));
    if (rest === 'rulesets?per_page=100') return json(200, rulesets.map((ruleset) => ({ id: ruleset.id, name: ruleset.name, source_type: ruleset.source_type })));
    const rulesetMatch = /^rulesets\/(\d+)$/.exec(rest);
    if (rulesetMatch) {
      const ruleset = rulesets.find((entry) => entry.id === Number(rulesetMatch[1]));
      if (!ruleset) return json(404, { message: 'Not Found' });
      return json(200, {
        id: ruleset.id, name: ruleset.name, source_type: ruleset.source_type, enforcement: ruleset.enforcement, target: ruleset.target,
        conditions: { ref_name: { include: ruleset.include, exclude: ruleset.exclude } }, bypass_actors: ruleset.bypass_actors,
        rules: ruleset.rules, updated_at: new Date().toISOString(), _links: {},
      });
    }
    if (rest === 'rules/branches/main?per_page=100') {
      return json(200, rulesets.filter((ruleset) => ruleset.enforcement === 'active')
        .flatMap((ruleset) => ruleset.rules.map((rule) => ({ ...rule, ruleset_source_type: ruleset.source_type, ruleset_id: ruleset.id }))));
    }
    if (rest === 'branches/main/protection') {
      if (method === 'DELETE') {
        if (!repository.classic) return json(404, { message: 'Branch not protected' });
        repository.classic = null;
        return json(204);
      }
      if (!repository.main) return json(404, { message: 'Branch not found' });
      return repository.classic ? json(200, repository.classic) : json(404, { message: 'Branch not protected' });
    }
    if (rest.startsWith('pulls?state=closed')) return json(200, this.closed);
    if (rest.startsWith('pulls?state=open')) return json(200, this.open);
    const commit = /^commits\/([^/]+)\/(check-runs\?per_page=100|status)$/.exec(rest);
    if (commit) {
      const [, sha, kind] = commit;
      const found = kind === 'status' ? this.statuses.get(sha) : this.checkRuns.get(sha);
      if (!found) return json(422, { message: 'No commit found' });
      return json(200, kind === 'status' ? { statuses: found } : { check_runs: found });
    }
    if (rest === 'contents/README.md' && method === 'PUT') {
      if (repository.main) return json(422, { message: 'sha wasn\'t supplied' });
      if (typeof input?.content !== 'string') return json(400, { message: 'Bad' });
      repository.main = true;
      repository.branches = ['main'];
      return json(201, { content: {} });
    }
    return json(404, { message: `Unhandled ${method} ${rest}` });
  }
}

export interface TofuCall { args: string[]; adopt: string[]; token: string | undefined }

export class FakeTofu {
  state = new Set<string>();
  rulesetIds = new Map<string, number>();
  calls: TofuCall[] = [];
  // Results for a subcommand, used in order instead of running it.
  results = new Map<string, ProcessResult[]>();
  nextRulesetId = 900;
  // The plan's resource_changes for var.adopt; the world's default plans the adoption.
  planFor: (adopt: string[]) => unknown[] = () => [];
  // Changes the planned ruleset before apply writes it to GitHub.
  applyRules: (rules: FakeRuleset['rules']) => FakeRuleset['rules'] = (rules) => rules;

  commands(): string[] {
    return this.calls.map((call) => call.args[0]);
  }

  queue(subcommand: string, ...results: Array<Partial<ProcessResult>>): void {
    this.results.set(subcommand, [...(this.results.get(subcommand) ?? []), ...results.map((result) => ({ code: 0, stdout: '', stderr: '', found: true, ...result }))]);
  }
}

export interface Git { head: string; origin: string; dirty: string; fetchCode: number; calls: string[][] }

export interface World {
  root: string;
  github: FakeGitHub;
  tofu: FakeTofu;
  git: Git;
  ctx: Context & { log: MemoryLog };
  machine: Machine;
}

export const repositoryAddress = (name: string) => `module.repository["${name}"].github_repository.this`;
export const rulesetAddress = (name: string) => `module.repository["${name}"].github_repository_ruleset.main`;

export function rulesetAfter(checks: RequiredCheck[], protection: RepositoryProtection): Record<string, unknown> {
  return {
    name: 'Main', target: 'branch', enforcement: 'active', repository: 'x',
    conditions: [{ ref_name: [{ include: ['~DEFAULT_BRANCH'], exclude: [] }] }], bypass_actors: [],
    rules: [{
      deletion: true, non_fast_forward: true,
      pull_request: [{
        allowed_merge_methods: protection.allowed_merge_methods ?? ['merge', 'squash', 'rebase'], dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false, require_last_push_approval: false,
        required_approving_review_count: protection.required_approving_review_count ?? 0, required_review_thread_resolution: true,
      }],
      ...(checks.length ? {
        required_status_checks: [{
          strict_required_status_checks_policy: protection.strict_required_checks ?? false,
          required_check: checks.map((check) => ({ context: check.context, integration_id: check.integration_id })),
        }],
      } : {}),
    }],
  };
}

// The changes a correct adoption plan holds for one record, given what the state holds.
export function adoptionChanges(record: AdoptionRecord, protection: RepositoryProtection, state: ReadonlySet<string>, rulesetIds: ReadonlyMap<string, number>): unknown[] {
  const { name } = record;
  const repositoryInState = state.has(repositoryAddress(name));
  const rulesetInState = state.has(rulesetAddress(name));
  const after = rulesetAfter(record.checks, protection);
  return [
    repositoryInState
      ? { address: repositoryAddress(name), mode: 'managed', change: { actions: ['no-op'], before: { repo_id: record.id }, after: { repo_id: record.id } } }
      : { address: repositoryAddress(name), mode: 'managed', change: { actions: ['update'], importing: { id: name }, before: { repo_id: record.id }, after: { repo_id: record.id } } },
    rulesetInState
      ? { address: rulesetAddress(name), mode: 'managed', change: { actions: ['update'], before: { ruleset_id: String(rulesetIds.get(name)) }, after, after_unknown: {} } }
      : record.main_ruleset_id === null
        ? { address: rulesetAddress(name), mode: 'managed', change: { actions: ['create'], before: null, after, after_unknown: { ruleset_id: true } } }
        : { address: rulesetAddress(name), mode: 'managed', change: { actions: ['update'], importing: { id: `${name}:${record.main_ruleset_id}` }, before: {}, after, after_unknown: {} } },
  ];
}

function githubRules(after: any): FakeRuleset['rules'] {
  const rules = after.rules[0];
  const status = rules.required_status_checks?.[0];
  return [
    { type: 'deletion' }, { type: 'non_fast_forward' },
    { type: 'pull_request', parameters: rules.pull_request[0] },
    ...(status ? [{
      type: 'required_status_checks', parameters: {
        strict_required_status_checks_policy: status.strict_required_status_checks_policy,
        required_status_checks: status.required_check.map((check: RequiredCheck) => ({ context: check.context, integration_id: check.integration_id })),
      },
    }] : []),
  ];
}

export const passphrase = 'a-test-passphrase-of-length';

export function adoptionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = testEnv({ GITHUB_TOKEN: 'test-token', TF_VAR_state_passphrase: passphrase, ...overrides });
  for (const name of ['GH_TOKEN', 'GITHUB_OWNER', 'GITHUB_ORGANIZATION', 'GITHUB_BASE_URL', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'TF_VAR_adopt']) {
    if (!(name in overrides)) delete env[name];
  }
  return env;
}

export function testMachine(overrides: Partial<Machine> = {}): Machine {
  return { host, pid: 4242, alive: () => false, isTTY: true, now: () => new Date('2026-12-12T10:00:00Z'), ...overrides };
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJsonFile<T = any>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function createWorld(t: TestContext, repositories: Array<[FakeRepository, FakeRuleset[]]> = [[engineRepository(), [mainRuleset(77)]]]): World {
  const root = join(tempDir(t), 'checkout');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(root, 'repositories', owner), { recursive: true });
  writeJson(join(root, '.adoption', 'host.json'), { host, since: '2026-12-01T00:00:00Z', state_serial: 1, state_lineage: 'lineage' });
  writeJson(join(root, 'config', 'adoptions.json'), { preexisting: ['SubZeroDev.GitHub'], adoptions: [] });
  writeJson(join(root, 'config', 'adoption-exclusions.json'), { repositories: [{ owner, name: 'Excluded.Repo', id: 555, baseline: {} }] });
  writeJson(join(root, 'terraform.tfstate'), { version: 4, serial: 7, lineage: 'lineage' });

  const github = new FakeGitHub();
  for (const [repository, rulesets] of repositories) github.add(repository, rulesets);
  github.closed = [{ merged_at: '2026-12-01T00:00:00Z', head: { sha: 'head1' }, merge_commit_sha: 'merge1' }];
  github.checkRuns.set('head1', [{ name: 'engine / Result', app: { id: 15368 } }, { name: 'docs / Build', app: { id: 15368 } }]);
  github.statuses.set('head1', []);
  github.checkRuns.set('merge1', []);
  github.statuses.set('merge1', []);

  const tofu = new FakeTofu();
  tofu.planFor = (adopt) => adopt.flatMap((name) => {
    const record = readAdoptions(root).adoptions.find((entry) => entry.name === name)!;
    const snapshot = readJsonFile<Snapshot>(join(root, '.adoption', 'snapshots', owner, `${name}.json`));
    return adoptionChanges(record, protectionFor(snapshot.effective_protection, record.reductions), tofu.state, tofu.rulesetIds);
  });
  const git: Git = { head: 'abc', origin: 'abc', dirty: '', fetchCode: 0, calls: [] };

  const result = (stdout = '', code = 0, stderr = ''): ProcessResult => ({ code, stdout, stderr, found: true });
  const runTofu = (args: string[], options: ProcessOptions): ProcessResult => {
    const rest = args.filter((arg) => !arg.startsWith('-chdir='));
    const adopt = JSON.parse(options.env?.TF_VAR_adopt ?? '[]') as string[];
    tofu.calls.push({ args: rest, adopt, token: options.env?.GITHUB_TOKEN });
    const queued = tofu.results.get(rest[0]);
    if (queued?.length) return queued.shift()!;
    switch (rest[0]) {
      case 'state': return result([...tofu.state].join('\n'));
      case 'plan': {
        const out = rest.find((arg) => arg.startsWith('-out='))!.slice('-out='.length);
        writeFileSync(out, JSON.stringify({ resource_changes: tofu.planFor(adopt) }));
        return result('Plan: 0 to add.');
      }
      case 'show': return result(readFileSync(rest.at(-1)!, 'utf8'));
      case 'apply': {
        const plan = readJsonFile<{ resource_changes: any[] }>(rest.at(-1)!);
        for (const change of plan.resource_changes) {
          const name = /\["([^"]+)"\]/.exec(change.address)![1];
          tofu.state.add(change.address);
          if (change.address !== rulesetAddress(name)) continue;
          const rulesets = github.rulesets.get(name)!;
          const id = change.change.importing ? Number(change.change.importing.id.split(':')[1])
            : tofu.rulesetIds.get(name) ?? tofu.nextRulesetId++;
          tofu.rulesetIds.set(name, id);
          const ruleset = mainRuleset(id);
          ruleset.rules = tofu.applyRules(githubRules(change.change.after));
          github.rulesets.set(name, [...rulesets.filter((entry) => entry.id !== id), ruleset]);
        }
        return result('Apply complete!');
      }
      case 'output': return result(JSON.stringify(Object.fromEntries([...tofu.rulesetIds].map(([name, id]) => [name, { ruleset_id: String(id) }]))));
      default: return result('', 1, `unexpected tofu ${rest.join(' ')}`);
    }
  };
  const runGit = (args: string[]): ProcessResult => {
    const rest = args.slice(2);
    git.calls.push(rest);
    if (rest[0] === 'fetch') return result('', git.fetchCode, git.fetchCode ? 'fetch failed' : '');
    if (rest.join(' ') === 'rev-parse HEAD') return result(`${git.head}\n`);
    if (rest.join(' ') === 'rev-parse origin/main') return result(`${git.origin}\n`);
    if (rest[0] === 'status') return result(git.dirty);
    return result('', 1, 'unexpected git');
  };
  const run: Runner = (command, args, options = {}) => {
    if (command === 'gh') return github.handle(args, options);
    if (command === 'tofu') return runTofu(args, options);
    if (command === 'git') return runGit(args);
    return { code: 1, stdout: '', stderr: '', found: false };
  };
  const ctx = { root, env: adoptionEnv(), run, runCommand: () => result(), log: memoryLog() };
  return { root, github, tofu, git, ctx, machine: testMachine() };
}
