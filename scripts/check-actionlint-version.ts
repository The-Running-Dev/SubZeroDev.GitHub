// Checks whether the Workflow lint job's pinned actionlint is the latest release. The job in
// .github/workflows/ci.yml downloads actionlint from its GitHub release and checks it against a
// pinned SHA-256, which Dependabot does not move. This asks the GitHub API for the latest release
// and fails once it is newer, printing the version and checksum to pin. It also fails when the
// pinned checksum no longer matches the release's Linux archive.
//
//   node scripts/check-actionlint-version.ts
//
// Reads GITHUB_TOKEN when it is set, to raise the API rate limit; it is sent to api.github.com only.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main } from './lib/runtime.ts';

export const releaseUrl = 'https://api.github.com/repos/rhysd/actionlint/releases/latest';
const fetchTimeout = 30 * 1000;

export interface Pin { version: string; sha256: string }

// The ACTIONLINT_VERSION and ACTIONLINT_SHA256 values from the Workflow lint job's env.
export function readPin(ci: string): Pin | undefined {
  const version = /^\s*ACTIONLINT_VERSION:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*$/m.exec(ci)?.[1];
  const sha256 = /^\s*ACTIONLINT_SHA256:\s*['"]?([0-9a-f]{64})['"]?\s*$/m.exec(ci)?.[1];
  return version && sha256 ? { version, sha256 } : undefined;
}

export function archiveName(version: string): string {
  return `actionlint_${version}_linux_amd64.tar.gz`;
}

function parseVersion(text: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (!match) throw new Error(`Cannot read the actionlint version '${text}'.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

interface Release { tag_name?: string; assets?: { name?: string; digest?: string | null }[] }

// The latest release's version and, when GitHub reports it, the SHA-256 of its Linux archive.
export async function latestActionlint(send: typeof fetch, token?: string): Promise<{ version: string; sha256?: string }> {
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await send(releaseUrl, { headers, signal: AbortSignal.timeout(fetchTimeout) });
  if (!response.ok) throw new Error(`The GitHub API answered ${response.status} for ${releaseUrl}.`);
  const release = await response.json() as Release;
  if (!release.tag_name) throw new Error(`The latest actionlint release names no tag; check ${releaseUrl} by hand.`);
  const version = release.tag_name.replace(/^v/, '');
  parseVersion(version);
  const digest = release.assets?.find((asset) => asset.name === archiveName(version))?.digest ?? undefined;
  const sha256 = digest && /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1];
  return sha256 ? { version, sha256 } : { version };
}

export async function checkVersion(ctx: Context, send: typeof fetch): Promise<void> {
  const path = join(ctx.root, '.github', 'workflows', 'ci.yml');
  const pin = existsSync(path) ? readPin(readFileSync(path, 'utf8')) : undefined;
  if (!pin) {
    ctx.log.info('.github/workflows/ci.yml pins no actionlint version; nothing to check.');
    return;
  }
  const latest = await latestActionlint(send, ctx.env.GITHUB_TOKEN || undefined);
  const order = compareVersions(latest.version, pin.version);
  if (order < 0) {
    ctx.log.info(`The pinned actionlint ${pin.version} is newer than the latest release, ${latest.version}; nothing to move.`);
    return;
  }
  if (order === 0) {
    if (latest.sha256 && latest.sha256 !== pin.sha256) {
      throw new Error(`The pinned ACTIONLINT_SHA256 for actionlint ${pin.version} is ${pin.sha256}, but GitHub reports ${latest.sha256} for ${archiveName(pin.version)}. Check the release before changing the pin.`);
    }
    ctx.log.success(`actionlint ${pin.version} is the latest release.`);
    return;
  }
  const checksum = latest.sha256
    ? `ACTIONLINT_SHA256 to ${latest.sha256}`
    : `ACTIONLINT_SHA256 to the ${archiveName(latest.version)} line of actionlint_${latest.version}_checksums.txt in the release`;
  throw new Error(`actionlint ${latest.version} is out; the Workflow lint job pins ${pin.version}. In .github/workflows/ci.yml, set ACTIONLINT_VERSION to ${latest.version} and ${checksum}.`);
}

export async function run(args: string[], ctx: Context = defaultContext(), send: typeof fetch = fetch): Promise<void> {
  parseOptions({}, args);
  await checkVersion(ctx, send);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
