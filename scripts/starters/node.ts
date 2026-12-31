// Writes the Node.js starter files: TypeScript, node:test, ESLint and Prettier.

import { writeProjectFile } from '../lib/files.ts';
import type { Log } from '../lib/log.ts';
import { defaultOwner, npmScope, npmWorkflowFile, unscopedPackageName } from '../lib/publishing.ts';
import type { StarterOptions } from './index.ts';
import { npmDevDependencies } from './versions.ts';

export function nodeStarter(log: Log, projectPath: string, projectName: string, options: StarterOptions = {}): void {
  const write = (relativePath: string, content: string) => writeProjectFile(projectPath, relativePath, content, { force: true });
  log.step('Setting up Node.js starter files');

  const { publish = false, visibility = 'public', owner = defaultOwner } = options;
  const packageName = publish ? `${npmScope}/${unscopedPackageName(projectName)}` : unscopedPackageName(projectName);
  write('package.json', JSON.stringify({
    name: packageName,
    version: '0.1.0',
    description: projectName,
    main: 'dist/index.js',
    type: 'module',
    engines: { node: '^22.13.0 || >=24.0.0' },
    scripts: {
      build: 'tsc',
      test: 'tsc -p tsconfig.test.json && node --import tsx --test "tests/*.test.ts"',
      lint: 'eslint . --max-warnings 0',
      start: 'node dist/index.js',
      dev: 'tsx watch src/index.ts',
    },
    keywords: ['project', 'typescript'],
    author: '',
    license: visibility === 'private' ? 'UNLICENSED' : 'MIT',
    dependencies: {},
    devDependencies: npmDevDependencies(),
    ...(publish && {
      // npm provenance checks the repository against the one publishing.
      repository: { type: 'git', url: `git+https://github.com/${owner}/${projectName}.git` },
      files: ['dist'],
      ...(visibility === 'public' && { publishConfig: { access: 'public' } }),
    }),
  }, null, 2));

  write('tsconfig.json', `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "lib": ["ES2022"],
    "types": ["node"],
    "outDir": "./dist",
    "rootDir": "./src",
    "declaration": true,
    "noEmitOnError": true,
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "noImplicitAny": true,
    "moduleResolution": "NodeNext"
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "tests"]
}`);

  write('tsconfig.test.json', `{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "rootDir": ".",
    "noEmit": true
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"],
  "exclude": ["node_modules", "dist"]
}`);

  write('eslint.config.js', `import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
);`);

  write('.prettierrc.json', `{
  "semi": true,
  "trailingComma": "es5",
  "singleQuote": true,
  "printWidth": 100,
  "tabWidth": 2
}`);

  write('src/greeting.ts', `export function greeting(name: string): string {
  return \`Welcome to \${name}\`;
}`);

  write('src/index.ts', `import { greeting } from './greeting.js';

console.log(greeting('${projectName}'));`);

  write('tests/index.test.ts', `import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { greeting } from '../src/greeting.js';

describe('Application', () => {
  test('welcomes the named project', () => {
    assert.equal(greeting('Example.Project'), 'Welcome to Example.Project');
  });
});`);

  write('.github/workflows/ci.yml', `# Node from the shared library: build, lint and test on every push to main and pull request.
# Branch protection requires ci / Result. Inputs: https://github.com/The-Running-Dev/GitHub-ActionTemplates/blob/main/docs/node-ci.md
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions: {}

jobs:
  ci:
    permissions:
      contents: read
    uses: The-Running-Dev/GitHub-ActionTemplates/.github/workflows/node-ci.yml@v2
    with:
      node-versions: '["22","24"]'
      scripts: build lint test`);

  if (publish) write(`.github/workflows/${npmWorkflowFile}`, releaseWorkflow(visibility));

  log.success('Node.js starter files written');
}

// A v* tag publishes one tarball to npmjs.com, through trusted publishing, and to GitHub
// Packages. An npmjs trusted publisher names this file, release.yml.
function releaseWorkflow(visibility: 'public' | 'private'): string {
  const access = visibility === 'public' ? '\n      access: public' : '';
  return `# Publish from the shared library: a v* tag builds one tarball and publishes it to npmjs.com
# (trusted publishing, no npm token) and to GitHub Packages, from the release environment.
# Inputs: https://github.com/The-Running-Dev/GitHub-ActionTemplates/blob/main/docs/npm-package.md
name: Release

on:
  push:
    tags: ['v*']

permissions: {}

jobs:
  package:
    permissions:
      contents: write
      packages: write
      id-token: write
    uses: The-Running-Dev/GitHub-ActionTemplates/.github/workflows/npm-package.yml@v2
    with:${access}
      scripts: build lint test
      environment: release
      github-packages: true
    secrets:
      # A classic token with write:packages; needed when the scope is not the repository owner.
      GITHUB_PACKAGES_TOKEN: \${{ secrets.GITHUB_PACKAGES_TOKEN }}`;
}
