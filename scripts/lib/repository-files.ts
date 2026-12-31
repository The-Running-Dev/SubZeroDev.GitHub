// The files every scaffold gets for its repository: LICENSE, SECURITY.md, CHANGELOG.md and
// the Dependabot configuration.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeProjectFile } from './files.ts';
import type { Language } from './project.ts';

export type Visibility = 'public' | 'private';

export const licenseHolder = 'Ben Richards';

export function licenseText(visibility: Visibility, year = new Date().getFullYear()): string {
  if (visibility === 'private') {
    return `Copyright (c) ${year} ${licenseHolder}. All rights reserved.

This software and its source code are proprietary and confidential. No permission is
granted to use, copy, modify, merge, publish, distribute, sublicense or sell any part of it
without the prior written permission of the copyright holder.`;
  }
  return `MIT License

Copyright (c) ${year} ${licenseHolder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
}

// The README's closing section, naming the licence the LICENSE file holds.
export function licenseSummary(visibility: Visibility): string {
  return visibility === 'private' ? 'Proprietary. All rights reserved; see [LICENSE](LICENSE).' : 'MIT; see [LICENSE](LICENSE).';
}

// What an existing project's LICENSE says it is, for a starter added later.
export function licensedVisibility(projectPath: string): Visibility {
  const path = join(projectPath, 'LICENSE');
  return existsSync(path) && !readFileSync(path, 'utf8').startsWith('MIT License') ? 'private' : 'public';
}

const ecosystems: Record<Language, string> = { node: 'npm', csharp: 'nuget', rust: 'cargo', java: 'maven', go: 'gomod' };

export function dependabotConfig(language?: Language): string {
  const names = ['github-actions', ...(language ? [ecosystems[language]] : [])];
  return `version: 2

updates:
${names.map((name) => `  - package-ecosystem: ${name}
    directory: /
    schedule:
      interval: weekly`).join('\n')}`;
}

export function writeRepositoryFiles(projectPath: string, visibility: Visibility, language?: Language): void {
  const write = (relativePath: string, content: string) => writeProjectFile(projectPath, relativePath, content, { force: true });
  write('LICENSE', licenseText(visibility));
  // GitHub offers private vulnerability reporting on public repositories only.
  write('SECURITY.md', visibility === 'private'
    ? '# Security\n\nReport a vulnerability privately to the repository owner. Do not open an issue for it.'
    : `# Security

Report a vulnerability privately through this repository's **Security** tab
(**Report a vulnerability**). Do not open a public issue for it.`);
  write('CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n- Project setup.');
  write('.github/dependabot.yml', dependabotConfig(language));
}
