// Checks whether the Node.js starter still needs its TypeScript hold. The starter lints with
// typescript-eslint, so .github/dependabot.yml ignores the TypeScript versions from the first
// one typescript-eslint does not support. This asks the npm registry for the latest
// typescript-eslint and fails once it supports that version, so the hold can move.
//
//   node scripts/check-typescript-hold.ts

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main } from './lib/runtime.ts';

export const registryUrl = 'https://registry.npmjs.org/typescript-eslint/latest';
const fetchTimeout = 30 * 1000;

type Version = [number, number, number];
interface Comparator { operator: '<' | '<=' | '>' | '>=' | '='; version: Version }

// The first held version in the typescript ignore entry, as in versions: ['>=6.1.0'].
export function readHold(dependabot: string): string | undefined {
  return /-\s*dependency-name:\s*['"]?typescript['"]?\s*\n\s*versions:\s*\[\s*['"]>=\s*(\d+\.\d+\.\d+)['"]\s*\]/.exec(dependabot)?.[1];
}

function parseVersion(text: string): Version {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(text);
  if (!match) throw new Error(`Cannot read the version '${text}'.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// The plain comparators npm writes in peer ranges, such as '>=4.8.4 <6.1.0', joined by ||.
// Anything else, such as ^ or x ranges, is refused rather than guessed at.
export function parseRange(range: string): Comparator[][] {
  return range.split('||').map((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error(`Cannot read the range '${range}'.`);
    return words.map((word) => {
      const match = /^(<=|>=|<|>|=)?(.+)$/.exec(word)!;
      try {
        return { operator: (match[1] ?? '=') as Comparator['operator'], version: parseVersion(match[2]) };
      } catch {
        throw new Error(`Cannot read the range '${range}'.`);
      }
    });
  });
}

function satisfies(comparator: Comparator, version: Version): boolean {
  const order = compare(version, comparator.version);
  switch (comparator.operator) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    case '=': return order === 0;
  }
}

export function admits(range: string, version: string): boolean {
  const wanted = parseVersion(version);
  return parseRange(range).some((set) => set.every((comparator) => satisfies(comparator, wanted)));
}

// Where the hold moves to: the first version the range leaves out, or nowhere when a part
// of the range has no upper limit.
export function nextHold(range: string): string | undefined {
  let highest: Comparator | undefined;
  for (const set of parseRange(range)) {
    const limit = set.find((comparator) => comparator.operator === '<' || comparator.operator === '<=');
    if (!limit) return undefined;
    if (!highest || compare(limit.version, highest.version) > 0 || (compare(limit.version, highest.version) === 0 && limit.operator === '<=')) highest = limit;
  }
  return `${highest!.operator === '<' ? '>=' : '>'}${highest!.version.join('.')}`;
}

interface Manifest { version?: string; peerDependencies?: Record<string, string> }

export async function latestTypescriptEslint(send: typeof fetch): Promise<{ version: string; range: string }> {
  const response = await send(registryUrl, { signal: AbortSignal.timeout(fetchTimeout) });
  if (!response.ok) throw new Error(`The npm registry answered ${response.status} for ${registryUrl}.`);
  const manifest = await response.json() as Manifest;
  const range = manifest.peerDependencies?.typescript;
  if (!manifest.version || !range) throw new Error(`typescript-eslint ${manifest.version ?? '(no version)'} names no TypeScript peer range; check the hold by hand.`);
  return { version: manifest.version, range };
}

export async function checkHold(ctx: Context, send: typeof fetch): Promise<void> {
  const path = join(ctx.root, '.github', 'dependabot.yml');
  const hold = existsSync(path) ? readHold(readFileSync(path, 'utf8')) : undefined;
  if (!hold) {
    ctx.log.info('.github/dependabot.yml holds no TypeScript versions back; nothing to check.');
    return;
  }
  const { version, range } = await latestTypescriptEslint(send);
  if (!admits(range, hold)) {
    ctx.log.success(`typescript-eslint ${version} supports TypeScript ${range}, so the hold at ${hold} is still needed.`);
    return;
  }
  const next = nextHold(range);
  const move = next ? `change its versions to ['${next}']` : 'remove it';
  throw new Error(`typescript-eslint ${version} supports TypeScript ${range}, which includes ${hold}. In .github/dependabot.yml, ${move} in the typescript ignore entry for /scripts/starters/versions, and update the note in docs/docs/12-testing-and-ci.md.`);
}

export async function run(args: string[], ctx: Context = defaultContext(), send: typeof fetch = fetch): Promise<void> {
  parseOptions({}, args);
  await checkHold(ctx, send);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
