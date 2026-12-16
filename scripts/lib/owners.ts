// The two GitHub owners, where each one's definitions live, and the repositories no
// script may touch (config/adoption-exclusions.json) or adopt (config/adoptions.json
// "preexisting").

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail } from './errors.ts';
import type { RequiredCheck } from './github.ts';
import type { Reduction } from './protection.ts';

export type Owner = 'The-Running-Dev' | 'AbsoluteZeroDev';
export const owners: readonly Owner[] = ['The-Running-Dev', 'AbsoluteZeroDev'];
export const legacyTemplates = { owner: 'The-Running-Dev', name: 'GitHub-ActionTemplates', id: 1049812876 } as const;

// --owner: either owner, in any case, as its canonical name.
export function ownerOption(value: string | undefined, fallback: Owner): Owner {
  if (value === undefined) return fallback;
  const match = owners.find((owner) => owner.toLowerCase() === value.toLowerCase());
  if (!match) fail('InvalidOption', `--owner must be one of ${owners.join(', ')}; got '${value}'.`);
  return match;
}

export function moduleAddress(owner: Owner, name: string): string {
  return owner === 'The-Running-Dev' ? `module.repository["${name}"]` : `module.organization_repository["${name}"]`;
}

// I7: each owner's definitions live in its own folder, and a name is in one of them only.
export function definitionPath(root: string, owner: Owner, name: string): string {
  return join(root, 'repositories', owner, `${name}.yaml`);
}

export interface Exclusion {
  owner: Owner;
  name: string;
  id: number;
  baseline: unknown;
}

export function readExclusions(root: string): ReadonlyMap<string, Exclusion> {
  const file = JSON.parse(readFileSync(join(root, 'config', 'adoption-exclusions.json'), 'utf8')) as { repositories: Exclusion[] };
  return new Map(file.repositories.map((entry) => [entry.name, entry]));
}

// Called before any step that can lead to a write (I3).
export function assertNotExcluded(exclusions: ReadonlyMap<string, Exclusion>, name: string): void {
  const entry = exclusions.get(name);
  if (entry) fail('Excluded', `${name} (id ${entry.id}) is in config/adoption-exclusions.json; no script may change it.`);
}

// Every file the adoption scripts write goes through a temporary file and a rename, so a
// stopped run leaves the old file or the new one, never half of one.
export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.adopt-tmp`, text);
  renameWithRetry(`${path}.adopt-tmp`, path);
}

const transientRenameErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

// A real wait; tests pass their own.
/* node:coverage ignore next 3 */
export function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// On Windows, Dropbox or a virus scanner can hold the target open for a moment right after
// the previous write, and the rename fails with EPERM. Retrying for about two seconds rides
// that out; anything longer is a real failure.
export function renameWithRetry(from: string, to: string, rename: (from: string, to: string) => void = renameSync, wait: (ms: number) => void = pause): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !transientRenameErrors.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      wait(100);
    }
  }
}

export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export interface AdoptionRecord {
  owner: Owner; name: string; id: number; main_ruleset_id: number | null;
  previous_ruleset_ids: number[]; checks: RequiredCheck[]; pins: Record<string, number | null>;
  reductions: Reduction[]; initialise_main: boolean;
}
export interface Adoptions { preexisting: string[]; adoptions: AdoptionRecord[] }

export function adoptionsPath(root: string): string {
  return join(root, 'config', 'adoptions.json');
}

export function readAdoptions(root: string): Adoptions {
  return JSON.parse(readFileSync(adoptionsPath(root), 'utf8')) as Adoptions;
}

export function writeAdoptions(root: string, adoptions: Adoptions): void {
  writeFileAtomic(adoptionsPath(root), jsonText(adoptions));
}
