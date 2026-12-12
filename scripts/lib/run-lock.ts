// One state-changing run at a time, on the one state host's primary checkout (D10, D13).
// .adoption/host.json names the host; .adoption/run.lock holds the running command.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fail } from './errors.ts';
import type { Log } from './log.ts';
import { jsonText, writeFileAtomic } from './owners.ts';

// What the lock needs from the machine; tests pass their own.
export interface Machine {
  host: string;
  pid: number;
  alive(pid: number): boolean;
  isTTY: boolean;
  now(): Date;
}

export function defaultMachine(): Machine {
  return {
    host: hostname(),
    pid: process.pid,
    alive(pid) {
      try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
    },
    isTTY: process.stdin.isTTY === true,
    now: () => new Date(),
  };
}

export interface RunLock { release(): void }
interface LockFile { pid: number; host: string; command: string; started_at: string; token: string }
interface HostFile { host: string; since: string; state_serial: number | null; state_lineage: string | null }

const adoption = (root: string) => join(root, '.adoption');
const lockPath = (root: string) => join(adoption(root), 'run.lock');
const hostPath = (root: string) => join(adoption(root), 'host.json');

function readJson<T>(path: string): T | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null;
}

// Dropbox names a conflict "<name> (<host>'s conflicted copy <date>)<ext>".
function conflictedCopies(root: string): string[] {
  const found = readdirSync(root).filter((file) => /conflicted copy/i.test(file) && file.includes('tfstate'));
  const walk = (dir: string, prefix: string): void => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (/conflicted copy/i.test(file)) found.push(`${prefix}${file}`);
      else if (statSync(join(dir, file)).isDirectory()) walk(join(dir, file), `${prefix}${file}/`);
    }
  };
  walk(adoption(root), '.adoption/');
  return found;
}

function assertNoConflictedCopies(root: string): void {
  const copies = conflictedCopies(root);
  if (copies.length) fail('ConflictedCopy', `resolve the Dropbox conflicted copies by hand first: ${copies.join(', ')}.`);
}

export function assertStateHost(root: string, machine: Machine = defaultMachine()): void {
  // A linked worktree has a .git file pointing at the primary checkout's .git folder.
  if (!existsSync(join(root, '.git')) || !statSync(join(root, '.git')).isDirectory()) {
    fail('NotPrimaryCheckout', `${root} is not the primary checkout; run from the checkout that holds the state.`);
  }
  assertNoConflictedCopies(root);
  const host = readJson<HostFile>(hostPath(root));
  if (!host) fail('WrongHost', 'no .adoption/host.json names the state host; run `npm run adopt:takeover -- --from <old host or none>` at a terminal.');
  if (host.host !== machine.host) fail('WrongHost', `the state host is ${host.host}, not ${machine.host}; after losing ${host.host}, run adopt:takeover.`);
}

export function acquireRunLock(root: string, command: string, machine: Machine = defaultMachine(), log?: Log): RunLock {
  assertStateHost(root, machine);
  const path = lockPath(root);
  const lock: LockFile = { pid: machine.pid, host: machine.host, command, started_at: machine.now().toISOString(), token: randomUUID() };
  for (let attempt = 0; ; attempt += 1) {
    try {
      writeFileSync(path, jsonText(lock), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
    }
    const holder = readJson<LockFile>(path)!;
    if (holder.host !== machine.host) fail('RunLocked', `${holder.command} on ${holder.host} holds .adoption/run.lock since ${holder.started_at}; if that host is lost, run adopt:takeover.`);
    if (machine.alive(holder.pid)) fail('RunLocked', `${holder.command} (pid ${holder.pid}) holds .adoption/run.lock since ${holder.started_at}; wait for it and re-run.`);
    log?.warn(`Replacing the lock left by ${holder.command} (pid ${holder.pid}, started ${holder.started_at}), which is no longer running.`);
    rmSync(path);
  }
  return {
    release() {
      if (readJson<LockFile>(path)?.token === lock.token) rmSync(path);
    },
  };
}

function stateIdentity(root: string): { serial: number | null; lineage: string | null } {
  const state = readJson<{ serial?: number; lineage?: string }>(join(root, 'terraform.tfstate'));
  return { serial: state?.serial ?? null, lineage: state?.lineage ?? null };
}

// The operator moves the state host after losing the old one: typing the old host's name at
// a terminal is the confirmation. The old lock and host file go to .adoption/quarantine/.
export function takeOver(root: string, fromHost: string, confirm: (prompt: string) => string, machine: Machine = defaultMachine(), log?: Log): void {
  if (!machine.isTTY) fail('ConfirmationRequired', 'adopt:takeover needs the operator at an interactive terminal.');
  assertNoConflictedCopies(root);
  const host = readJson<HostFile>(hostPath(root));
  const lock = readJson<LockFile>(lockPath(root));
  if (host && host.host !== fromHost) fail('ConfirmationRequired', `.adoption/host.json names ${host.host}, not --from ${fromHost}.`);
  const { serial, lineage } = stateIdentity(root);
  const typed = confirm([
    `State serial ${serial ?? 'none'}, lineage ${lineage ?? 'none'}.`,
    `State host: ${host?.host ?? 'none recorded'}. Lock: ${lock ? `${lock.command} on ${lock.host} since ${lock.started_at}` : 'none'}.`,
    `Type ${fromHost} to make ${machine.host} the state host: `,
  ].join('\n'));
  if (typed.trim() !== fromHost) fail('ConfirmationRequired', `typed '${typed.trim()}', not ${fromHost}; nothing changed.`);
  const at = machine.now().toISOString().replaceAll(':', '-');
  mkdirSync(join(adoption(root), 'quarantine'), { recursive: true });
  for (const path of [lockPath(root), hostPath(root)].filter(existsSync)) {
    renameSync(path, join(adoption(root), 'quarantine', `${at}-${path === lockPath(root) ? 'run.lock' : 'host.json'}`));
  }
  const record: HostFile = { host: machine.host, since: machine.now().toISOString(), state_serial: serial, state_lineage: lineage };
  writeFileAtomic(hostPath(root), jsonText(record));
  log?.success(`${machine.host} is now the state host.`);
}
