import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { writeProjectFile } from '../scripts/lib/files.ts';
import {
  assertCommandAvailable, buildCodeGraph, commandsSection, createInitialCommit, createProjectStructure, gitignoreSection,
  graphifyFailureHint, initializeProjectGit, languages, runLanguageStarter, testProjectCommand, today, updateCommandsSection,
  writeAdr, writeAgentsInstructions, writeArchitecture, writeClaudeInstructions, writeEnvExample,
  writeGitattributes, writeGitignore, writeReadme,
} from '../scripts/lib/project.ts';
import type { Commands, Language } from '../scripts/lib/project.ts';
import { run, runCommand } from '../scripts/lib/process.ts';
import type { Runner } from '../scripts/lib/process.ts';
import { mavenVersion, npmDevDependencies, nugetVersion } from '../scripts/starters/versions.ts';
import { git, memoryLog, pathWithGraphify, tempDir, testEnv } from './helpers.ts';

const commands: Commands = { install: ['install-cmd'], build: ['build-cmd'], test: ['test-cmd'], lint: ['lint-cmd'], run: ['run-cmd'] };
const commonFiles = ['README.md', 'CLAUDE.md', 'AGENTS.md', 'docs/architecture.md', 'docs/decisions/0001-initial-project-setup.md'];

function writeCommonFiles(path: string, projectCommands?: Commands): void {
  writeReadme(path, 'Example.Project', projectCommands);
  writeArchitecture(path, 'Example.Project');
  writeAdr(path);
  writeClaudeInstructions(path, 'Example.Project', projectCommands);
  writeAgentsInstructions(path, 'Example.Project', projectCommands);
}

function read(path: string, relativePath: string): string {
  return readFileSync(join(path, relativePath), 'utf8');
}

// Each artifactId or package id in a versions manifest, with its version.
function manifestPairs(file: string, pattern: RegExp): [string, string][] {
  const manifest = readFileSync(new URL(`../scripts/starters/versions/${file}`, import.meta.url), 'utf8');
  return [...manifest.matchAll(pattern)].map((m) => [m[1], m[2]]);
}

function fenceCount(content: string): number {
  return content.split('\n').filter((line) => line.trim().startsWith('```')).length;
}

describe('writeProjectFile', () => {
  test('writes UTF-8 without BOM, with LF endings and one trailing newline', (t) => {
    const path = tempDir(t);
    writeProjectFile(path, 'file.txt', 'one\r\ntwo\n\n\n');
    const bytes = readFileSync(join(path, 'file.txt'));
    assert.notEqual(bytes[0], 0xef);
    assert.equal(bytes.toString('utf8'), 'one\ntwo\n');
  });

  test('writes empty content as an empty file', (t) => {
    const path = tempDir(t);
    writeProjectFile(path, 'empty.txt', '');
    assert.equal(readFileSync(join(path, 'empty.txt')).length, 0);
  });

  test('creates parent folders', (t) => {
    const path = tempDir(t);
    writeProjectFile(path, 'deep/er/file.md', 'x');
    assert.ok(existsSync(join(path, 'deep/er/file.md')));
  });

  test('keeps an existing file unless forced', (t) => {
    const path = tempDir(t);
    const log = memoryLog();
    writeProjectFile(path, 'file.txt', 'original');
    writeProjectFile(path, 'file.txt', 'replacement', { log });
    assert.equal(read(path, 'file.txt'), 'original\n');
    assert.match(log.text(), /File already exists: file\.txt \(skipped\)/);

    writeProjectFile(path, 'file.txt', 'replacement', { force: true });
    assert.equal(read(path, 'file.txt'), 'replacement\n');
  });
});

describe('createProjectStructure', () => {
  test('creates the standard folders', (t) => {
    const path = tempDir(t);
    createProjectStructure(path);
    for (const directory of ['src', 'tests', 'docs/decisions', '.github']) assert.ok(existsSync(join(path, directory)), directory);
  });
});

