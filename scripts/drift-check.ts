// The weekly drift check, as the drift container runs it (see deploy/drift): clones main,
// plans against the state database, and tells a push monitor such as Uptime Kuma. A plan
// writes nothing. Only addresses and actions are reported, never values.
//
// Reads TF_VAR_state_passphrase, GITHUB_TOKEN, and PG_CONN_STR or the libpq PG* variables.
// DRIFT_PUSH_URL is the monitor to tell; DRIFT_REPOSITORY overrides what is cloned.
//
//   node scripts/drift-check.ts          check now, then every Monday at 05:41 UTC
//   node scripts/drift-check.ts --once   check now and exit with 1 unless all is well

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { parseOptions } from './lib/options.ts';
import type { ProcessResult } from './lib/process.ts';
import { isMain, main } from './lib/runtime.ts';
import { withoutSecrets } from './lib/secrets.ts';

export const defaultRepository = 'https://github.com/The-Running-Dev/SubZeroDev.GitHub.git';
// A command that hangs would stop every later check, so each one is cut off.
const commandTimeout = 10 * 60 * 1000;
const pushTimeout = 30 * 1000;
// How many changed addresses the monitor's message names; the log names them all.
const named = 5;

export type DriftResult =
  | { status: 'clean' }
  | { status: 'drift'; changes: string[] }
  | { status: 'failed'; error: string };

export interface Clock {
  now(): Date;
  sleep(milliseconds: number): Promise<unknown>;
  send: typeof fetch;
}

const defaultClock: Clock = { now: () => new Date(), sleep: (milliseconds) => delay(milliseconds), send: fetch };

// The next Monday 05:41 UTC after now.
export function nextCheck(now: Date): Date {
  const next = new Date(now);
  next.setUTCHours(5, 41, 0, 0);
  next.setUTCDate(next.getUTCDate() + ((8 - next.getUTCDay()) % 7));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 7);
  return next;
}

interface PlanJson {
  resource_changes?: { address: string; change: { actions: string[] } }[];
}

export function checkDrift(ctx: Context): DriftResult {
  const { env } = ctx;
  const secrets = [env.PG_CONN_STR, env.PGPASSWORD, env.TF_VAR_state_passphrase, env.GITHUB_TOKEN];
  let folder: string | undefined;

  const exec = (command: 'git' | 'tofu', args: string[]): ProcessResult => {
    const result = ctx.run(command, args, { env, timeout: commandTimeout });
    if (!result.found) throw new Error(`'${command}' was not found on PATH.`);
    return result;
  };
  const succeeded = (result: ProcessResult, what: string): string => {
    if (result.code !== 0) throw new Error(`${what} failed with exit code ${result.code}.\n${withoutSecrets(result.stderr, secrets)}`.trim());
    return result.stdout;
  };

  try {
    folder = mkdtempSync(join(tmpdir(), 'drift-'));
    succeeded(exec('git', ['clone', '--quiet', '--depth', '1', '--branch', 'main', env.DRIFT_REPOSITORY || defaultRepository, folder]), 'git clone');
    const tofu = (args: string[]): ProcessResult => exec('tofu', [`-chdir=${folder}`, ...args]);
    succeeded(tofu(['init', '-input=false', '-no-color']), 'tofu init');
    // The plan's own output holds values, so only its exit code and the saved plan are read.
    const plan = tofu(['plan', '-input=false', '-lock=false', '-no-color', '-detailed-exitcode', '-out=drift.tfplan']);
    if (plan.code === 0) return { status: 'clean' };
    if (plan.code !== 2) succeeded(plan, 'tofu plan');
    const saved = JSON.parse(succeeded(tofu(['show', '-json', 'drift.tfplan']), 'tofu show')) as PlanJson;
    const changes = (saved.resource_changes ?? [])
      .filter(({ change }) => change.actions.join() !== 'no-op')
      .map(({ address, change }) => `${change.actions.join('/')} ${address}`);
    return { status: 'drift', changes };
  } catch (error) {
    return { status: 'failed', error: withoutSecrets((error as Error).message, secrets) };
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

export function summary(result: DriftResult): string {
  if (result.status === 'clean') return 'No drift: every repository on GitHub matches its definition.';
  if (result.status === 'failed') return 'The drift check failed. See the drift container log.';
  const { changes } = result;
  if (!changes.length) return 'Drift: the plan changes something other than a resource, such as an output.';
  const more = changes.length > named ? `, and ${changes.length - named} more` : '';
  return `Drift in ${changes.length}: ${changes.slice(0, named).join(', ')}${more}`;
}

// Tells the push monitor. Its address holds a token, so it is never logged.
async function tell(ctx: Context, result: DriftResult, send: typeof fetch): Promise<boolean> {
  const address = ctx.env.DRIFT_PUSH_URL;
  if (!address) {
    ctx.log.warn('DRIFT_PUSH_URL is not set, so no monitor was told.');
    return true;
  }
  try {
    const url = new URL(address);
    url.searchParams.set('status', result.status === 'clean' ? 'up' : 'down');
    url.searchParams.set('msg', summary(result));
    const response = await send(url, { signal: AbortSignal.timeout(pushTimeout) });
    if (!response.ok) throw new Error(`it answered HTTP ${response.status}`);
    return true;
  } catch (error) {
    ctx.log.warn(`The push monitor could not be told: ${(error as Error).message}`);
    return false;
  }
}

// One check, logged and reported. True when nothing drifted and the monitor heard it.
export async function checkAndReport(ctx: Context, send: typeof fetch): Promise<boolean> {
  ctx.log.step('Planning main against the state database');
  const result = checkDrift(ctx);
  if (result.status === 'clean') ctx.log.success(summary(result));
  else if (result.status === 'failed') ctx.log.warn(`The drift check failed.\n${result.error}`);
  else ctx.log.warn(result.changes.length ? ['Drift:', ...result.changes].join('\n') : summary(result));
  const told = await tell(ctx, result, send);
  return result.status === 'clean' && told;
}

export async function run(args: string[], ctx: Context = defaultContext(), clock: Clock = defaultClock): Promise<void> {
  const options = parseOptions({ once: { type: 'boolean' } }, args);
  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) throw new Error('Set TF_VAR_state_passphrase (16+ characters) before running.');
  if (!ctx.env.GITHUB_TOKEN) throw new Error('Set GITHUB_TOKEN to a token that can read the repositories and their rulesets.');
  if (!ctx.env.PG_CONN_STR && !ctx.env.PGHOST) throw new Error('Set PG_CONN_STR or the libpq PG* variables for the state database.');

  if (options.once) {
    if (!await checkAndReport(ctx, clock.send)) throw new Error('The check did not pass.');
    return;
  }
  for (;;) {
    await checkAndReport(ctx, clock.send);
    const next = nextCheck(clock.now());
    ctx.log.info(`Next check: ${next.toISOString()}`);
    // A timer can fire a little early, so wait until the time has really come.
    while (clock.now() < next) await clock.sleep(next.getTime() - clock.now().getTime());
  }
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
