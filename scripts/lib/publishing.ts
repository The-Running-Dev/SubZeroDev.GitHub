// What a repository created with --publish needs outside GitHub: the trusted publishing
// setup on nuget.org or npmjs.com, which neither offers an API for, and for npm the token
// that publishes to GitHub Packages.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Owner } from './owners.ts';

// The owner new-repository and new-project create under when --owner is left out
// (repositories/The-Running-Dev/, the default provider in providers.tf), and the nuget.org profile its packages are published under.
export const defaultOwner: Owner = 'The-Running-Dev';
export const nugetUser = 'therunningdev';
// The caller workflow the C# starter writes; a nuget.org policy names this file.
export const publishWorkflowFile = 'dotnet.yml';

// nuget.org trusted publishing policies have no API, so the one to add is printed.
export function nugetPolicyLines(name: string, owner = defaultOwner): string[] {
  return [
    `Add a nuget.org trusted publishing policy (https://www.nuget.org/account/trustedpublishing), as ${nugetUser}:`,
    `  Repository owner: ${owner}`,
    `  Repository:       ${name}`,
    `  Workflow file:    ${publishWorkflowFile}`,
    `  Environment:      release`,
  ];
}

export const npmScope = '@absolutezerodev';
// The caller workflow the Node starter writes; an npmjs trusted publisher names this file.
export const npmWorkflowFile = 'release.yml';

// A published package leaves out "SubZeroDev." and hyphenates the words:
// SubZeroDev.ServiceContract is service-contract, SubZeroDev.Plugins.GitHub is plugins-github.
export function publishedPackageName(name: string): string {
  const words = name.replace(/^SubZeroDev\./i, '')
    .replace(/GitHub/g, 'Github')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2');
  return `${npmScope}/${unscopedPackageName(words).replace(/-+/g, '-').replace(/^-|-$/g, '')}`;
}

export function unscopedPackageName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
}

export function npmPublishLines(name: string, packageName: string, owner = defaultOwner): string[] {
  // github.token writes only the repository owner's scope.
  const token = owner.toLowerCase() === npmScope.slice(1) ? [] : [
    `Add a classic token with write:packages for GitHub Packages:`,
    `  gh secret set GITHUB_PACKAGES_TOKEN --repo ${owner}/${name}`,
  ];
  return [
    `Publish the first version of ${packageName} to npmjs.com by hand (npm run build, npm publish):`,
    '  a trusted publisher can be added only to a package that exists.',
    `Then add its trusted publisher (https://www.npmjs.com/package/${packageName}/access):`,
    `  Repository owner: ${owner}`,
    `  Repository:       ${name}`,
    `  Workflow file:    ${npmWorkflowFile}`,
    `  Environment:      release`,
    ...token,
    'To release, set a new version in package.json, add its CHANGELOG.md section, merge,',
    'and push the tag v<version>.',
  ];
}

// The steps for what the folder at path publishes; nuget.org when it is not an npm package.
export function publishingLines(name: string, owner = defaultOwner, path?: string): string[] {
  const manifest = path ? join(path, 'package.json') : undefined;
  if (manifest && existsSync(manifest)) {
    const { name: packageName } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
    if (packageName?.startsWith(`${npmScope}/`)) return npmPublishLines(name, packageName, owner);
  }
  return nugetPolicyLines(name, owner);
}