describe('writeGitignore', () => {
  const markers: Record<string, string> = { node: '.npm/', csharp: '*.user', java: '.gradle/', rust: 'target/', go: '*.test' };

  for (const [language, marker] of Object.entries(markers)) {
    test(`adds the ${language} section`, (t) => {
      const path = tempDir(t);
      writeGitignore(path, language as Language);
      const content = read(path, '.gitignore');
      assert.ok(content.split('\n').includes(marker), marker);
      assert.ok(content.split('\n').includes('.env'));
    });
  }

  test('keeps Cargo.lock, which an application commits', (t) => {
    const path = tempDir(t);
    writeGitignore(path, 'rust');
    assert.doesNotMatch(read(path, '.gitignore'), /Cargo\.lock/);
  });

  test('has a section for every language', () => {
    for (const language of languages) assert.match(gitignoreSection(language), /specific/, language);
  });

  for (const language of [undefined, 'go'] as const) {
    test(`ignores the Graphify output (${language ?? 'no language'})`, (t) => {
      const path = tempDir(t);
      writeGitignore(path, language);
      assert.ok(read(path, '.gitignore').split('\n').includes('graphify-out/'));
    });
  }
});

describe('common files with commands', () => {
  function scaffold(t: TestContext): string {
    const path = tempDir(t);
    createProjectStructure(path);
    writeGitattributes(path);
    writeEnvExample(path);
    writeCommonFiles(path, commands);
    return path;
  }

  test('writes .gitattributes and .env.example, never .env', (t) => {
    const path = scaffold(t);
    assert.equal(read(path, '.gitattributes'), '* text=auto eol=lf\n');
    assert.ok(existsSync(join(path, '.env.example')));
    assert.ok(!existsSync(join(path, '.env')));
  });

  test('names the project and every command in README, CLAUDE and AGENTS', (t) => {
    const path = scaffold(t);
    for (const file of ['README.md', 'CLAUDE.md', 'AGENTS.md']) {
      const content = read(path, file);
      assert.ok(content.includes('Example.Project'), file);
      for (const command of Object.values(commands)) assert.ok(content.includes(command), `${file}: ${command}`);
    }
  });

  test('points CLAUDE and AGENTS at the Graphify report', (t) => {
    const path = scaffold(t);
    for (const file of ['CLAUDE.md', 'AGENTS.md']) assert.ok(read(path, file).includes('graphify-out/GRAPH_REPORT.md'), file);
    assert.ok(!read(path, 'README.md').includes('graphify'));
  });

  test('balances the README fences', (t) => {
    const path = scaffold(t);
    assert.equal(fenceCount(read(path, 'README.md')) % 2, 0);
  });

  test("dates the architecture page and the ADR with today's date", (t) => {
    const path = scaffold(t);
    const date = today();
    assert.match(read(path, 'docs/architecture.md'), new RegExp(`Example\\.Project Architecture[\\s\\S]*${date}`));
    assert.ok(read(path, 'docs/decisions/0001-initial-project-setup.md').includes(date));
  });

  test('writes no carriage returns', (t) => {
    const path = scaffold(t);
    for (const file of [...commonFiles, '.gitattributes', '.env.example']) assert.ok(!read(path, file).includes('\r'), file);
  });
});

