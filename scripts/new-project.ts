// Scaffolds a new project locally, then creates its GitHub repository and pushes it.
//
// 1. Writes the project into --path: directory structure, .gitignore, .gitattributes,
//    .env.example, README.md, docs/architecture.md, the first ADR, CLAUDE.md and/or
//    AGENTS.md, and the language starter (scripts/starters/<language>.ts).
// 2. Optionally runs the build and test commands and reports the result.
// 3. Builds the Graphify code graph when graphify is on PATH (and with --graphify-hook
//    installs its rebuild hook), then initializes git on main and commits the scaffold.
// 4. Runs new-repository.ts with the path, which creates the repository with the standard
//    settings, pushes main, and switches the Main ruleset on.
//
// Unless --local-only, it runs only on the state host's primary checkout, holds
// .adoption/run.lock from before step 1 to the end, and refuses while any adoption is not
// complete (AdoptionPending).
//
// Without --language the implementation language stays undecided: the common files are
// written without any commands, and no starter or validation runs. Add the language
// later with add-project-language.ts.
//
// --publish creates the repository with its release environment and prints what to do by
// hand. The C# starter's workflow publishes to nuget.org through trusted publishing; the
// Node starter names the package @absolutezerodev/<name without "SubZeroDev.", hyphenated> and adds release.yml, which
// publishes it to npmjs.com and GitHub Packages from a v* tag.
//
// --owner creates the repository under The-Running-Dev (the default) or AbsoluteZeroDev.
// --visibility private under The-Running-Dev is refused (PlanForbidden) before anything is
// written.
//
// --adopt starts from the folder at --path instead: every file it has is kept, only the
// missing scaffold files are added, and the ones that differ are listed. Git and main are
// initialized when absent, no build or test runs, and nothing is committed while a file
// looks like a secret; --allow-secret <path> names one that is safe to publish. A folder with
// an origin remote is refused unless --branch <name> and --local-only are given: the missing
// files are then committed on that new branch, for a pull request.
//
// --local-only stops after step 3. --plan-only runs steps 1-3 and shows the OpenTofu plan
// without applying it; the scaffold stays on disk, and new-repository.ts --path can
// publish it later.
//
//   node scripts/new-project.ts --name SubZeroDev.Thing --language node --description 'Does a thing'
//   node scripts/new-project.ts --name SubZeroDev.Thing --language csharp --local-only
//   node scripts/new-project.ts --name SubZeroDev.Thing --local-only

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertNoAdoptionPending } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { choiceOption, listOption, parseOptions, requiredOption } from './lib/options.ts';
import { definitionPath, ownerOption, owners } from './lib/owners.ts';
import type { Owner } from './lib/owners.ts';
import type { CommandLine } from './lib/process.ts';
import {
  assertCommandAvailable, assertName, buildCodeGraph, createInitialCommit, createProjectStructure, initializeProjectGit,
  languageCommands, languages, runLanguageStarter, runNative, testProjectCommand, writeAdr, writeAgentsInstructions,
  writeArchitecture, writeClaudeInstructions, writeEnvExample, writeGitattributes, writeGitignore, writeReadme,
} from './lib/project.ts';
import type { Commands, Language } from './lib/project.ts';
import { writeRepositoryFiles } from './lib/repository-files.ts';
import { writeProjectFile } from './lib/files.ts';
import { defaultOwner, npmScope } from './lib/publishing.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine, RunLock } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';
import { assertNoSecrets } from './lib/secrets.ts';
import { assertVisibilityAllowed, createRepositoryLocked } from './new-repository.ts';

export const clients = ['both', 'claude-code', 'codex'] as const;
export type Client = (typeof clients)[number];

export interface ProjectOptions {
  name: string;
  // The owner the repository is created under; The-Running-Dev when left out (D21).
  owner?: Owner;
  // Omit to defer the choice; add-project-language.ts applies it later.
  language?: Language;
  // Project folder. Defaults to a sibling of this repository named after the project.
  path?: string;
  description?: string;
  visibility?: 'public' | 'private';
  topics?: string[];
  // "context" or "context@integration_id".
  requiredChecks?: string[];
  client?: Client;
  // Commit identity for this repository only; the global git config is used when omitted.
  gitUserName?: string;
  gitUserEmail?: string;
  skipLanguageStarter?: boolean;
  skipValidation?: boolean;
  // Also install Graphify's post-commit rebuild hook. Requires graphify on PATH.
  graphifyHook?: boolean;
  // Scaffold and commit, but do not create the GitHub repository.
  localOnly?: boolean;
  // Scaffold and commit, then show the GitHub plan without applying it.
  planOnly?: boolean;
  // Publish from a release environment: nuget.org for C#, npmjs and GitHub Packages for Node.
  publish?: boolean;
  // Start from the folder at path: keep its files, add only what is missing.
  adopt?: boolean;
  // With adopt, on a repository that has an origin: add the missing files on this new branch.
  branch?: string;
  // Files the caller has checked that only look like secrets.
  allowSecrets?: string[];
}

