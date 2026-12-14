// Shared fixtures for the test suite: throwaway folders and git repositories, a memory
// log, and a recording stand-in for tofu. Nothing here touches the real repositories/
// folder, the real OpenTofu state, or GitHub.

import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { Context } from '../scripts/lib/context.ts';
import { moduleAddress } from '../scripts/lib/owners.ts';
import type { Owner } from '../scripts/lib/owners.ts';
import type { Log } from '../scripts/lib/log.ts';
import { findExecutable, formatCommand, run, runCommand } from '../scripts/lib/process.ts';
import type { CommandRunner, ProcessResult, Runner } from '../scripts/lib/process.ts';

export const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

// A fresh folder, removed when the test ends.
export function tempDir(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'subzerodev-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// A copy of scripts/ with an empty repositories/The-Running-Dev/ beside it, for tests that
// run an entry point's CLI. It is a state host for this machine (a primary checkout's .git
// folder and .adoption/host.json), with no adoption records, so the run lock and the
// AdoptionPending check pass.
// A primary checkout on this host, with no state yet and no adoptions: what
// new-repository.ts and new-project.ts need before they plan.
export function stateHostRoot(root: string): string {
  mkdirSync(join(root, 'repositories', 'The-Running-Dev'), { recursive: true });
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, '.adoption'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, '.adoption', 'host.json'),
    `${JSON.stringify({ host: hostname(), since: '2026-12-01T00:00:00Z', state_serial: null, state_lineage: null })}\n`);
  writeFileSync(join(root, 'config', 'adoptions.json'), `${JSON.stringify({ preexisting: [], adoptions: [] })}\n`);
  writeFileSync(join(root, 'config', 'adoption-exclusions.json'), `${JSON.stringify({ repositories: [] })}\n`);
  return root;
}

export function testRoot(t: TestContext): string {
  const root = stateHostRoot(join(tempDir(t), 'root'));
  cpSync(join(repositoryRoot, 'scripts'), join(root, 'scripts'), { recursive: true });
  return root;
}

export interface MemoryLog extends Log {
  lines: string[];
  text(): string;
}

export function memoryLog(): MemoryLog {
  const lines: string[] = [];
  return {
    lines,
    text: () => lines.join('\n'),
    step: (message) => { lines.push(`==> ${message}`); },
    success: (message) => { lines.push(`[OK] ${message}`); },
    warn: (message) => { lines.push(`[WARN] ${message}`); },
    info: (message) => { lines.push(message); },
  };
}