describe('common files while the language is undecided', () => {
  test('say the language is not chosen and list no commands', (t) => {
    const path = tempDir(t);
    writeCommonFiles(path);
    for (const file of ['README.md', 'CLAUDE.md', 'AGENTS.md']) {
      const content = read(path, file);
      assert.ok(content.includes('Example.Project'), file);
      assert.match(content, /not selected yet|has not been selected yet/i, file);
      assert.doesNotMatch(content, /\*\*(Install|Build|Test):\*\*|## (Install|Build|Test|Lint)\b/i, file);
    }
    for (const file of ['CLAUDE.md', 'AGENTS.md']) assert.ok(read(path, file).includes('graphify-out/GRAPH_REPORT.md'), file);
    assert.ok(read(path, 'docs/architecture.md').includes('Architecture'));
    assert.equal(fenceCount(read(path, 'README.md')) % 2, 0);
  });
});

describe('updateCommandsSection', () => {
  function undecided(t: TestContext): string {
    const path = tempDir(t);
    writeClaudeInstructions(path, 'Example.Project');
    return path;
  }
  const afterEnd = (content: string) => content.slice(content.indexOf('<!-- END project-commands -->'));

  test('reports Ready without writing unless applied', (t) => {
    const path = undecided(t);
    const before = read(path, 'CLAUDE.md');
    assert.equal(updateCommandsSection(path, 'CLAUDE.md', 'instructions', 'Commands', commands), 'Ready');
    assert.equal(read(path, 'CLAUDE.md'), before);
  });

  test('replaces the undecided section and keeps the rest', (t) => {
    const path = undecided(t);
    const before = read(path, 'CLAUDE.md');
    assert.equal(updateCommandsSection(path, 'CLAUDE.md', 'instructions', 'Commands', commands, true), 'Ready');
    const after = read(path, 'CLAUDE.md');
    assert.ok(after.includes('- **Test:** `test-cmd`'));
    assert.ok(!after.includes('not been selected'));
    assert.equal(afterEnd(after), afterEnd(before));
    assert.equal(updateCommandsSection(path, 'CLAUDE.md', 'instructions', 'Commands', commands, true), 'Unchanged');
  });

  test('reports Conflict for an edited section and leaves it', (t) => {
    const path = undecided(t);
    writeFileSync(join(path, 'CLAUDE.md'), read(path, 'CLAUDE.md').replace('Do not guess', 'Please do not guess'));
    const before = read(path, 'CLAUDE.md');
    assert.equal(updateCommandsSection(path, 'CLAUDE.md', 'instructions', 'Commands', commands, true), 'Conflict');
    assert.equal(read(path, 'CLAUDE.md'), before);
  });

  test('reports Conflict without markers', (t) => {
    const path = tempDir(t);
    writeFileSync(join(path, 'CLAUDE.md'), '# Mine\n');
    assert.equal(updateCommandsSection(path, 'CLAUDE.md', 'instructions', 'Commands', commands, true), 'Conflict');
  });

  test('reports Missing for a missing file', (t) => {
    const path = undecided(t);
    assert.equal(updateCommandsSection(path, 'AGENTS.md', 'instructions', 'Essential Commands', commands), 'Missing');
  });

  test('frames a section in its markers', () => {
    const section = commandsSection('readme', 'Commands', commands);
    assert.ok(section.startsWith('<!-- BEGIN project-commands -->\n## Install'));
    assert.ok(section.endsWith('\n<!-- END project-commands -->'));
  });
});

describe('runLanguageStarter', () => {
  test('writes the Node starter', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'node', path, 'SubZeroDev.Thing');
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.test.json', 'eslint.config.js', '.prettierrc.json', 'src/index.ts', 'src/greeting.ts', 'tests/index.test.ts']) {
      assert.ok(existsSync(join(path, file)), file);
    }
    const pkg = JSON.parse(read(path, 'package.json'));
    assert.equal(pkg.name, 'subzerodev-thing');
    assert.deepEqual(pkg.devDependencies, npmDevDependencies());
  });

  test('writes the C# starter', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'csharp', path, 'SubZeroDev.Thing');
    for (const file of ['SubZeroDev.Thing.slnx', 'Directory.Build.props', 'global.json', '.editorconfig', 'src/SubZeroDev.Thing.csproj', 'src/Greeting.cs', 'src/Program.cs', 'tests/SubZeroDev.Thing.Tests.csproj', 'tests/GreetingTests.cs']) {
      assert.ok(existsSync(join(path, file)), file);
    }
    assert.match(read(path, 'src/Greeting.cs'), /^namespace SubZeroDev\.Thing;$/m);
    assert.match(read(path, 'global.json'), /Microsoft\.Testing\.Platform/);
    // Every package Dependabot updates reaches the project.
    const tests = read(path, 'tests/SubZeroDev.Thing.Tests.csproj');
    const pairs = manifestPairs('CSharpStarter.csproj', /<PackageReference\s+Include="([^"]+)"\s+Version="([^"]+)"/g);
    assert.ok(pairs.length > 0);
    for (const [id, version] of pairs) assert.ok(tests.includes(`<PackageReference Include="${id}" Version="${version}" />`), id);
  });

  test('writes the C# workflow for GitHub Packages, with nuget.org commented out', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'csharp', path, 'SubZeroDev.Thing');
    const workflow = read(path, '.github/workflows/dotnet.yml');
    assert.match(workflow, /uses: The-Running-Dev\/GitHub-ActionTemplates\/\.github\/workflows\/dotnet\.yml@v2$/m);
    assert.match(workflow, /^ {6}pack: true$/m);
    assert.match(workflow, /^ {6}# nuget-source: nuget\.org$/m);
    assert.match(workflow, /^ {6}# nuget-user: therunningdev$/m);
    assert.match(workflow, /^ {6}# environment: release$/m);
    assert.match(workflow, /^ {6}id-token: write$/m);
  });

  test('writes the C# workflow for nuget.org trusted publishing with publish', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'csharp', path, 'SubZeroDev.Thing', { publish: true });
    const workflow = read(path, '.github/workflows/dotnet.yml');
    assert.match(workflow, /^ {6}nuget-source: nuget\.org$/m);
    assert.match(workflow, /^ {6}nuget-user: therunningdev$/m);
    assert.match(workflow, /^ {6}environment: release$/m);
    assert.doesNotMatch(workflow, /^ +# (nuget-source|nuget-user|environment):/m);
  });

  test('writes the Rust starter', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'rust', path, 'SubZeroDev.Thing');
    for (const file of ['Cargo.toml', 'src/lib.rs', 'src/main.rs', 'tests/greeting.rs']) assert.ok(existsSync(join(path, file)), file);
    assert.match(read(path, 'Cargo.toml'), /^name = "subzerodev-thing"$/m);
    assert.match(read(path, 'tests/greeting.rs'), /subzerodev_thing::greeting/);
  });

  test('writes the Java starter', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'java', path, 'SubZeroDev.Thing');
    for (const file of ['pom.xml', '.mvn/maven.config', 'src/main/java/subzerodev/thing/App.java', 'src/main/java/subzerodev/thing/Greeting.java', 'src/test/java/subzerodev/thing/GreetingTest.java']) {
      assert.ok(existsSync(join(path, file)), file);
    }
    const pom = read(path, 'pom.xml');
    assert.match(pom, /<mainClass>subzerodev\.thing\.App<\/mainClass>/);
    // Every artifact Dependabot updates reaches the project. The first pair is the manifest's own.
    const pairs = manifestPairs('pom.xml', /<artifactId>([^<]+)<\/artifactId>\s*<version>([^<]+)<\/version>/g).slice(1);
    assert.ok(pairs.length > 0);
    for (const [artifactId, version] of pairs) {
      assert.match(pom, new RegExp(`<artifactId>${artifactId}</artifactId>\\s*<version>${version.replace(/\./g, '\\.')}</version>`), artifactId);
    }
  });

  test('writes the Go starter', (t) => {
    const path = tempDir(t);
    runLanguageStarter(memoryLog(), 'go', path, 'SubZeroDev.Thing');
    for (const file of ['go.mod', 'main.go', 'greeting.go', 'greeting_test.go']) assert.ok(existsSync(join(path, file)), file);
    assert.match(read(path, 'go.mod'), /^module subzerodev-thing$/m);
    assert.match(read(path, 'greeting_test.go'), /^\tgot := greeting/m);
  });
});

