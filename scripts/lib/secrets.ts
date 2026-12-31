// Finds what looks like a secret in the files a first push would publish. A finding names
// the file and the kind, never the value.

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Runner } from './process.ts';

export interface SecretFinding {
  path: string;
  reason: string;
}

const fileNames: [RegExp, string][] = [
  [/^\.env(\.(?!example$|sample$|template$).+)?$/i, 'environment file'],
  [/\.(pem|key|pfx|p12)$/i, 'key or certificate file'],
  [/^id_(rsa|dsa|ecdsa|ed25519)$/i, 'SSH private key'],
  [/\.tfstate(\.backup)?$/i, 'OpenTofu state'],
  [/^credentials\.json$/i, 'credentials file'],
];

const contents: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/, 'private key'],
  [/\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})/, 'GitHub token'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'npm token'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bsk-[A-Za-z0-9_-]{32,}/, 'API secret key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/_authToken\s*=\s*(?!\$\{)\S+/, 'npm registry token'],
];

function reasonFor(path: string, content: string | undefined): string | undefined {
  const byName = fileNames.find(([pattern]) => pattern.test(basename(path)));
  if (byName) return byName[1];
  if (content === undefined) return 'could not be read, so it was not checked';
  return contents.find(([pattern]) => pattern.test(content))?.[1];
}

function output(run: Runner, path: string, args: string[]): string {
  const result = run('git', ['-C', path, ...args]);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed in ${path}: ${result.stderr.trim()}`);
  return result.stdout;
}

// Checks every file git would add and, when the repository has commits, every file version
// in the history of main, since the push publishes that too.
export function findSecrets(run: Runner, path: string): SecretFinding[] {
  const findings = new Map<string, SecretFinding>();
  const add = (file: string, content: string | undefined) => {
    const reason = reasonFor(file, content);
    if (reason) findings.set(`${file}\0${reason}`, { path: file, reason });
  };
  for (const file of output(run, path, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0')) {
    const full = join(path, file);
    if (!file || !existsSync(full) || !lstatSync(full).isFile()) continue;
    add(file, readFileSync(full, 'utf8'));
  }
  if (run('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'refs/heads/main']).code === 0) {
    for (const line of output(run, path, ['-c', 'core.quotePath=false', 'rev-list', '--objects', 'main']).split('\n')) {
      const at = line.indexOf(' ');
      if (at < 0) continue;
      const [object, file] = [line.slice(0, at), line.slice(at + 1)];
      if (!file || output(run, path, ['cat-file', '-t', object]).trim() !== 'blob') continue;
      const blob = run('git', ['-C', path, 'cat-file', 'blob', object]);
      add(file, blob.code === 0 ? blob.stdout : undefined);
    }
  }
  return [...findings.values()];
}

export function assertNoSecrets(run: Runner, path: string, allowed: readonly string[] = []): void {
  const allow = new Set(allowed.map((file) => file.replace(/\\/g, '/')));
  const findings = findSecrets(run, path).filter((finding) => !allow.has(finding.path));
  if (!findings.length) return;
  throw new Error(`Nothing was committed or published. These look like secrets:\n${findings
    .map((finding) => `  - ${finding.path}: ${finding.reason}`).join('\n')}\nRemove or ignore each one, or pass --allow-secret <path> for one that is safe to publish.`);
}
