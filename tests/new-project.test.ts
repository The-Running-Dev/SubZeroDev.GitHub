// Calls createProject against a throwaway root, so the real repositories/ folder is never
// read or written. tofu is a recording stand-in and the "GitHub" remote is a local bare
// repository.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { publishedPackageName } from '../scripts/lib/publishing.ts';
import { findExecutable, formatCommand } from '../scripts/lib/process.ts';
import { languageCommands, languages } from '../scripts/lib/project.ts';
import type { Language } from '../scripts/lib/project.ts';
import { createProject, run } from '../scripts/new-project.ts';
import type { ProjectOptions } from '../scripts/new-project.ts';
import {
  acceptedPlans, commandMock, createGitRepository, git, pathWithGraphify, pathWithTofu, testContext, testEnv, testRoot, tofuMock,
} from './helpers.ts';

const name = 'Example.Project';
const identity = { gitUserName: 'Test', gitUserEmail: 'test@example.com' };
const publishEnv = { TF_VAR_state_passphrase: 'test-passphrase-0123', GITHUB_TOKEN: 'test-token' };
const commonFiles = [
  '.env.example', '.gitattributes', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md',
  'docs/architecture.md', 'docs/decisions/0001-initial-project-setup.md', 'src/.gitkeep', 'tests/.gitkeep',
  '.github/dependabot.yml', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md',
].sort();
const starterFiles = [
  'package.json', 'tsconfig.json', 'eslint.config.js', 'src/index.ts', 'tests/index.test.ts',
  'Example.Project.slnx', 'global.json', 'Cargo.toml', 'pom.xml', 'go.mod',
];
const read = (path: string) => readFileSync(path, 'utf8');
const lines = (output: string) => (output ? output.split('\n') : []);

function setup(t: TestContext, options: { env?: NodeJS.ProcessEnv; exitCodes?: Record<string, number>; cloneUrl?: string } = {}) {
  const root = testRoot(t);
  const project = join(dirname(root), name);
  const { mock, runner } = tofuMock({ repositoryName: name, cloneUrl: options.cloneUrl });
  const { calls: commandCalls, runCommand } = commandMock(options.exitCodes);
  const ctx = testContext(root, { env: testEnv(options.env), run: runner, runCommand });
  // The guard is always on, so each plan is one it accepts unless a test sets its own.
  const create = (options: Partial<ProjectOptions> = {}) => {
    if (!mock.plans.length) mock.plans = acceptedPlans(name, { withPath: true, publish: !!options.publish });
    return createProject({ name, path: project, ...identity, ...options }, ctx);
  };
  return { root, project, mock, commandCalls, ctx, create };
}

function assertSingleCleanCommit(project: string) {
  assert.equal(git(project, 'branch', '--show-current'), 'main');
  assert.equal(lines(git(project, 'rev-list', '--all')).length, 1);
  assert.equal(git(project, 'log', '-1', '--format=%s|%an|%ae'), 'Initial project scaffold|Test|test@example.com');
  assert.equal(git(project, 'status', '--porcelain'), '');
  assert.equal(git(project, 'remote'), '');
}