export function git(cwd: string, ...args: string[]): string {
  const result = run('git', ['-C', cwd, ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// A git repository on main; with commit it has one commit.
export function createGitRepository(path: string, options: { commit?: boolean; bare?: boolean } = {}): void {
  mkdirSync(path, { recursive: true });
  if (options.bare) {
    const result = run('git', ['init', '--quiet', '--bare', '--initial-branch=main', path]);
    if (result.code !== 0) throw new Error(result.stderr);
    return;
  }
  git(path, 'init', '--quiet', '--initial-branch=main');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'user.email', 'test@example.com');
  git(path, 'config', 'core.autocrlf', 'false');
  if (options.commit) {
    writeFileSync(join(path, 'README.md'), '# Test\n');
    git(path, 'add', 'README.md');
    git(path, 'commit', '--quiet', '-m', 'First');
  }
}

export interface TofuCall {
  command: string;
  args: string[];
  bootstrap: string | undefined;
  githubToken: string | undefined;
  planPath: string | undefined;
  planJson: string | undefined;
  stdio: 'inherit' | undefined;
}

export interface GraphifyCall {
  args: string[];
  cwd: string | undefined;
}

export interface TofuMock {
  calls: TofuCall[];
  graphifyCalls: GraphifyCall[];
  resourceChanges: unknown[];
  // Distinct resource_changes arrays, one per plan, before resourceChanges applies.
  plans: unknown[][];
  savedPlans: Map<string, string>;
  // tofu subcommands, 'gh', or graphify command lines such as 'graphify update .', mapped
  // to the exit code they fail with.
  exitCodes: Record<string, number>;
  ghCalls: number;
  // The `gh api` paths read, each with the GH_TOKEN it was given.
  apiCalls: Array<{ path: string; token: string | undefined }>;
  repositoryName: string;
  cloneUrl: string;
  ghToken: string;
  // The owner GitHub holds repositoryName under, and what repos/<owner>/<repositoryName>
  // answers: its id and full_name.
  repositoryOwner: string;
  repositoryId: number;
  fullName: string | undefined;
  // What `output -json repositories` gives repositoryName: its owner and Main ruleset id.
  outputOwner: string;
  rulesetId: number | string | null;
  commands(): string[];
}

// Records every tofu call with its subcommand, arguments, and the bootstrap variable it
// was given. `plan` saves its resource_changes as plan JSON under its -out path, so show
// and apply record the exact saved plan; `output` returns cloneUrl as the http_clone_url
// of repositoryName, owned by outputOwner with Main ruleset rulesetId. `gh auth token` returns
// ghToken; `gh api repos/<repositoryOwner>/<repositoryName>` answers repositoryId and fullName,
// and any other `gh api` path 404. graphify calls are recorded too:
// `update .` writes graphify-out/GRAPH_REPORT.md and `hook install` appends the merge-driver
// line to .gitattributes, as Graphify does. Every other command really runs.
export function tofuMock(options: { repositoryName?: string; cloneUrl?: string; owner?: string } = {}): { mock: TofuMock; runner: Runner } {
  const owner = options.owner ?? 'The-Running-Dev';
  const mock: TofuMock = {
    calls: [],
    graphifyCalls: [],
    resourceChanges: [],
    plans: [],
    savedPlans: new Map(),
    exitCodes: {},
    ghCalls: 0,
    apiCalls: [],
    repositoryName: options.repositoryName ?? '',
    cloneUrl: options.cloneUrl ?? '',
    ghToken: 'test-token',
    repositoryOwner: owner,
    repositoryId: 4242,
    fullName: undefined,
    outputOwner: owner,
    rulesetId: 3131,
    commands: () => mock.calls.map((call) => call.command),
  };

  const result = (code: number, stdout = ''): ProcessResult => ({ code, stdout, stderr: code ? `tofu failed with ${code}` : '', found: true });

  const runner: Runner = (command, args, processOptions = {}) => {
    if (command === 'gh' && args[0] === 'auth' && args[1] === 'token') {
      mock.ghCalls += 1;
      return mock.exitCodes.gh ? result(mock.exitCodes.gh) : result(0, `${mock.ghToken}\n`);
    }
    if (command === 'gh' && args[0] === 'api') {
      const path = args.at(-1)!;
      mock.apiCalls.push({ path, token: processOptions.env?.GH_TOKEN });
      if (mock.exitCodes['gh api']) return result(mock.exitCodes['gh api']);
      const http = (status: number, body: unknown) => result(0, `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`);
      if (path !== `repos/${mock.repositoryOwner}/${mock.repositoryName}`) return http(404, { message: 'Not Found' });
      return http(200, {
        id: mock.repositoryId, name: mock.repositoryName, full_name: mock.fullName ?? `${mock.repositoryOwner}/${mock.repositoryName}`,
        private: false, default_branch: 'main', permissions: { admin: true },
      });
    }
    if (command === 'graphify') {
      const cwd = processOptions.cwd;
      mock.graphifyCalls.push({ args, cwd });
      const code = mock.exitCodes[`graphify ${args.join(' ')}`] ?? 0;
      if (code !== 0 || !cwd) return result(code);
      if (args.join(' ') === 'update .') {
        mkdirSync(join(cwd, 'graphify-out'), { recursive: true });
        writeFileSync(join(cwd, 'graphify-out', 'GRAPH_REPORT.md'), '# Graph Report\n');
      }
      if (args.join(' ') === 'hook install') appendFileSync(join(cwd, '.gitattributes'), 'graphify-out/graph.json merge=graphify\n');
      return result(0);
    }
    if (command !== 'tofu') return run(command, args, processOptions);

    const subcommand = args.filter((arg) => !arg.startsWith('-chdir='))[0];
    const planPath = subcommand === 'plan'
      ? args.find((arg) => arg.startsWith('-out='))?.replace(/^-out=/, '')
      : subcommand === 'show' || subcommand === 'apply' ? args.at(-1) : undefined;
    mock.calls.push({
      command: subcommand,
      args,
      bootstrap: processOptions.env?.TF_VAR_bootstrap_repositories,
      githubToken: processOptions.env?.GITHUB_TOKEN,
      planPath,
      planJson: planPath ? mock.savedPlans.get(planPath) : undefined,
      stdio: processOptions.stdio,
    });

    const code = mock.exitCodes[subcommand] ?? 0;
    if (code !== 0) return result(code);
    switch (subcommand) {
      case 'plan': {
        const changes = mock.plans.length ? mock.plans.shift() : mock.resourceChanges;
        const json = JSON.stringify({ resource_changes: changes });
        mock.savedPlans.set(planPath!, json);
        writeFileSync(planPath!, json);
        return result(0);
      }
      case 'show': return result(0, readFileSync(planPath!, 'utf8'));
      case 'output': return result(0, JSON.stringify({
        [mock.repositoryName]: { owner: mock.outputOwner, http_clone_url: mock.cloneUrl, ruleset_id: mock.rulesetId },
      }));
      default: return result(0);
    }
  };
  return { mock, runner };
}

export interface CommandCall {
  // As formatCommand shows it, such as 'npm test'.
  command: string;
  cwd: string | undefined;
}

// Records the project commands it is asked to run; each exits with exitCodes[command] or 0.
export function commandMock(exitCodes: Record<string, number> = {}): { calls: CommandCall[]; runCommand: CommandRunner } {
  const calls: CommandCall[] = [];
  return {
    calls,
    runCommand: (command, options = {}) => {
      const display = formatCommand(command);
      calls.push({ command: display, cwd: options.cwd });
      return { code: exitCodes[display] ?? 0, stdout: '', stderr: '', found: true };
    },
  };
}

// A PATH whose first folder holds a do-nothing tofu, so the availability check passes;
// the calls themselves go to tofuMock.
export function pathWithTofu(t: TestContext): string {
  const bin = join(tempDir(t), 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tofu'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'tofu.cmd'), '@exit /b 0\r\n');
  return `${bin}${delimiter}${testEnv().PATH}`;
}

// A PATH whose first folder holds a do-nothing graphify, so the scripts build the code
// graph; the calls themselves go to tofuMock.
export function pathWithGraphify(t: TestContext): string {
  const bin = join(tempDir(t), 'graphify-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'graphify'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'graphify.cmd'), '@exit /b 0\r\n');
  return `${bin}${delimiter}${testEnv().PATH}`;
}

// The scripts' environment without the variables they read, plus any overrides. Graphify
// is optional and installed on some machines only, so its folders are left off PATH; a
// test that wants it uses pathWithGraphify.
export function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ['TF_VAR_state_passphrase', 'TF_VAR_bootstrap_repositories', 'GITHUB_TOKEN']) delete env[name];
  const path = (env.PATH ?? env.Path ?? '').split(delimiter).filter((dir) => !findExecutable('graphify', { PATH: dir })).join(delimiter);
  delete env.Path;
  return { ...env, PATH: path, ...overrides };
}

export function testContext(root: string, overrides: Partial<Context> = {}): Context & { log: MemoryLog } {
  const log = memoryLog();
  return { root, env: testEnv(), run, runCommand, ...overrides, log: (overrides.log as MemoryLog | undefined) ?? log };
}

// The plans the always-on guard accepts for creating name: Create (with --path the ruleset
// starts disabled; with publish the release environment and its policies too), then with
// --path the ruleset's Activate, under owner's module. Set them as tofuMock's plans.
export function acceptedPlans(name: string, options: { withPath: boolean; publish?: boolean; owner?: Owner }): unknown[][] {
  const module = moduleAddress(options.owner ?? 'The-Running-Dev', name);
  const change = (address: string, actions: string[], fields: Record<string, unknown>) =>
    ({ address, mode: 'managed', change: { actions, before: null, after: {}, ...fields } });
  const main = { name: 'Main', repository: name, target: 'branch', rules: [{ deletion: true, non_fast_forward: true }] };
  const create = [
    change(`${module}.github_repository.this`, ['create'], { after: { name } }),
    change(`${module}.github_repository_ruleset.main`, ['create'], { after: { ...main, enforcement: options.withPath ? 'disabled' : 'active' } }),
    ...(options.publish ? [
      change(`${module}.github_repository_environment.release[0]`, ['create'], { after: { repository: name, environment: 'release' } }),
      change(`${module}.github_repository_environment_deployment_policy.release_branch[0]`, ['create'],
        { after: { repository: name, environment: 'release', branch_pattern: 'main', tag_pattern: null } }),
      change(`${module}.github_repository_environment_deployment_policy.release_tag[0]`, ['create'],
        { after: { repository: name, environment: 'release', branch_pattern: null, tag_pattern: 'v*' } }),
    ] : []),
  ];
  if (!options.withPath) return [create];
  const activate = [change(`${module}.github_repository_ruleset.main`, ['update'], {
    before: { ...main, id: '123', enforcement: 'disabled' },
    after: { ...main, id: '123', enforcement: 'active' },
    after_unknown: { id: false, rules: [{ deletion: false }] },
  })];
  return [create, activate];
}
