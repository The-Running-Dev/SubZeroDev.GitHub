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
// Node starter names the package @absolutezerodev/<name> and adds release.yml, which
// publishes it to npmjs.com and GitHub Packages from a v* tag.
//
// --owner creates the repository under The-Running-Dev (the default) or AbsoluteZeroDev.
// --visibility private under The-Running-Dev is refused (PlanForbidden) before anything is
// written.
//
// --local-only stops after step 3. --plan-only runs steps 1-3 and shows the OpenTofu plan
// without applying it; the scaffold stays on disk, and new-repository.ts --path can
// publish it later.
//
//   node scripts/new-project.ts --name SubZeroDev.Thing --language node --description 'Does a thing'
//   node scripts/new-project.ts --name SubZeroDev.Thing --language csharp --local-only
//   node scripts/new-project.ts --name SubZeroDev.Thing --local-only

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertNoAdoptionPending } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { choiceOption, listOption, parseOptions, requiredOption } from './lib/options.ts';
import { definitionPath, ownerOption, owners } from './lib/owners.ts';
import type { Owner } from './lib/owners.ts';
import { formatCommand } from './lib/process.ts';
import {
  assertCommandAvailable, assertName, buildCodeGraph, createInitialCommit, createProjectStructure, initializeProjectGit,
  languageCommands, languages, runLanguageStarter, testProjectCommand, writeAdr, writeAgentsInstructions,
  writeArchitecture, writeClaudeInstructions, writeEnvExample, writeGitattributes, writeGitignore, writeReadme,
} from './lib/project.ts';
import type { Commands, Language } from './lib/project.ts';
import { writeRepositoryFiles } from './lib/repository-files.ts';
import { defaultOwner } from './lib/publishing.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine, RunLock } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';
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
  if (existsSync(path)) throw new Error(`${path} already exists. Choose another --path, or publish it with new-repository.ts --path.`);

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
  const { name, language, client = 'both', localOnly = false, planOnly = false, visibility = 'public' } = options;
  const requiredChecks = withDefaultChecks(options);
  const { log } = ctx;

  log.step(`Scaffolding ${name} (${language ?? 'language deferred'}) in ${path}`);
  mkdirSync(path, { recursive: true });
  createProjectStructure(path);
  writeGitignore(path, language);
  writeGitattributes(path);
  writeEnvExample(path);
  writeReadme(path, name, commands, visibility);
  writeRepositoryFiles(path, visibility, language);
  writeArchitecture(path, name);
  writeAdr(path);
  if (client !== 'codex') writeClaudeInstructions(path, name, commands);
  if (client !== 'claude-code') writeAgentsInstructions(path, name, commands);
  log.success('Common files written');

  initializeProjectGit(ctx.run, log, path, options.gitUserName, options.gitUserEmail);

  if (!language) {
    log.warn(`Implementation language deferred: no starter, no commands, and no build or test validation. Add it later with: node scripts/add-project-language.ts --path '${path}' --language <language>`);
  } else if (!options.skipLanguageStarter) {
    runLanguageStarter(log, language, path, name, { publish: options.publish, visibility, owner: options.owner });
  }

  if (commands && !options.skipValidation) {
    if (testProjectCommand(ctx.runCommand, log, path, commands.build) && testProjectCommand(ctx.runCommand, log, path, commands.test)) {
      log.success('Build and tests passed');
    } else {
      log.warn(`Build or tests did not pass. Dependencies may not be installed yet: ${formatCommand(commands.install)}`);
    }
  }

  // CI installs from the lockfile and fails on a tree the install changed, so it is committed.
  if (language === 'node' && !options.skipLanguageStarter
    && !testProjectCommand(ctx.runCommand, log, path, ['npm', 'install', '--package-lock-only', '--ignore-scripts'])) {
    log.warn('package-lock.json was not written. Run npm install and commit it before CI can pass.');
  }

  // After the starter, so the graph has the code; before the commit, which .gitignore keeps graphify-out/ out of.
  buildCodeGraph(ctx.run, log, path, ctx.env, options.graphifyHook);

  log.step('Committing the scaffold');
  createInitialCommit(ctx.run, path);
  log.success('Initial commit created on main');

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

// The check each starter's workflow reports, from GitHub Actions (integration 15368).
const starterChecks: Partial<Record<Language, string>> = { node: 'ci / Result@15368', csharp: 'dotnet / Result@15368', rust: 'ci / Result@15368' };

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
  }, ctx);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
