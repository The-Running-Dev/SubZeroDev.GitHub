// adopt:record: writes the adoption record of a creation that stopped after its apply and
// before its record (D24, D25). It reads the state and GitHub, and writes only the progress
// file and config/adoptions.json: it never plans, applies, pushes or writes to GitHub.
//
// The name must be one new-repository could have created: not pre-existing, recorded or
// defined under the other owner (Managed), not excluded (Excluded), with its YAML under
// --owner, no progress but `complete`, and its repository and Main ruleset in the state
// (NotCreated). The state's repo_id, the repositories output and GitHub must agree
// (IdentityMismatch).
//
// Runs on the state host's primary checkout, with GITHUB_TOKEN and TF_VAR_state_passphrase.
//
//   npm run adopt:record -- --owner AbsoluteZeroDev --name SubZeroDev.Thing

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoAdoptionPending, readProgress, tofuRunner, writeProgress } from './adopt-repository.ts';
import type { Tofu } from './adopt-repository.ts';
import type { Context } from './lib/context.ts';
import { defaultContext } from './lib/context.ts';
import { fail } from './lib/errors.ts';
import { assertProviderEnvironment, githubToken, readRepository, requiredCheck } from './lib/github.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { definitionPath, moduleAddress, ownerOption, owners, readAdoptions, readExclusions, writeAdoptions } from './lib/owners.ts';
import type { AdoptionRecord, Owner } from './lib/owners.ts';
import { assertName } from './lib/project.ts';
import { defaultOwner } from './lib/publishing.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main } from './lib/runtime.ts';
import { readDefinitionProtection } from './lib/yaml.ts';

export interface RecordOptions {
  // Both required: a repair names its target.
  owner: Owner;
  name: string;
}

// The one record write, shared with new-repository (D22). Progress comes first: a progress
// file with no record is harmless, while a record with no progress stops every plain plan.
export function writeCreatedRecord(ctx: Context, record: AdoptionRecord): void {
  writeProgress(ctx, record.owner, record.name, 'complete');
  const latest = readAdoptions(ctx.root);
  latest.adoptions = [...latest.adoptions, record].sort((a, b) => a.name < b.name ? -1 : 1);
  writeAdoptions(ctx.root, latest);
}

export function recordRepository(options: RecordOptions, ctx: Context, machine: Machine = defaultMachine()): AdoptionRecord {
  assertName(options.name);
  assertProviderEnvironment(ctx.env);
  const token = githubToken(ctx.env);
  const passphrase = ctx.env.TF_VAR_state_passphrase;
  if (!passphrase || passphrase.length < 16) fail('InvalidOption', 'set TF_VAR_state_passphrase (16+ characters) before running.');
  const lock = acquireRunLock(ctx.root, 'adopt:record', machine, ctx.log);
  try {
    assertNoAdoptionPending(ctx.root);
    assertStoppedCreation(ctx.root, options);
    return record(options, ctx, tofuRunner(ctx, token));
  } finally {
    lock.release();
  }
}

// What the files alone can refuse, before any tofu or gh call. GitHub names ignore case.
function assertStoppedCreation(root: string, { owner, name }: RecordOptions): void {
  const same = (other: string): boolean => other.toLowerCase() === name.toLowerCase();
  const adoptions = readAdoptions(root);
  const preexisting = adoptions.preexisting.find(same);
  if (preexisting) fail('Managed', `${preexisting} is a pre-existing repository in config/adoptions.json.`);
  const listed = adoptions.adoptions.find((entry) => same(entry.name));
  if (listed) fail('Managed', `${listed.name} has an adoption record under ${listed.owner} (id ${listed.id}).`);
  for (const other of owners.filter((candidate) => candidate !== owner)) {
    const folder = join(root, 'repositories', other);
    if (existsSync(folder) && readdirSync(folder).some((file) => same(file.replace(/\.yaml$/, '')))) {
      fail('Managed', `${name} is defined under ${other} in repositories/${other}/; a name has one owner.`);
    }
  }
  const excluded = [...readExclusions(root).keys()].find(same);
  if (excluded) fail('Excluded', `${excluded} is in config/adoption-exclusions.json.`);
  const folder = join(root, 'repositories', owner);
  if (!existsSync(folder) || !readdirSync(folder).includes(`${name}.yaml`)) {
    fail('NotCreated', `there is no repositories/${owner}/${name}.yaml.`);
  }
  const phase = readProgress(root, owner, name)?.phase;
  if (phase && phase !== 'complete') fail('NotCreated', `the progress of ${owner}/${name} is '${phase}', so it is not a stopped creation.`);
}