describe('starter versions', () => {
  test('mavenVersion pairs each artifactId with the version after it', () => {
    const version = mavenVersion(`<plugin>
      <groupId>org.apache.maven.plugins</groupId>
      <artifactId>maven-jar-plugin</artifactId>
      <version>3.5.1</version>
    </plugin>
    <artifactId>no-version</artifactId>`);
    assert.equal(version('maven-jar-plugin'), '3.5.1');
    assert.throws(() => version('no-version'), /No version for no-version in scripts\/starters\/versions\/pom\.xml/);
  });

  test('nugetVersion reads PackageReference versions', () => {
    const version = nugetVersion('<ItemGroup>\n  <PackageReference Include="xunit.v3" Version="4.0.2" />\n</ItemGroup>');
    assert.equal(version('xunit.v3'), '4.0.2');
    assert.throws(() => version('Moq'), /No version for Moq in scripts\/starters\/versions\/CSharpStarter\.csproj/);
  });

  test('npmDevDependencies returns the devDependencies as written', () => {
    assert.deepEqual(npmDevDependencies('{"devDependencies":{"tsx":"^4.0.0"}}'), { tsx: '^4.0.0' });
  });
});

describe('testProjectCommand', () => {
  test('is true when the command exits 0', (t) => {
    const path = tempDir(t);
    assert.equal(testProjectCommand(runCommand, memoryLog(), path, ['node', '-e', 'console.log(1)']), true);
  });

  test('is false on a non-zero exit', (t) => {
    const path = tempDir(t);
    const log = memoryLog();
    assert.equal(testProjectCommand(runCommand, log, path, ['node', '-e', 'process.exit(3)']), false);
    assert.match(log.text(), /exited with code 3/);
  });

  test('is false when the runner throws', (t) => {
    const path = tempDir(t);
    const log = memoryLog();
    assert.equal(testProjectCommand(() => { throw new Error('boom'); }, log, path, ['anything']), false);
    assert.match(log.text(), /'anything' failed: boom/);
  });

  test('is false for a command that does not exist', (t) => {
    const path = tempDir(t);
    const log = memoryLog();
    assert.equal(testProjectCommand(runCommand, log, path, ['definitely-not-a-command-xyz']), false);
    assert.match(log.text(), /not found on PATH/);
  });

  test('runs in the project folder', (t) => {
    const path = tempDir(t);
    testProjectCommand(runCommand, memoryLog(), path, ['node', '-e', "require('fs').writeFileSync('ran.txt', '')"]);
    assert.ok(existsSync(join(path, 'ran.txt')));
  });
});