describe('createProject --local-only', () => {
  const cases: { language: Language; starterFile: string; testCommand: string }[] = [
    { language: 'node', starterFile: 'package.json', testCommand: 'npm test' },
    { language: 'csharp', starterFile: 'Example.Project.slnx', testCommand: 'dotnet test' },
    { language: 'rust', starterFile: 'Cargo.toml', testCommand: 'cargo test' },
    { language: 'java', starterFile: 'pom.xml', testCommand: 'mvn test' },
    { language: 'go', starterFile: 'go.mod', testCommand: 'go test ./...' },
  ];
  for (const { language, starterFile, testCommand } of cases) {
    test(`scaffolds a ${language} project and commits it on main`, (t) => {
      const { create, project } = setup(t);
      create({ language, localOnly: true, skipValidation: true });

      const tracked = lines(git(project, 'ls-files'));
      for (const file of commonFiles) assert.ok(tracked.includes(file), file);
      assert.ok(tracked.includes(starterFile), starterFile);
      assert.ok(read(join(project, 'README.md')).includes(testCommand));
      assertSingleCleanCommit(project);
    });
  }

  for (const language of languages) {
    test(`commits every file with LF endings (${language})`, (t) => {
      const { create, project } = setup(t);
      create({ language, localOnly: true, skipValidation: true });
      assert.deepEqual(lines(git(project, 'ls-files', '--eol')).filter((line) => !/^i\/(lf|none)\s/.test(line)), []);
    });
  }

  test('licenses a public project under MIT and a private one as proprietary', (t) => {
    for (const [visibility, start, manifest] of [['public', 'MIT License', 'MIT'], ['private', 'Copyright (c)', 'UNLICENSED']] as const) {
      const { create, project } = setup(t);
      create({ language: 'node', visibility, localOnly: true, skipValidation: true });
      assert.ok(read(join(project, 'LICENSE')).startsWith(start), visibility);
      assert.equal((JSON.parse(read(join(project, 'package.json'))) as { license: string }).license, manifest);
      assert.match(read(join(project, 'SECURITY.md')), visibility === 'private' ? /repository owner/ : /Security\*\* tab/);
    }
  });

  test('gives a node project CI, Dependabot, a lockfile command and the check to require', (t) => {
    const { create, project, ctx, commandCalls } = setup(t);
    create({ language: 'node', localOnly: true, skipValidation: true });
    assert.match(read(join(project, '.github/workflows/ci.yml')), /node-ci\.yml@v2/);
    assert.match(read(join(project, '.github/dependabot.yml')), /package-ecosystem: npm/);
    assert.match(JSON.stringify(commandCalls), /--package-lock-only/);
    assert.match((ctx.log as unknown as { text(): string }).text(), /--required-check 'ci \/ Result@15368'/);
  });

  test('gives a rust project the shared CI and its check', (t) => {
    const { create, project, ctx } = setup(t);
    create({ language: 'rust', localOnly: true, skipValidation: true });
    assert.match(read(join(project, '.github/workflows/ci.yml')), /rust-ci\.yml@v2/);
    assert.match((ctx.log as unknown as { text(): string }).text(), /--required-check 'ci \/ Result@15368'/);
  });

  test('with --publish tells how to publish it later with --publish', (t) => {
    const { create, ctx } = setup(t);
    create({ language: 'csharp', localOnly: true, skipValidation: true, publish: true });
    assert.match((ctx.log as unknown as { text(): string }).text(), /new-repository\.ts --name Example\.Project --path '.+' --publish/);
  });

  test('with --owner AbsoluteZeroDev tells how to publish it later under that owner (S8.1)', (t) => {
    const { create, ctx } = setup(t);
    create({ language: 'node', localOnly: true, skipValidation: true, owner: 'AbsoluteZeroDev' });
    assert.match((ctx.log as unknown as { text(): string }).text(), /new-repository\.ts --name Example\.Project --owner AbsoluteZeroDev --path '.+'$/m);
  });

  test('never touches the repositories folder', (t) => {
    const { create, root } = setup(t);
    create({ language: 'node', localOnly: true, skipValidation: true });
    assert.deepEqual(readdirSync(join(root, 'repositories', 'The-Running-Dev')), []);
  });

  test('defaults the path to a sibling of the repository named after the project', (t) => {
    const { ctx, root } = setup(t);
    createProject({ name: 'Sibling.Project', language: 'go', ...identity, localOnly: true, skipValidation: true }, ctx);
    assert.ok(existsSync(join(dirname(root), 'Sibling.Project', 'README.md')));
  });

  for (const language of ['go', 'node'] as const) {
    for (const [client, expected, absent] of [['claude-code', 'CLAUDE.md', 'AGENTS.md'], ['codex', 'AGENTS.md', 'CLAUDE.md']] as const) {
      test(`writes only ${expected} for --client ${client} (${language})`, (t) => {
        const { create, project } = setup(t);
        create({ language, client, localOnly: true, skipValidation: true });
        assert.ok(existsSync(join(project, expected)));
        assert.ok(!existsSync(join(project, absent)));
      });
    }
  }

  test('leaves the starter out with --skip-language-starter', (t) => {
    const { create, project } = setup(t);
    create({ language: 'node', skipLanguageStarter: true, localOnly: true, skipValidation: true });
    assert.ok(!existsSync(join(project, 'package.json')));
    assert.ok(existsSync(join(project, 'README.md')));
  });

  for (const language of languages) {
    test(`never warns that ${language} has no starter`, (t) => {
      const { create, ctx } = setup(t);
      create({ language, localOnly: true, skipValidation: true });
      assert.doesNotMatch(ctx.log.text(), /starter yet/);
    });
  }
});