function record({ owner, name }: RecordOptions, ctx: Context, tofu: Tofu): AdoptionRecord {
  const read = (args: string[], options?: Parameters<Tofu>[2]): string => {
    const result = tofu(args, [], options);
    // Only stderr: stdout of `show` is the state.
    if (result.code !== 0) fail('ApiFailed', `tofu ${args[0]} failed with exit code ${result.code}: ${result.stderr.trim() || 'see the output above.'}`);
    return result.stdout;
  };
  read(['init', '-input=false'], { stdio: 'inherit' });

  const module = moduleAddress(owner, name);
  const state: StateModule | undefined = JSON.parse(read(['show', '-json'])).values?.root_module;
  const stateId = stateValues(state, `${module}.github_repository.this`)?.repo_id;
  if (stateId === undefined) fail('NotCreated', `the state holds no ${module}.github_repository.this.`);
  // A creation with no Main ruleset did not finish its apply, so it is not recorded.
  const rulesetId = stateValues(state, `${module}.github_repository_ruleset.main`)?.ruleset_id;
  if (rulesetId === undefined) {
    fail('NotCreated', `the state holds no ${module}.github_repository_ruleset.main, so the creation apply did not finish; apply it from a saved plan first.`);
  }
  const outputs = JSON.parse(read(['output', '-json', 'repositories'])) as Record<string, { owner?: string }>;
  const output = outputs[name];
  if (output?.owner !== owner) fail('IdentityMismatch', `the repositories output gives ${name} the owner ${output?.owner ?? 'none'}, not ${owner}.`);
  const repository = readRepository(ctx, owner, name);
  if (repository.id !== stateId) fail('IdentityMismatch', `${owner}/${name} has id ${repository.id} on GitHub and ${stateId} in the state.`);

  const definition = readFileSync(definitionPath(ctx.root, owner, name), 'utf8');
  const created: AdoptionRecord = {
    owner, name, id: repository.id,
    main_ruleset_id: rulesetId,
    previous_ruleset_ids: [],
    checks: readDefinitionProtection(definition).required_checks.map((check) => requiredCheck(check.context, check.integration_id ?? null)),
    pins: {}, reductions: [], initialise_main: false,
  };
  writeCreatedRecord(ctx, created);
  return created;
}

interface StateModule {
  resources?: Array<{ address: string; values?: { repo_id?: number; ruleset_id?: number } }>;
  child_modules?: StateModule[];
}

// The values `tofu show -json` holds at address, or undefined.
function stateValues(module: StateModule | undefined, address: string): { repo_id?: number; ruleset_id?: number } | undefined {
  if (!module) return undefined;
  const found = module.resources?.find((resource) => resource.address === address);
  if (found) return found.values;
  for (const child of module.child_modules ?? []) {
    const values = stateValues(child, address);
    if (values !== undefined) return values;
  }
  return undefined;
}

export const cliOptions = {
  owner: { type: 'string' },
  name: { type: 'string' },
} as const;

export function run(args: string[], ctx: Context = defaultContext()): void {
  const values = parseOptions(cliOptions, args);
  const owner = ownerOption(requiredOption(values.owner, 'owner'), defaultOwner);
  const name = requiredOption(values.name, 'name');
  recordRepository({ owner, name }, ctx);
  ctx.log.success(`${name}: adoption record written.`);
  ctx.log.info(`Commit repositories/${owner}/${name}.yaml and config/adoptions.json in one pull request, then run npm run check:adoption, and finish a stopped push or ruleset activation if it reports one.`);
}

if (isMain(import.meta.url)) await main(() => run(process.argv.slice(2)));