describe('git', () => {
  test('initializes on main, commits the scaffold and leaves a clean tree', (t) => {
    const path = tempDir(t);
    createProjectStructure(path);
    initializeProjectGit(run, memoryLog(), path, 'Test', 'test@example.com');
    git(path, 'config', 'core.autocrlf', 'false');
    createInitialCommit(run, path);

    assert.equal(git(path, 'branch', '--show-current'), 'main');
    assert.equal(git(path, 'config', 'user.name'), 'Test');
    assert.equal(git(path, 'config', 'user.email'), 'test@example.com');
    const tracked = git(path, 'ls-files').split('\n');
    assert.ok(tracked.includes('src/.gitkeep'));
    assert.ok(tracked.includes('tests/.gitkeep'));
    assert.equal(git(path, 'rev-list', '--count', 'HEAD'), '1');
    assert.equal(git(path, 'log', '-1', '--format=%s'), 'Initial project scaffold');
    assert.equal(git(path, 'status', '--porcelain'), '');
  });

  test('throws with the exit code when git fails', (t) => {
    const path = join(tempDir(t), 'missing/nested/path');
    assert.throws(() => createInitialCommit(run, path), /exit code/);
  });
});

describe('assertCommandAvailable', () => {
  test('passes for git', () => {
    assertCommandAvailable('git', 'Install it.');
  });

  test('names a missing command', () => {
    assert.throws(() => assertCommandAvailable('definitely-not-a-command-xyz', 'Install it.'), {
      message: "'definitely-not-a-command-xyz' was not found. Install it.",
    });
  });
});

describe('graphifyFailureHint', () => {
  const missing = "[Errno 2] No such file or directory: 'graphify-out\\cache\\ast\\abc.tmp'";

  test('points at the Windows path limit when Graphify reports a missing file', () => {
    const hint = graphifyFailureHint(missing, 'C:\\a\\long\\project', 'win32');
    assert.match(hint ?? '', /260-character limit; the project path alone is 17 characters/);
    assert.match(hint ?? '', /shorter path, or enable Windows long paths \(LongPathsEnabled\), then run: graphify update \./);
    assert.ok(graphifyFailureHint('Error: ENOENT: no such file', 'C:\\p', 'win32'));
  });

  test('gives no hint for other errors or other platforms', () => {
    assert.equal(graphifyFailureHint('ModuleNotFoundError: No module named tree_sitter', 'C:\\p', 'win32'), undefined);
    assert.equal(graphifyFailureHint(missing, '/home/me/project', 'linux'), undefined);
    assert.equal(graphifyFailureHint(missing, '/Users/me/project', 'darwin'), undefined);
  });
});

describe('buildCodeGraph', () => {
  test('warns with Graphify\'s error, and adds the path hint on Windows', (t) => {
    const log = memoryLog();
    const run: Runner = () => ({ code: 1, stdout: '', stderr: "[Errno 2] No such file or directory: 'x.tmp'", found: true });
    buildCodeGraph(run, log, tempDir(t), testEnv({ PATH: pathWithGraphify(t) }));
    assert.match(log.text(), /'graphify update \.' exited with code 1: \[Errno 2\] No such file or directory/);
    if (process.platform === 'win32') assert.match(log.text(), /260-character limit/);
    else assert.doesNotMatch(log.text(), /260-character limit/);
  });
});