describe('createProject without a language', () => {
  const everyCommand = languages.flatMap((language) => Object.values(languageCommands(language)).map(formatCommand));

  test('scaffolds the common files and commits them on main', (t) => {
    const { create, project } = setup(t);
    create({ localOnly: true });
    assert.deepEqual(lines(git(project, 'ls-files')), commonFiles);
    assertSingleCleanCommit(project);
  });

  test('writes no starter and invents no commands', (t) => {
    const { create, project } = setup(t);
    create({ localOnly: true });
    for (const file of starterFiles) assert.ok(!existsSync(join(project, file)), file);
    for (const file of ['README.md', 'CLAUDE.md', 'AGENTS.md']) {
      const content = read(join(project, file));
      for (const command of everyCommand) assert.ok(!content.includes(command), `${file} has ${command}`);
      assert.match(content, /not selected yet|has not been selected yet/i, file);
    }
    assert.doesNotMatch(read(join(project, '.gitignore')), /specific/i);
  });

  test('runs no build or test validation, and says the language is deferred', (t) => {
    const { create, ctx, commandCalls } = setup(t);
    create({ localOnly: true });
    const output = ctx.log.text();
    assert.match(output, /Implementation language deferred/);
    assert.match(output, /add-project-language\.ts/);
    assert.doesNotMatch(output, /Running:|Build and tests passed|Build or tests did not pass/);
    assert.deepEqual(commandCalls, []);
  });

  for (const [client, expected, absent] of [['claude-code', 'CLAUDE.md', 'AGENTS.md'], ['codex', 'AGENTS.md', 'CLAUDE.md']] as const) {
    test(`writes only ${expected} for --client ${client}`, (t) => {
      const { create, project } = setup(t);
      create({ client, localOnly: true });
      assert.ok(existsSync(join(project, expected)));
      assert.ok(!existsSync(join(project, absent)));
    });
  }
});

describe('createProject validation of the build and tests', () => {
  test('reports success when build and test exit 0', (t) => {
    const { create, ctx, project, commandCalls } = setup(t);
    create({ language: 'node', localOnly: true });
    assert.match(ctx.log.text(), /Build and tests passed/);
    const commands = commandCalls.map((call) => call.command);
    const lockfile = commands[0].match(/^npm install --package-lock-only --ignore-scripts --before=(\S+)$/);
    assert.ok(lockfile, commands[0]);
    const days = (Date.now() - Date.parse(lockfile[1])) / 86_400_000;
    assert.ok(days >= 3 && days < 3.01, `${days} days`);
    assert.deepEqual(commands.slice(1), ['npm ci', 'npm run build', 'npm test']);
    assert.equal(lines(git(project, 'rev-list', '--all')).length, 1);
  });

  test('warns, and still commits, when the build fails', (t) => {
    const { create, ctx, project } = setup(t, { exitCodes: { 'npm run build': 1 } });
    create({ language: 'node', localOnly: true });
    assert.match(ctx.log.text(), /The install, build or tests did not pass/);
    assert.doesNotMatch(ctx.log.text(), /Build and tests passed/);
    assert.equal(lines(git(project, 'rev-list', '--all')).length, 1);
    assert.equal(git(project, 'status', '--porcelain'), '');
  });
});