export function createProject(options: ProjectOptions, ctx: Context, machine: Machine = defaultMachine()): void {
  const { name, language, localOnly = false } = options;
  const { root, log } = ctx;
  assertName(name);
  const commands = language ? languageCommands(language) : undefined;
  let lock: RunLock | undefined;

  // Everything that can stop the run is checked before anything is written.
  assertCommandAvailable('git', 'Install Git and make sure it is on PATH.', ctx.env);
  if (options.graphifyHook) assertCommandAvailable('graphify', 'Install Graphify, or leave out --graphify-hook.', ctx.env);

  const path = resolve(options.path ?? join(dirname(root), name));
  if (options.branch && !(options.adopt && localOnly)) throw new Error('--branch goes with --adopt and --local-only.');
  if (options.adopt) assertAdoptable(ctx.run, path, options);
  else if (existsSync(path)) throw new Error(`${path} already exists. Choose another --path, pass --adopt to keep its files, or publish it with new-repository.ts --path.`);

  if (!localOnly) {
    assertVisibilityAllowed(options.owner ?? defaultOwner, options.visibility ?? 'public');
    assertCommandAvailable('tofu', 'Install OpenTofu: https://opentofu.org/docs/intro/install/', ctx.env);
    const passphrase = ctx.env.TF_VAR_state_passphrase;
    if (!passphrase || passphrase.length < 16) {
      throw new Error('Set TF_VAR_state_passphrase (16+ characters) before running, or pass --local-only.');
    }
    for (const owner of owners) {
      if (existsSync(definitionPath(root, owner, name))) {
        throw new Error(`repositories/${owner}/${name}.yaml already exists; ${name} is already managed here.`);
      }
    }
    // Held to the end: the scaffold is written only once this run may change the state.
    lock = acquireRunLock(root, 'new-project', machine, log);
  }

  try {
    if (!localOnly) assertNoAdoptionPending(root);
    scaffoldAndCreate(options, ctx, path, commands);
  } finally {
    lock?.release();
  }
}

function scaffoldAndCreate(options: ProjectOptions, ctx: Context, path: string, commands: Commands | undefined): void {
  const { name, localOnly = false, planOnly = false, visibility = 'public' } = options;
  const { log } = ctx;
  const requiredChecks = options.adopt ? adoptFolder(options, ctx, path, commands) : scaffoldFolder(options, ctx, path, commands);

  if (options.branch) {
    log.success(`Push ${options.branch} and open a pull request.`);
    return;
  }

  if (localOnly) {
    log.success(`${name} scaffolded at ${path}. Publish it later with: node scripts/new-repository.ts --name ${name}${options.owner && options.owner !== defaultOwner ? ` --owner ${options.owner}` : ''} --path '${path}'${options.publish ? ' --publish' : ''}${requiredChecks?.map((check) => ` --required-check '${check}'`).join('') ?? ''}${visibility === 'private' ? ' --visibility private' : ''}`);
    return;
  }

  createRepositoryLocked({
    name,
    owner: options.owner,
    description: options.description,
    visibility: options.visibility,
    topics: options.topics,
    requiredChecks,
    path,
    planOnly,
    publish: options.publish,
  }, ctx);

  log.success(planOnly ? `Plan shown, nothing applied. ${name} stays scaffolded at ${path}.` : `${name} created and pushed from ${path}`);
}

// Writes the common files and the language starter into folder.
function writeScaffold(options: ProjectOptions, ctx: Context, folder: string, commands: Commands | undefined): void {
  const { name, language, client = 'both', visibility = 'public' } = options;
  const { log } = ctx;
  createProjectStructure(folder);
  writeGitignore(folder, language);
  writeGitattributes(folder);
  writeEnvExample(folder);
  writeReadme(folder, name, commands, visibility);
  writeRepositoryFiles(folder, visibility, language);
  writeArchitecture(folder, name);
  writeAdr(folder);
  if (client !== 'codex') writeClaudeInstructions(folder, name, commands);
  if (client !== 'claude-code') writeAgentsInstructions(folder, name, commands);
  log.success('Common files written');

  if (!language) {
    log.warn(`Implementation language deferred: no starter, no commands, and no build or test validation. Add it later with: node scripts/add-project-language.ts --path '${folder}' --language <language>`);
  } else if (!options.skipLanguageStarter) {
    runLanguageStarter(log, language, folder, name, { publish: options.publish, visibility, owner: options.owner });
  }
}

// Dependabot waits this long after a release before it uses it, unless the configuration says
// otherwise. A lockfile that pins anything newer stops its first npm update.
const dependabotCooldownDays = 3;

