// Moves the local state into the PostgreSQL database the drift check reads (the db service
// of deploy/drift), connects this folder to it, and plans. Safe to run again.
//
// Reads TF_VAR_state_passphrase and PG_CONN_STR. The plan uses GITHUB_TOKEN, or the token
// gh is signed in with.
//
// The state is copied only into a database that holds no resources, so it never overwrites
// one, and terraform.tfstate.pre-pg keeps a copy of the local state it was copied from.
//
//   node scripts/setup-drift.ts

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { parseOptions } from './lib/options.ts';
import type { ProcessOptions, ProcessResult } from './lib/process.ts';
import { isMain, main } from './lib/runtime.ts';
import { withoutSecrets } from './lib/secrets.ts';

export function setupDrift(ctx: Context): void {
  const { root, log } = ctx;

  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) {
    throw new Error('Set TF_VAR_state_passphrase (16+ characters) before running.');
  }
  const connection = ctx.env.PG_CONN_STR;
  if (!connection) {
    throw new Error("Set PG_CONN_STR to the state database's connection string, such as one through an SSH tunnel to the drift stack's database.");
  }

  const exec = (command: 'gh' | 'tofu', args: string[], processOptions: ProcessOptions = {}): ProcessResult => {
    const result = ctx.run(command, args, { cwd: root, env: ctx.env, ...processOptions });
    if (!result.found) throw new Error(`'${command}' was not found. Install it and make sure it is on PATH.`);
    return result;
  };
  const succeeded = (result: ProcessResult, what: string): string => {
    if (result.code !== 0) throw new Error(`${what} failed with exit code ${result.code}.\n${withoutSecrets(result.stderr, [connection, passphrase])}`.trim());
    return result.stdout;
  };
  const tofu = (folder: string, args: string[], processOptions: ProcessOptions = {}): string =>
    succeeded(exec('tofu', [`-chdir=${folder}`, ...args], processOptions), `tofu ${args[0]}`);

  // Asked from a throwaway folder, so that looking never moves the local state.
  const resourcesInDatabase = (): number => {
    const probe = mkdtempSync(join(tmpdir(), 'drift-probe-'));
    try {
      for (const file of ['versions.tf', 'variables.tf']) copyFileSync(join(root, file), join(probe, file));
      tofu(probe, ['init', '-input=false', '-no-color']);
      // The pulled state is decrypted; it is counted and never printed.
      const state = tofu(probe, ['state', 'pull']).trim();
      return state ? (JSON.parse(state) as { resources?: unknown[] }).resources?.length ?? 0 : 0;
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  };

  // Everything that can be refused is checked before the database or the local state changes.
  log.step('Checking what the state database holds');
  const localState = join(root, 'terraform.tfstate');
  const copy = `${localState}.pre-pg`;
  const hasLocalState = existsSync(localState) && statSync(localState).size > 0;
  const initialized = initializedForPg(root);
  const count = resourcesInDatabase();
  if (count > 0) {
    if (hasLocalState && !initialized) {
      throw new Error('Both the database and terraform.tfstate hold state, so nothing was copied. If the database is current, move terraform.tfstate out of this folder and run this again.');
    }
  } else {
    if (!hasLocalState) throw new Error('The database holds no state and there is no terraform.tfstate to move. Run this where the state is.');
    if (initialized) throw new Error('This folder is already initialized for the database, which holds no state. Delete .terraform/terraform.tfstate, then run this again.');
    if (existsSync(copy) && !readFileSync(copy).equals(readFileSync(localState))) {
      throw new Error('terraform.tfstate.pre-pg already holds a different state. Move it somewhere safe, then run this again.');
    }
  }

  if (count > 0) {
    log.step('Connecting this folder to the database');
    tofu(root, ['init', '-input=false'], { stdio: 'inherit' });
    log.success(`The database already holds the state (${count} resources).`);
  } else {
    log.step('Moving the state into the database');
    copyFileSync(localState, copy);
    tofu(root, ['init', '-input=false', '-migrate-state', '-force-copy'], { stdio: 'inherit' });
    const moved = resourcesInDatabase();
    if (moved === 0) throw new Error(`The database still holds no state. The previous state is in ${copy}.`);
    log.success(`Moved ${moved} resources. A copy of the old state is in terraform.tfstate.pre-pg.`);
  }

  log.step('Planning against the database');
  const token = ctx.env.GITHUB_TOKEN || succeeded(exec('gh', ['auth', 'token']), 'gh auth token').trim();
  const plan = exec('tofu', [`-chdir=${root}`, 'plan', '-input=false', '-detailed-exitcode'], { env: { ...ctx.env, GITHUB_TOKEN: token }, stdio: 'inherit' });
  if (plan.code === 2) {
    throw new Error('The state is in the database, but GitHub differs from the definitions. Apply or update the definitions, then run this again.');
  }
  succeeded(plan, 'tofu plan');
  log.success('GitHub matches the definitions. Keep PG_CONN_STR set for later tofu commands.');
}

// Whether tofu init has already pointed this folder at the pg backend.
function initializedForPg(root: string): boolean {
  const record = join(root, '.terraform', 'terraform.tfstate');
  if (!existsSync(record)) return false;
  return (JSON.parse(readFileSync(record, 'utf8')) as { backend?: { type?: string } }).backend?.type === 'pg';
}

export function run(args: string[], ctx: Context = defaultContext()): void {
  parseOptions({}, args);
  setupDrift(ctx);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