describe('createProject and Graphify', () => {
  const withGraphify = (t: TestContext, exitCodes: Record<string, number> = {}) => {
    const context = setup(t, { env: { PATH: pathWithGraphify(t) } });
    Object.assign(context.mock.exitCodes, exitCodes);
    return context;
  };

  test('skips the code graph when graphify is not on PATH', (t) => {
    const { create, ctx, mock, project } = setup(t);
    create({ language: 'node', localOnly: true, skipValidation: true });
    assert.match(ctx.log.text(), /Graphify not found on PATH/);
    assert.deepEqual(mock.graphifyCalls, []);
    assert.ok(!existsSync(join(project, 'graphify-out')));
    assertSingleCleanCommit(project);
  });

  test('builds the code graph in the project and keeps it out of the commit', (t) => {
    const { create, ctx, mock, project } = withGraphify(t);
    create({ language: 'node', localOnly: true, skipValidation: true });
    assert.deepEqual(mock.graphifyCalls, [{ args: ['update', '.'], cwd: project }]);
    assert.ok(existsSync(join(project, 'graphify-out', 'GRAPH_REPORT.md')));
    assert.match(ctx.log.text(), /Code graph written to graphify-out\//);
    assert.ok(!lines(git(project, 'ls-files')).some((file) => file.startsWith('graphify-out/')));
    assertSingleCleanCommit(project);
  });

  test('builds the code graph for a project without a language', (t) => {
    const { create, mock, project } = withGraphify(t);
    create({ localOnly: true });
    assert.deepEqual(mock.graphifyCalls.map((call) => call.args), [['update', '.']]);
    assert.deepEqual(lines(git(project, 'ls-files')), commonFiles);
  });

  test('installs the rebuild hook with --graphify-hook and commits its .gitattributes line', (t) => {
    const { ctx, mock, project } = withGraphify(t);
    run(['--name', name, '--language', 'node', '--path', project, '--git-user-name', 'Test', '--git-user-email', 'test@example.com',
      '--local-only', '--skip-validation', '--graphify-hook'], ctx);
    assert.deepEqual(mock.graphifyCalls.map((call) => call.args), [['update', '.'], ['hook', 'install']]);
    assert.match(git(project, 'show', 'HEAD:.gitattributes'), /^graphify-out\/graph\.json merge=graphify$/m);
    assert.match(ctx.log.text(), /Graphify rebuild hooks installed/);
    assertSingleCleanCommit(project);
  });

  test('refuses --graphify-hook without graphify before writing anything', (t) => {
    const { create, mock, project } = setup(t);
    assert.throws(() => create({ language: 'node', localOnly: true, graphifyHook: true }), /^Error: 'graphify' was not found/);
    assert.ok(!existsSync(project));
    assert.deepEqual(mock.graphifyCalls, []);
  });

  test('warns, and still commits, when the graph build fails', (t) => {
    const { create, ctx, project } = withGraphify(t, { 'graphify update .': 2 });
    create({ language: 'node', localOnly: true, skipValidation: true });
    assert.match(ctx.log.text(), /'graphify update \.' exited with code 2/);
    assertSingleCleanCommit(project);
  });

  test('warns, and still commits, when the hook install fails', (t) => {
    const { create, ctx, project } = withGraphify(t, { 'graphify hook install': 1 });
    create({ language: 'node', localOnly: true, skipValidation: true, graphifyHook: true });
    assert.match(ctx.log.text(), /'graphify hook install' exited with code 1/);
    assert.doesNotMatch(read(join(project, '.gitattributes')), /merge=graphify/);
    assertSingleCleanCommit(project);
  });
});

describe('createProject refuses before writing anything', () => {
  const publishing = (t: TestContext, env: NodeJS.ProcessEnv = publishEnv) => setup(t, { env: { ...env, PATH: pathWithTofu(t) } });

  test('rejects a name GitHub would not accept', (t) => {
    const { ctx, project } = setup(t);
    assert.throws(() => createProject({ name: 'bad name', language: 'node', path: project, localOnly: true }, ctx), /may contain only/);
    assert.ok(!existsSync(project));
  });

  for (const language of ['cobol', 'python']) {
    test(`rejects --language ${language}`, (t) => {
      const { ctx, project } = setup(t);
      assert.throws(() => run(['--name', name, '--language', language, '--path', project, '--local-only'], ctx), /--language/);
      assert.ok(!existsSync(project));
    });
  }

  test('refuses a path that already exists', (t) => {
    const { create, project } = setup(t);
    mkdirSync(project);
    assert.throws(() => create({ language: 'node', localOnly: true }), /already exists/);
    assert.deepEqual(readdirSync(project), []);
  });

  for (const passphrase of [undefined, 'too-short']) {
    test(`refuses passphrase ${JSON.stringify(passphrase)} unless --local-only`, (t) => {
      const { create, mock, project } = publishing(t, { ...publishEnv, TF_VAR_state_passphrase: passphrase });
      assert.throws(() => create({ language: 'node', skipValidation: true }), /TF_VAR_state_passphrase/);
      assert.ok(!existsSync(project));
      assert.deepEqual(mock.calls, []);
    });
  }

  test('refuses a project that already has a repositories/<owner>/<name>.yaml', (t) => {
    const { create, mock, project, root } = publishing(t);
    writeFileSync(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`), "description: 'x'\n");
    assert.throws(() => create({ language: 'node', skipValidation: true }), /already managed here/);
    assert.ok(!existsSync(project));
    assert.deepEqual(mock.calls, []);
  });

  for (const owner of [undefined, 'The-Running-Dev'] as const) {
    test(`refuses --visibility private under ${owner ?? 'the default owner'} before the folder exists (S8.3)`, (t) => {
      const { create, mock, project, root } = publishing(t);
      assert.throws(() => create({ language: 'node', skipValidation: true, visibility: 'private', owner }), /^AdoptionError: PlanForbidden: /);
      assert.ok(!existsSync(project));
      assert.deepEqual(mock.calls, []);
      assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
    });
  }

  test('refuses an --owner that is neither owner before the folder exists (S8.4)', (t) => {
    const { ctx, project } = setup(t);
    assert.throws(() => run(['--name', name, '--language', 'node', '--path', project, '--owner', 'nobody'], ctx),
      /^AdoptionError: InvalidOption: --owner must be one of The-Running-Dev, AbsoluteZeroDev; got 'nobody'\./);
    assert.ok(!existsSync(project));
  });

  test('refuses without tofu unless --local-only', (t) => {
    // git stays reachable; nothing else does.
    const gitFolder = dirname(findExecutable('git')!);
    const { create, project } = setup(t, { env: { ...publishEnv, PATH: gitFolder, Path: gitFolder } });
    assert.throws(() => create({ language: 'node', skipValidation: true }), /^Error: 'tofu' was not found/);
    assert.ok(!existsSync(project));
  });
});

describe('createProject end to end, with GitHub stood in for', () => {
  function publishing(t: TestContext) {
    const context = setup(t, { env: { ...publishEnv, PATH: pathWithTofu(t) }, cloneUrl: 'pending' });
    const remote = join(dirname(context.root), 'remote.git');
    createGitRepository(remote, { bare: true });
    context.mock.cloneUrl = remote;
    return { ...context, remote };
  }

  test('writes the definition, creates the repository, pushes main, then activates the ruleset', (t) => {
    const { create, mock, ctx, root, project, remote } = publishing(t);
    create({
      language: 'node', description: 'Does a thing', topics: ['Node', 'tooling'],
      requiredChecks: ['build / Result@15368'], skipValidation: true,
    });

    assert.equal(read(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)), [
      "description: 'Does a thing'",
      'visibility: public',
      'topics:',
      "  - 'node'",
      "  - 'tooling'",
      'required_checks:',
      "  - context: 'build / Result'",
      '    integration_id: 15368',
      'auto_init: false',
      '',
    ].join('\n'));

    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output', 'plan', 'show', 'apply']);
    const plans = mock.calls.filter((call) => call.command === 'plan');
    assert.equal(plans[0].bootstrap, `["${name}"]`);
    assert.equal(plans[1].bootstrap, undefined);

    assert.equal(git(project, 'remote', 'get-url', 'origin'), remote);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(project, 'rev-parse', 'HEAD'));
    assert.equal(ctx.env.TF_VAR_bootstrap_repositories, undefined);
  });

  test('writes progress complete and the full adoption record, as new-repository does (S7.9)', (t) => {
    const { create, root } = publishing(t);
    writeFileSync(join(root, 'terraform.tfstate'), `${JSON.stringify({ version: 4, serial: 21 })}\n`);
    create({ language: 'node', requiredChecks: ['build'], skipValidation: true });
    const progress = JSON.parse(read(join(root, '.adoption', 'progress', 'The-Running-Dev', `${name}.json`)));
    assert.equal(progress.phase, 'complete');
    assert.equal(progress.state_serial, 21);
    assert.deepEqual(JSON.parse(read(join(root, 'config', 'adoptions.json'))), {
      preexisting: [],
      adoptions: [{
        owner: 'The-Running-Dev', name, id: 4242, main_ruleset_id: 3131, previous_ruleset_ids: [], checks: [{ context: 'build' }],
        pins: {}, reductions: [], initialise_main: false,
      }],
    });
  });

  test('with --owner AbsoluteZeroDev --visibility private creates and records it under AbsoluteZeroDev (S8.1)', (t) => {
    const { create, mock, root, project, remote } = publishing(t);
    mock.repositoryOwner = mock.outputOwner = 'AbsoluteZeroDev';
    mock.plans = acceptedPlans(name, { withPath: true, owner: 'AbsoluteZeroDev' });
    create({ language: 'node', skipValidation: true, owner: 'AbsoluteZeroDev', visibility: 'private' });
    assert.match(read(join(root, 'repositories', 'AbsoluteZeroDev', `${name}.yaml`)), /^visibility: private$/m);
    assert.ok(!existsSync(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)));
    assert.equal(JSON.parse(read(join(root, 'config', 'adoptions.json'))).adoptions[0].owner, 'AbsoluteZeroDev');
    assert.equal(JSON.parse(read(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', `${name}.json`))).phase, 'complete');
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(project, 'rev-parse', 'HEAD'));
  });

  test('publishes a project without a language through the same createRepository steps', (t) => {
    const { create, mock, root, project, remote } = publishing(t);
    create({ description: 'Does a thing' });

    assert.deepEqual(mock.commands(), ['init', 'plan', 'show', 'apply', 'output', 'plan', 'show', 'apply']);
    assert.match(read(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)), /auto_init: false/);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), git(project, 'rev-parse', 'HEAD'));
    assert.ok(!existsSync(join(project, 'package.json')));
  });

  test('with --publish writes publish: true, a nuget.org workflow, and prints the nuget.org policy', (t) => {
    const { create, ctx, root, project } = publishing(t);
    create({ language: 'csharp', skipValidation: true, publish: true });

    assert.match(read(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)), /^publish: true$/m);
    const workflow = read(join(project, '.github', 'workflows', 'dotnet.yml'));
    assert.match(workflow, /^ {6}nuget-source: nuget\.org$/m);
    assert.match(workflow, /^ {6}environment: release$/m);
    assert.ok(lines(git(project, 'ls-files')).includes('.github/workflows/dotnet.yml'));
    const output = (ctx.log as unknown as { text(): string }).text();
    assert.match(output, /Repository: +Example\.Project\n +Workflow file: +dotnet\.yml\n +Environment: +release/);
  });

  test('with --publish a Node project publishes an @absolutezerodev package to both registries', (t) => {
    const { create, ctx, project } = publishing(t);
    create({ language: 'node', skipValidation: true, publish: true });
    const manifest = JSON.parse(read(join(project, 'package.json')));
    assert.equal(manifest.name, '@absolutezerodev/example-project');
    assert.deepEqual(manifest.publishConfig, { access: 'public' });
    assert.equal(manifest.repository.url, `git+https://github.com/The-Running-Dev/${name}.git`);
    const workflow = read(join(project, '.github', 'workflows', 'release.yml'));
    assert.match(workflow, /npm-package\.yml@v2$/m);
    assert.match(workflow, /^ {6}environment: release$/m);
    assert.match(workflow, /^ {6}github-packages: true$/m);
    assert.match(workflow, /GITHUB_PACKAGES_TOKEN: \$\{\{ secrets\.GITHUB_PACKAGES_TOKEN \}\}/);
    const text = (ctx.log as unknown as { text(): string }).text();
    assert.match(text, /npm publish/);
    assert.match(text, /Workflow file: +release\.yml/);
    assert.match(text, /gh secret set GITHUB_PACKAGES_TOKEN/);
    assert.doesNotMatch(text, /nuget\.org/);
  });

  test('a published package leaves out "SubZeroDev." and hyphenates the words', () => {
    const names = {
      'SubZeroDev.Plugins.GitHub': 'plugins-github', 'SubZeroDev.ServiceContract': 'service-contract',
      'SubZeroDev.MCPServer': 'mcp-server', 'Example.Project': 'example-project',
    };
    for (const [project, expected] of Object.entries(names)) assert.equal(publishedPackageName(project), `@absolutezerodev/${expected}`);
  });

  test('without --publish prints no nuget.org policy', (t) => {
    const { create, ctx, root } = publishing(t);
    create({ language: 'csharp', skipValidation: true });
    assert.doesNotMatch(read(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)), /publish/);
    assert.doesNotMatch((ctx.log as unknown as { text(): string }).text(), /nuget\.org/);
  });

  test('refuses with AdoptionPending while a record is not complete, before scaffolding or any plan (S2.10)', (t) => {
    const { create, mock, root, project } = publishing(t);
    const record = {
      owner: 'AbsoluteZeroDev', name: 'SubZeroDev.Infra', id: 1, main_ruleset_id: null, previous_ruleset_ids: [],
      checks: [], pins: {}, reductions: [], initialise_main: false,
    };
    writeFileSync(join(root, 'config', 'adoptions.json'), JSON.stringify({ preexisting: [], adoptions: [record] }));
    assert.throws(() => create({ language: 'node', skipValidation: true }),
      { message: 'AdoptionPending: adoptions not complete: AbsoluteZeroDev/SubZeroDev.Infra; finish each with adopt:apply --owner <owner> --name <name>, authorized on its own.' });
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(project));
    assert.ok(!existsSync(join(root, '.adoption', 'run.lock')));
  });

  test('with only complete records plans through the guard (S2.10)', (t) => {
    const { create, mock, root } = publishing(t);
    const record = {
      owner: 'AbsoluteZeroDev', name: 'SubZeroDev.Infra', id: 1, main_ruleset_id: null, previous_ruleset_ids: [],
      checks: [], pins: {}, reductions: [], initialise_main: false,
    };
    writeFileSync(join(root, 'config', 'adoptions.json'), JSON.stringify({ preexisting: [], adoptions: [record] }));
    mkdirSync(join(root, '.adoption', 'progress', 'AbsoluteZeroDev'), { recursive: true });
    writeFileSync(join(root, '.adoption', 'progress', 'AbsoluteZeroDev', 'SubZeroDev.Infra.json'),
      JSON.stringify({ phase: 'complete', at: '2026-12-12T00:00:00Z', state_serial: 1 }));
    mock.plans = [[...acceptedPlans(name, { withPath: true })[0], {
      address: 'module.organization_repository["SubZeroDev.Infra"].github_repository.this', mode: 'managed',
      change: { actions: ['update'], before: {}, after: {} },
    }]];
    assert.throws(() => create({ language: 'node', skipValidation: true, planOnly: true }),
      /Target-scoped Create plan refuses change at module\.organization_repository\["SubZeroDev\.Infra"\]/);
    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
  });

  test('exits RunLocked while another run holds .adoption/run.lock, before scaffolding', (t) => {
    const { create, mock, root, project } = publishing(t);
    writeFileSync(join(root, '.adoption', 'run.lock'), JSON.stringify({
      pid: process.pid, host: hostname(), command: 'adopt:apply', started_at: '2026-12-12T00:00:00Z', token: 'other',
    }));
    assert.throws(() => create({ language: 'node', skipValidation: true }), /RunLocked: adopt:apply \(pid \d+\) holds/);
    assert.deepEqual(mock.calls, []);
    assert.ok(!existsSync(project));
  });

  test('with --plan-only scaffolds and commits, applies nothing, and removes the definition', (t) => {
    const { create, mock, root, project, remote } = publishing(t);
    create({ language: 'node', skipValidation: true, planOnly: true });

    assert.deepEqual(mock.commands(), ['init', 'plan', 'show']);
    assert.ok(!existsSync(join(root, 'repositories', 'The-Running-Dev', `${name}.yaml`)));
    assert.equal(lines(git(project, 'rev-list', '--all')).length, 1);
    assert.equal(git(project, 'remote'), '');
    assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
  });
});