// CI installs from the lockfile and fails on a tree the install changed, so it is committed.
function writeLockfile(ctx: Context, path: string): void {
  const before = new Date(Date.now() - dependabotCooldownDays * 24 * 60 * 60 * 1000).toISOString();
  if (!testProjectCommand(ctx.runCommand, ctx.log, path, ['npm', 'install', '--package-lock-only', '--ignore-scripts', `--before=${before}`])) {
    ctx.log.warn('package-lock.json was not written. Run npm install and commit it before CI can pass.');
  }
}

// Scaffolds a new folder and commits it. Returns the checks the repository requires.
function scaffoldFolder(options: ProjectOptions, ctx: Context, path: string, commands: Commands | undefined): string[] | undefined {
  const { name, language } = options;
  const { log } = ctx;

  log.step(`Scaffolding ${name} (${language ?? 'language deferred'}) in ${path}`);
  mkdirSync(path, { recursive: true });
  initializeProjectGit(ctx.run, log, path, options.gitUserName, options.gitUserEmail);
  writeScaffold(options, ctx, path, commands);

  // Before the build, which installs exactly what the lockfile pins.
  if (language === 'node' && !options.skipLanguageStarter) writeLockfile(ctx, path);

  if (commands && !options.skipValidation) {
    const install: CommandLine = language === 'node' ? ['npm', 'ci'] : commands.install;
    if ([install, commands.build, commands.test].every((command) => testProjectCommand(ctx.runCommand, log, path, command))) {
      log.success('Build and tests passed');
    } else {
      log.warn('The install, build or tests did not pass.');
    }
  }

  // After the starter, so the graph has the code; before the commit, which .gitignore keeps graphify-out/ out of.
  buildCodeGraph(ctx.run, log, path, ctx.env, options.graphifyHook);

  log.step('Committing the scaffold');
  createInitialCommit(ctx.run, path);
  log.success('Initial commit created on main');
  return withDefaultChecks(options);
}

