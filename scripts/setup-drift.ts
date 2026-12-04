// Finishes the one-time setup behind the weekly drift check: restricts the "drift"
// environment to main, moves the local state into PostgreSQL, stores the environment's
// secrets, plans, and runs the Drift workflow once. Safe to run again.
//
// Reads TF_VAR_state_passphrase, PG_CONN_STR and DRIFT_GITHUB_TOKEN; the last may be left
// unset once its secret exists. Secret values reach gh on standard input only.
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

const environment = 'drift';
const workflow = 'drift.yml';
const environmentPath = `repos/{owner}/{repo}/environments/${environment}`;

// Opens GitHub's new-token form filled in. Repository access cannot be preset this way.
export const tokenUrl = 'https://github.com/settings/personal-access-tokens/new?name=SubZeroDev+drift+check&description=Read-only+token+for+the+weekly+drift+plan&target_name=The-Running-Dev&expires_in=366&administration=read';

// The API version whose dispatch response names the run it started.
const dispatchApiVersion = '2026-03-10';

interface BranchPolicy {
  name: string;
  type?: string;
}

export function setupDrift(ctx: Context): void {
  const { root, log } = ctx;

  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) {
    throw new Error('Set TF_VAR_state_passphrase (16+ characters) before running.');
  }
  const connection = ctx.env.PG_CONN_STR;
  if (!connection) {
    throw new Error("Set PG_CONN_STR to the state database's connection string. GitHub's runners must be able to reach the database.");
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
  const gh = (args: string[], processOptions: ProcessOptions = {}): string =>
    succeeded(exec('gh', args, processOptions), `gh ${args.slice(0, 2).join(' ')}`);
  const tofu = (folder: string, args: string[], processOptions: ProcessOptions = {}): string =>
    succeeded(exec('tofu', [`-chdir=${folder}`, ...args], processOptions), `tofu ${args[0]}`);

  const listPolicies = (): BranchPolicy[] =>
    (JSON.parse(gh(['api', `${environmentPath}/deployment-branch-policies`])) as { branch_policies: BranchPolicy[] }).branch_policies;
  const isMainBranch = (policy: BranchPolicy): boolean => policy.name === 'main' && policy.type !== 'tag';
  const refuseOtherBranches = (policies: BranchPolicy[]): BranchPolicy[] => {
    const others = policies.filter((policy) => !isMainBranch(policy));
    if (others.length) {
      throw new Error(`The ${environment} environment also allows ${others.map((policy) => policy.name).join(', ')}. Remove that under Settings, Environments, then run this again.`);
    }
    return policies;
  };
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

  // Everything that can be refused is checked before GitHub or the local state changes.
  const found = exec('gh', ['api', environmentPath]);
  if (found.code !== 0 && !found.stderr.includes('HTTP 404')) succeeded(found, 'gh api');
  const current = found.code === 0
    ? JSON.parse(found.stdout) as { deployment_branch_policy: { custom_branch_policies: boolean } | null }
    : undefined;
  const restricted = current?.deployment_branch_policy?.custom_branch_policies === true;
  if (restricted) refuseOtherBranches(listPolicies());
  const stored = current
    ? (JSON.parse(gh(['secret', 'list', '--env', environment, '--json', 'name'])) as { name: string }[]).map((secret) => secret.name)
    : [];
  const driftToken = ctx.env.DRIFT_GITHUB_TOKEN;
  if (!driftToken && !stored.includes('DRIFT_GITHUB_TOKEN')) {
    throw new Error(`Set DRIFT_GITHUB_TOKEN to a fine-grained token. Create it at ${tokenUrl} and choose "All repositories" under repository access.`);
  }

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

  log.step(`Restricting the ${environment} environment to main`);
  if (!restricted) {
    gh(['api', '-X', 'PUT', environmentPath, '-F', 'deployment_branch_policy[protected_branches]=false', '-F', 'deployment_branch_policy[custom_branch_policies]=true']);
  }
  if (!refuseOtherBranches(listPolicies()).some(isMainBranch)) {
    gh(['api', '-X', 'POST', `${environmentPath}/deployment-branch-policies`, '-f', 'name=main', '-f', 'type=branch']);
  }
  log.success('Only main can use its secrets.');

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

  log.step(`Storing the ${environment} environment's secrets`);
  const secrets: [name: string, value: string | undefined][] = [
    ['PG_CONN_STR', connection],
    ['TF_STATE_PASSPHRASE', passphrase],
    ['DRIFT_GITHUB_TOKEN', driftToken],
  ];
  for (const [name, value] of secrets) {
    if (!value) {
      log.info(`${name}: kept as it is.`);
      continue;
    }
    gh(['secret', 'set', name, '--env', environment], { input: value });
    log.success(`${name} stored.`);
  }

  log.step('Planning against the database');
  const token = ctx.env.GITHUB_TOKEN || gh(['auth', 'token']).trim();
  const plan = exec('tofu', [`-chdir=${root}`, 'plan', '-input=false', '-detailed-exitcode'], { env: { ...ctx.env, GITHUB_TOKEN: token }, stdio: 'inherit' });
  if (plan.code === 2) {
    throw new Error('The state and secrets are in place, but GitHub differs from the definitions. Apply or update the definitions, then run this again.');
  }
  succeeded(plan, 'tofu plan');

  log.step('Running the Drift workflow');
  const dispatched = gh(['api', '-X', 'POST', `repos/{owner}/{repo}/actions/workflows/${workflow}/dispatches`, '-H', `X-GitHub-Api-Version: ${dispatchApiVersion}`, '-f', 'ref=main']).trim();
  const started = dispatched ? (JSON.parse(dispatched) as { workflow_run_id?: number }).workflow_run_id : undefined;
  if (!started) throw new Error('The Drift workflow was started, but GitHub did not say which run it is. Check the Actions tab.');
  gh(['run', 'watch', String(started), '--exit-status'], { stdio: 'inherit' });
  log.success('The drift check passes. Keep PG_CONN_STR set for later tofu commands.');
}

// A malformed connection string makes tofu quote parts of it, password included, so such a
// message is replaced whole. Elsewhere only the exact values are hidden.
function withoutSecrets(text: string, secrets: string[]): string {
  if (/parse\s+"|connection\s+(info\s+)?string|net\/url|invalid\s+URL/i.test(text)) {
    return 'PG_CONN_STR could not be parsed. In a postgres:// URL, percent-encode special characters in the password.';
  }
  return secrets.reduce((hidden, secret) => hidden.replaceAll(secret, '<hidden>'), text).trim();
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