describe('createProject --adopt', () => {
  const adopting = (t: TestContext) => {
    const context = setup(t);
    mkdirSync(context.project, { recursive: true });
    writeFileSync(join(context.project, 'README.md'), 'My notes\n');
    const adopt = (options: Partial<ProjectOptions> = {}) => context.create({ adopt: true, localOnly: true, ...options });
    return { ...context, adopt };
  };

  test('keeps the files it finds, adds the missing ones and lists the difference', (t) => {
    const { adopt, project, ctx, commandCalls } = adopting(t);
    adopt({ language: 'rust' });
    assert.equal(read(join(project, 'README.md')), 'My notes\n');
    assert.ok(existsSync(join(project, 'LICENSE')));
    assert.ok(existsSync(join(project, '.github', 'workflows', 'ci.yml')));
    assert.match((ctx.log as unknown as { text(): string }).text(), /Kept as they were[\s\S]*README\.md/);
    assert.equal(git(project, 'branch', '--show-current'), 'main');
    assert.equal(git(project, 'status', '--porcelain'), '');
    assert.equal(commandCalls.length, 0);
  });

  test('commits nothing while a file looks like a secret, until it is allowed', (t) => {
    const { adopt, project } = adopting(t);
    writeFileSync(join(project, 'notes.txt'), `token ghp_${'a'.repeat(36)}\n`);
    assert.throws(() => adopt(), (error: Error) => /notes\.txt: GitHub token/.test(error.message) && !error.message.includes('ghp_'));
    assert.equal(git(project, 'rev-list', '--all'), '');
    assert.equal(existsSync(join(project, 'LICENSE')), false);
    adopt({ allowSecrets: ['notes.txt'] });
    assert.equal(git(project, 'status', '--porcelain'), '');
  });

  test('finds a secret that only the history of main still holds', (t) => {
    const { adopt, project } = adopting(t);
    createGitRepository(project);
    writeFileSync(join(project, 'server.pem'), 'x\n');
    git(project, 'add', '--force', 'server.pem', 'README.md');
    git(project, 'commit', '--quiet', '-m', 'add');
    git(project, 'rm', '--quiet', 'server.pem');
    git(project, 'commit', '--quiet', '-m', 'remove');
    assert.throws(() => adopt(), /server\.pem: key or certificate file/);
  });

  test('with --branch adds the missing files of a published repository on that branch', (t) => {
    const { adopt, project } = adopting(t);
    createGitRepository(project);
    git(project, 'add', 'README.md');
    git(project, 'commit', '--quiet', '-m', 'First');
    git(project, 'remote', 'add', 'origin', 'https://example.invalid/a.git');
    adopt({ branch: 'add-scaffold' });
    assert.equal(git(project, 'branch', '--show-current'), 'add-scaffold');
    assert.equal(git(project, 'status', '--porcelain'), '');
    assert.deepEqual(lines(git(project, 'ls-tree', '--name-only', 'main')), ['README.md']);
  });

  test('refuses a folder that already has an origin before writing anything', (t) => {
    const { adopt, project } = adopting(t);
    createGitRepository(project);
    git(project, 'remote', 'add', 'origin', 'https://example.invalid/a.git');
    assert.throws(() => adopt(), /already has an origin remote/);
    assert.equal(existsSync(join(project, 'LICENSE')), false);
  });
});