// What --adopt needs of the folder, checked before anything is written.
function assertAdoptable(run: Context['run'], path: string, options: ProjectOptions): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`--adopt needs a folder; ${path} is not one.`);
  if (options.publish && options.language === 'node' && existsSync(join(path, 'package.json'))) {
    const { name } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as { name?: string };
    if (!name?.startsWith(`${npmScope}/`)) throw new Error(`${path}/package.json is named ${name ?? '(nothing)'}; a published package is named ${npmScope}/<name>. Rename it, then run again.`);
  }
  const origin = existsSync(join(path, '.git')) && run('git', ['-C', path, 'remote', 'get-url', 'origin']).code === 0;
  if (options.branch && !origin) throw new Error(`--branch is for a repository with an origin remote; ${path} has none.`);
  if (!existsSync(join(path, '.git'))) return;
  if (origin && !options.branch) {
    throw new Error(`${path} already has an origin remote. Manage that repository with adopt:prepare and adopt:apply, and add missing files with --branch.`);
  }
  if (run('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'HEAD']).code !== 0) return;
  const branch = run('git', ['-C', path, 'branch', '--show-current']).stdout.trim();
  if (branch !== 'main') throw new Error(`${path} is on ${branch || 'a detached commit'}; check out main, then run again.`);
  if (run('git', ['-C', path, 'status', '--porcelain']).stdout.trim()) {
    throw new Error(`${path} has uncommitted changes. Commit or remove them, then run again.`);
  }
}

// Adds what an existing folder is missing, keeps every file it has, and commits after the
// secret check. No build or test runs: that would execute the folder's own code.
function adoptFolder(options: ProjectOptions, ctx: Context, path: string, commands: Commands | undefined): string[] | undefined {
  const { name, language } = options;
  const { log } = ctx;
  log.step(`Adopting ${path} as ${name} (${language ?? 'language deferred'})`);
  // main is published and protected, so the files go on a branch for a pull request.
  if (options.branch) runNative(ctx.run, 'git', ['-C', path, 'switch', '--quiet', '-c', options.branch]);

  const added: string[] = [];
  const kept: string[] = [];
  const staging = mkdtempSync(join(tmpdir(), 'scaffold-'));
  try {
    writeScaffold(options, ctx, staging, commands);
    for (const directory of ['src', 'tests']) writeProjectFile(staging, `${directory}/.gitkeep`, '');
    const files = readdirSync(staging, { recursive: true, encoding: 'utf8' })
      .map((relative) => relative.replace(/\\/g, '/'))
      .filter((relative) => statSync(join(staging, relative)).isFile())
      // A directory the folder already has needs no placeholder.
      .filter((relative) => !relative.endsWith('/.gitkeep') || !existsSync(join(path, dirname(relative))))
      .sort();
    for (const relative of files) {
      const target = join(path, relative);
      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(join(staging, relative), target);
        added.push(relative);
      } else if (!readFileSync(target).equals(readFileSync(join(staging, relative)))) {
        kept.push(relative);
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  for (const relative of added) log.info(`  added  ${relative}`);
  if (kept.length) log.warn(`Kept as they were, though the scaffold differs:\n  - ${kept.join('\n  - ')}`);

  if (!existsSync(join(path, '.git'))) runNative(ctx.run, 'git', ['-C', path, 'init', '--initial-branch=main']);
  const hasCommits = ctx.run('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'HEAD']).code === 0;
  if (!hasCommits) runNative(ctx.run, 'git', ['-C', path, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  if (options.gitUserName) runNative(ctx.run, 'git', ['-C', path, 'config', 'user.name', options.gitUserName]);
  if (options.gitUserEmail) runNative(ctx.run, 'git', ['-C', path, 'config', 'user.email', options.gitUserEmail]);

  const wroteLockfile = language === 'node' && added.includes('package.json') && !existsSync(join(path, 'package-lock.json'));
  if (wroteLockfile) writeLockfile(ctx, path);

  try {
    // With --branch the history is already published, and the commit holds only scaffold files.
    if (!options.branch) assertNoSecrets(ctx.run, path, options.allowSecrets);
  } catch (error) {
    // Taken back out, so the folder is as it was and the next run can start.
    for (const relative of [...added, ...(wroteLockfile ? ['package-lock.json'] : [])]) rmSync(join(path, relative), { force: true });
    throw error;
  }
  if (ctx.run('git', ['-C', path, 'status', '--porcelain']).stdout.trim()) {
    createInitialCommit(ctx.run, path, hasCommits ? 'Add the project scaffold' : 'Initial commit');
    log.success(`Committed on ${options.branch ?? 'main'}`);
  }

  // A kept workflow may never report the default check, and the ruleset would then block every merge.
  const workflow = language && starterWorkflows[language];
  if (workflow && kept.includes(workflow) && !options.requiredChecks?.length) {
    log.warn(`No required check: ${workflow} is your own. Name its check with --required-check.`);
    return undefined;
  }
  return withDefaultChecks(options);
}

// The check each starter's workflow reports, from GitHub Actions (integration 15368).
const starterChecks: Partial<Record<Language, string>> = { node: 'ci / Result@15368', csharp: 'dotnet / Result@15368', rust: 'ci / Result@15368' };

const starterWorkflows: Partial<Record<Language, string>> = { node: '.github/workflows/ci.yml', csharp: '.github/workflows/dotnet.yml', rust: '.github/workflows/ci.yml' };

// Checks the caller names replace the default.
function withDefaultChecks({ language, skipLanguageStarter, requiredChecks }: ProjectOptions): string[] | undefined {
  const check = language && !skipLanguageStarter ? starterChecks[language] : undefined;
  return requiredChecks?.length || !check ? requiredChecks : [check];
}

export const cliOptions = {
  name: { type: 'string' },
  owner: { type: 'string' },
  language: { type: 'string' },
  path: { type: 'string' },
  description: { type: 'string' },
  visibility: { type: 'string' },
  topics: { type: 'string', multiple: true },
  'required-check': { type: 'string', multiple: true },
  client: { type: 'string' },
  'git-user-name': { type: 'string' },
  'git-user-email': { type: 'string' },
  'skip-language-starter': { type: 'boolean' },
  'skip-validation': { type: 'boolean' },
  'graphify-hook': { type: 'boolean' },
  'local-only': { type: 'boolean' },
  'plan-only': { type: 'boolean' },
  publish: { type: 'boolean' },
  adopt: { type: 'boolean' },
  branch: { type: 'string' },
  'allow-secret': { type: 'string', multiple: true },
} as const;

export function run(args: string[], ctx: Context = defaultContext()): void {
  const values = parseOptions(cliOptions, args);
  createProject({
    name: requiredOption(values.name, 'name'),
    owner: ownerOption(values.owner, defaultOwner),
    language: values.language === undefined ? undefined : choiceOption(values.language, 'language', languages, 'node'),
    path: values.path,
    description: values.description,
    visibility: choiceOption(values.visibility, 'visibility', ['public', 'private'] as const, 'public'),
    topics: listOption(values.topics),
    requiredChecks: listOption(values['required-check']),
    client: choiceOption(values.client, 'client', clients, 'both'),
    gitUserName: values['git-user-name'],
    gitUserEmail: values['git-user-email'],
    skipLanguageStarter: values['skip-language-starter'],
    skipValidation: values['skip-validation'],
    graphifyHook: values['graphify-hook'],
    localOnly: values['local-only'],
    planOnly: values['plan-only'],
    publish: values.publish,
    adopt: values.adopt,
    branch: values.branch,
    allowSecrets: values['allow-secret'],
  }, ctx);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
