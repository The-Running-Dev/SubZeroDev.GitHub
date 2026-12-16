import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { assertOnMain, readProgress, tofuRunner } from './adopt-repository.ts';
import type { Tofu } from './adopt-repository.ts';
import { canonicalJson, parsePolicyJson, policyDigest, policyPayload, policyVariable, readPolicy } from './lib/artifact-policy.ts';
import { defaultContext } from './lib/context.ts';
import type { Context } from './lib/context.ts';
import { fail } from './lib/errors.ts';
import { assertAccess, assertProviderEnvironment, githubToken, readActionsRetention, readActionsVariable, readRepository, writeRepositoryRetention } from './lib/github.ts';
import type { RepositoryState } from './lib/github.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { definitionPath, legacyTemplates, moduleAddress, owners, readAdoptions, readExclusions } from './lib/owners.ts';
import { assertArtifactVariablePlan, policyVariableAddress, stateValues } from './lib/plan-guard.ts';
import type { Plan, StateModule } from './lib/plan-guard.ts';
import { acquireRunLock, defaultMachine } from './lib/run-lock.ts';
import type { Machine } from './lib/run-lock.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function repositoryIdentity(fullName: string) {
  const [scope, name, extra] = fullName.split('/');
  const owner = owners.find((candidate) => candidate === scope);
  if (!owner || !name || !/^[\w.-]+$/.test(name) || name === '.' || name === '..' || extra !== undefined) {
    fail('InvalidOption', `'${fullName}' must be an exact managed owner/repository name.`);
  }
  return { owner, name };
}

function checkBindingDefinitions(root: string, bindings: ReturnType<typeof readPolicy>['bindings']): void {
  const exclusions = [...readExclusions(root).values()];
  const { adoptions } = readAdoptions(root);
  for (const [fullName, { RepositoryId }] of bindings) {
    const { owner, name } = repositoryIdentity(fullName);
    const record = adoptions.find((record) => record.name.toLowerCase() === name.toLowerCase());
    if (exclusions.some((entry) => entry.id === RepositoryId || entry.name.toLowerCase() === name.toLowerCase())) {
      fail('Excluded', `${fullName} matches an exclusion.`);
    }
    if (!existsSync(definitionPath(root, owner, name))
        || (record && (record.owner !== owner || record.name !== name || record.id !== RepositoryId))
        || (owner === legacyTemplates.owner && name === legacyTemplates.name && RepositoryId !== legacyTemplates.id)) {
      fail('IdentityMismatch', `${fullName} (id ${RepositoryId}) does not match the definition and adoption inventory.`);
    }
  }
}

function checkedTofu(tofu: Tofu, args: string[]): string {
  const result = tofu(args, []);
  // stdout from show may contain the state or plan. Avoid printing it even on failure.
  if (result.code !== 0) fail('PlanRefused', `tofu ${args[0]} failed with exit ${result.code}: ${result.stderr.trim()}`);
  return result.stdout;
}

function assertTrackedTofuFiles(ctx: Context): void {
  const result = ctx.run('git', ['-C', ctx.root, 'ls-files', '-z', '--', '*.tf', '*.tf.json', '*.tofu', '*.tofu.json'], { env: ctx.env });
  if (result.code !== 0) fail('NotOnMain', 'could not verify tracked OpenTofu configuration.');
  const tracked = new Set(result.stdout.split('\0'));
  for (const dir of ['', 'modules/repository']) {
    const config = join(realpathSync(ctx.root), dir);
    if (!lstatSync(config).isDirectory() || realpathSync(config) !== config) fail('NotOnMain', `${config} must be a real directory.`);
    for (const entry of readdirSync(config, { withFileTypes: true })) {
      if (!/\.(tf|tofu)(\.json)?$/i.test(entry.name)) continue;
      const path = posix.join(dir, entry.name);
      if (!entry.isFile() || !tracked.has(path)) fail('NotOnMain', `untracked or redirected OpenTofu configuration: ${path}.`);
    }
  }
}

function managedRepository(ctx: Context, state: StateModule | undefined, fullName: string): RepositoryState {
  const { owner, name } = repositoryIdentity(fullName);
  const exclusions = [...readExclusions(ctx.root).values()];
  if (exclusions.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) fail('Excluded', fullName);
  const record = readAdoptions(ctx.root).adoptions.find((item) => item.name === name);
  if (!existsSync(definitionPath(ctx.root, owner, name))
      || (record && (record.owner !== owner || readProgress(ctx.root, owner, name)?.phase !== 'complete'))) {
    fail('AdoptionPending', `${fullName} needs a definition and a completed adoption.`);
  }
  const id = stateValues(state, `${moduleAddress(owner, name)}.github_repository.this`)?.repo_id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) fail('AdoptionPending', `${fullName} has no repository identity in state.`);
  if (exclusions.some((entry) => entry.id === id)) fail('Excluded', `${fullName} (id ${id}).`);
  if (record && record.id !== id) fail('IdentityMismatch', `${fullName} has state id ${id}, expected ${record.id}.`);
  assertAccess(ctx, owner);
  const live = readRepository(ctx, owner, name);
  if (live.id !== id) fail('IdentityMismatch', `${fullName} has live id ${live.id}, expected ${id}.`);
  if (typeof (live.settings as { archived?: unknown })?.archived !== 'boolean') fail('ApiFailed', `${fullName} returned no archive status.`);
  if (live.archived) fail('Excluded', `${fullName} is archived.`);
  if (!live.admin) fail('NoAdmin', `${fullName} requires repository administration access.`);
  return live;
}

type PolicyConfig = ReturnType<typeof readPolicy>;

function targetPolicy(config: PolicyConfig, repository: RepositoryState) {
  const binding = config.bindings.get(repository.full_name);
  if (binding && binding.RepositoryId !== repository.id) fail('IdentityMismatch', `${repository.full_name} differs from its policy binding.`);
  const classes = config.defaults.Classes;
  const requiredDays = Math.max(...Object.entries(classes).map(([name, value]) =>
    binding?.ClassOverrides[name as keyof typeof classes]?.MaximumDays ?? value.MaximumDays));
  const value = canonicalJson(parsePolicyJson(policyPayload(config.defaults, repository.full_name, binding ?? {
    RepositoryId: repository.id, ClassOverrides: {},
  })));
  return { bound: binding !== undefined, minimumDays: requiredDays, value, digest: policyDigest(value) };
}

function retention(ctx: Context, repo: RepositoryState) {
  const current = readActionsRetention(ctx, `repos/${repo.full_name}`);
  const org = repo.owner === 'AbsoluteZeroDev' ? readActionsRetention(ctx, `orgs/${repo.owner}`) : null;
  return { current, org, ceiling: Math.min(current.maximum_allowed_days, org?.days ?? 400) };
}

function retentionPlan(ctx: Context, repo: RepositoryState, config: PolicyConfig, requested?: number) {
  const { current, org, ceiling } = retention(ctx, repo);
  const policy = targetPolicy(config, repo);
  const proposed = requested ?? Math.min(current.days, 90);
  const allowed = Number.isSafeInteger(proposed) && proposed >= policy.minimumDays && proposed <= Math.min(90, ceiling);
  return {
    version: 1, kind: 'retention', repository: repo.full_name, id: repo.id, scope: 'repository',
    before: current.days, after: proposed, ceiling, organizationDays: org?.days ?? null,
    minimumPolicyDays: policy.minimumDays, policyDigest: policy.digest,
    action: !allowed ? 'blocked' : proposed === current.days ? 'preserve' : 'set',
  } as const;
}

function readReviewed(path: string, sha256: string): unknown {
  const bytes = readFileSync(path);
  if (digest(bytes) !== sha256) fail('PlanStale', 'the reviewed document SHA-256 does not match.');
  return parsePolicyJson(bytes.toString('utf8'));
}

function saveReviewed(path: string, value: unknown): string {
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, contents, { flag: 'wx' });
  return digest(contents);
}

function variableFacts(ctx: Context, repo: RepositoryState, config: PolicyConfig, state?: StateModule) {
  const desired = targetPolicy(config, repo);
  const address = policyVariableAddress(repo.owner, repo.name);
  const current = readActionsVariable(ctx, repo, policyVariable);
  const boundToState = stateValues(state, address);
  const desiredMatches = current === desired.value;
  const operation = current === null ? 'create' : boundToState ? desiredMatches ? 'unchanged' : 'update' : 'import';
  return { desired, address, current, boundToState, desiredMatches, operation } as const;
}

function variableChange(ctx: Context, repo: RepositoryState, config: PolicyConfig, state?: StateModule) {
  const facts = variableFacts(ctx, repo, config, state);
  if (!facts.desired.bound) fail('NotApproved', `${repo.full_name} has no committed policy binding.`);
  if (facts.boundToState && (facts.boundToState.repository_id !== repo.id || facts.boundToState.value !== facts.current)) {
    fail('PlanStale', `${repo.full_name} has drift between the state and the live Actions variable.`);
  }
  if (facts.operation === 'import' && !facts.desiredMatches) {
    fail('PlanRefused', `${repo.full_name} already has a different Actions variable. Resolve the ownership conflict before planning an import.`);
  }
  const limits = retention(ctx, repo);
  if (Math.min(limits.current.days, limits.ceiling) < facts.desired.minimumDays) {
    fail('PlanRefused', `${repo.full_name} native retention does not cover ${facts.desired.minimumDays} policy days.`);
  }
  return { ...facts, retentionDays: limits.current.days };
}

const cli = {
  repo: { type: 'string' },
  file: { type: 'string' },
  sha256: { type: 'string' },
  days: { type: 'string' },
} as const;

export function runPolicy(args: string[], ctx: Context = defaultContext(), machine: Machine = defaultMachine()): object {
  const [command, ...rest] = args;
  const config = readPolicy(ctx.root);
  checkBindingDefinitions(ctx.root, config.bindings);
  if (command === 'lint' && rest.length === 0) return { schema: config.defaults.SchemaVersion, bindings: config.bindings.size };
  if (!['inventory', 'retention-plan', 'retention-apply', 'variable-plan', 'variable-apply'].includes(command)) {
    fail('InvalidOption', 'use lint, inventory, retention-plan, retention-apply, variable-plan or variable-apply.');
  }

  const opts = parseOptions(cli, rest);
  const apply = command.endsWith('-apply');
  const native = command.startsWith('retention-');
  const inventory = command === 'inventory';
  if ((opts.sha256 !== undefined) !== apply || (opts.file !== undefined) === inventory
      || (opts.days !== undefined && command !== 'retention-plan')) {
    fail('InvalidOption', 'plans need --file, apply also needs --sha256, and only retention-plan accepts --days.');
  }
  const file = opts.file === undefined ? '' : resolve(opts.file);
  const sha256 = opts.sha256 ?? '';
  const requested = opts.days === undefined ? undefined : /^\d+$/.test(opts.days) ? Number(opts.days) : NaN;
  if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 1 || requested > 90)) {
    fail('InvalidOption', '--days must be an integer from 1 to 90.');
  }
  const fullName = inventory && opts.repo === undefined ? undefined : requiredOption(opts.repo, 'repo');
  if (fullName) repositoryIdentity(fullName);

  assertProviderEnvironment(ctx.env);
  if (Object.keys(ctx.env).some((key) => /^(TF_CLI_ARGS($|_)|TF_DATA_DIR$|TF_WORKSPACE$)/i.test(key) && ctx.env[key])) {
    fail('InvalidOption', 'unset TF_CLI_ARGS*, TF_DATA_DIR and TF_WORKSPACE for artifact-policy operations.');
  }
  const token = githubToken(ctx.env);
  if ((ctx.env.TF_VAR_state_passphrase?.length ?? 0) < 16 || !existsSync(join(ctx.root, 'terraform.tfstate'))) {
    fail('WrongHost', 'artifact policy operations require the existing encrypted state and its passphrase.');
  }
  const lock = acquireRunLock(ctx.root, `artifact-policy ${command}`, machine, ctx.log);
  try {
    const head = inventory ? '' : assertOnMain(ctx);
    if (!inventory) assertTrackedTofuFiles(ctx);
    const tofu = tofuRunner({ ...ctx, env: { ...ctx.env, TF_VAR_artifact_policy_imports: '[]' } }, token);
    const state = (JSON.parse(checkedTofu(tofu, ['show', '-json'])) as { values?: { root_module?: StateModule } }).values?.root_module;
    if (inventory) {
      const names = fullName ? [fullName] : owners.flatMap((owner) =>
        readdirSync(join(ctx.root, 'repositories', owner)).filter((name) => name.endsWith('.yaml')).sort()
          .map((name) => `${owner}/${name.slice(0, -5)}`));
      const repositories = names.map((name) => {
        try {
          const repo = managedRepository(ctx, state, name);
          const facts = variableFacts(ctx, repo, config, state);
          const { current, ceiling } = retention(ctx, repo);
          return {
            repository: name, id: repo.id, expectedDigest: facts.desired.digest, bound: facts.desired.bound,
            variable: facts.current === null ? 'missing' : facts.desiredMatches ? facts.boundToState ? 'managed' : 'untracked' : 'drift',
            retentionDays: current.days, ceiling, minimumPolicyDays: facts.desired.minimumDays,
            compliant: facts.desired.bound && facts.desiredMatches && facts.boundToState?.value === facts.current
              && facts.boundToState?.repository_id === repo.id
              && Math.min(current.days, ceiling) >= facts.desired.minimumDays && current.days <= 90,
          };
        } catch (error) {
          return { repository: name, error: (error as Error).message };
        }
      });
      return { healthy: repositories.every((entry) => entry.compliant === true), repositories };
    }

    const repository = managedRepository(ctx, state, fullName!);
    if (native) {
      if (!apply) {
        const plan = { head, ...retentionPlan(ctx, repository, config, requested) };
        return { ...plan, file, sha256: saveReviewed(file, plan) };
      }
      const reviewed = readReviewed(file, sha256) as { after?: number };
      const actual = { head, ...retentionPlan(ctx, repository, config, reviewed?.after) };
      if (canonicalJson(actual) !== canonicalJson(reviewed) || actual.action === 'blocked') fail('PlanStale', 'retention plan is blocked or live facts changed.');
      if (actual.action === 'set') {
        writeRepositoryRetention(ctx, repository, actual.after);
        try {
          const verified = managedRepository(ctx, state, repository.full_name);
          if (retention(ctx, verified).current.days !== actual.after) fail('VerifyFailed', 'retention read-back did not equal the reviewed value.');
        } catch (error) {
          fail('VerifyFailed', `${repository.full_name}: PUT returned 204 but read-back is unverified. ${(error as Error).message}`);
        }
      }
      return { ...actual, verified: true };
    }

    const facts = variableChange(ctx, repository, config, state);
    const operation = facts.operation;
    const base = {
      version: 1, kind: 'variable', head, repository: repository.full_name, id: repository.id,
      address: facts.address, after: facts.desired.digest, before: facts.current === null ? null : digest(facts.current),
      retentionDays: facts.retentionDays, action: operation,
    };
    if (operation === 'unchanged' && !apply) return base;
    if (operation === 'unchanged') fail('PlanStale', 'the variable already matches; no reviewed transition remains.');

    const importNames = operation === 'import' ? [repository.full_name] : [];
    const planTofu = tofuRunner({ ...ctx, env: { ...ctx.env, TF_VAR_artifact_policy_imports: JSON.stringify(importNames) } }, token);
    const verifyPlan = (planPath: string) => {
      const plan = JSON.parse(checkedTofu(planTofu, ['show', '-json', planPath])) as Plan;
      assertArtifactVariablePlan(plan, repository.owner, repository.name, facts.desired.value, facts.current, operation, repository.id);
    };

    if (!apply) {
      if (existsSync(file)) fail('PlanRefused', 'choose a new path for the reviewed document.');
      const folder = mkdtempSync(join(ctx.root, '.adoption', 'artifact-policy-'));
      const planPath = join(folder, 'variable.tfplan');
      checkedTofu(planTofu, [
        'plan', '-input=false', '-no-color', `-out=${planPath}`, `-target=${facts.address}`,
        '-target=data.github_repository.canary_the_running_dev', '-target=data.github_repository.canary_absolutezerodev',
      ]);
      verifyPlan(planPath);
      const review = { ...base, planPath, planDigest: digest(readFileSync(planPath)) };
      return { ...review, file, sha256: saveReviewed(file, review) };
    }

    const reviewed = readReviewed(file, sha256) as { planPath: string; planDigest: string };
    const planPath = reviewed?.planPath;
    if (typeof planPath !== 'string') fail('PlanStale', 'the reviewed document has no saved variable plan.');
    const planBytes = readFileSync(planPath);
    if (canonicalJson(reviewed) !== canonicalJson({ ...base, planPath, planDigest: digest(planBytes) })) {
      fail('PlanStale', 'the saved variable plan, state or live facts changed.');
    }
    // The reviewed plan may live in a synced folder. Verify and apply an isolated
    // copy of the exact bytes that passed the digest check.
    const applyFolder = mkdtempSync(join(tmpdir(), 'subzerodev-policy-apply-'));
    const applyPath = join(applyFolder, 'variable.tfplan');
    try {
      writeFileSync(applyPath, planBytes, { flag: 'wx', mode: 0o600 });
      verifyPlan(applyPath);
      const refreshed = variableChange(ctx, managedRepository(ctx, state, repository.full_name), config, state);
      if (canonicalJson(refreshed) !== canonicalJson(facts)) fail('PlanStale', 'live variable or retention changed during plan verification.');
      const result = planTofu(['apply', '-input=false', '-no-color', applyPath], []);
      if (result.code !== 0) fail('ApplyFailed', `${repository.full_name}: apply failed. Inspect state and read-back before retrying. ${result.stderr.trim()}`);
    } finally {
      if (existsSync(applyPath)) unlinkSync(applyPath);
      rmdirSync(applyFolder);
    }
    const verified = managedRepository(ctx, state, repository.full_name);
    if (readActionsVariable(ctx, verified, policyVariable) !== facts.desired.value) fail('VerifyFailed', `${repository.full_name}: Actions variable read-back differs.`);
    const afterState = (JSON.parse(checkedTofu(planTofu, ['show', '-json'])) as { values?: { root_module?: StateModule } }).values?.root_module;
    const saved = stateValues(afterState, facts.address);
    if (saved?.repository_id !== verified.id || saved.value !== facts.desired.value) fail('VerifyFailed', `${repository.full_name}: state read-back differs.`);
    return { ...base, verified: true };
  } finally {
    lock.release();
  }
}

/* node:coverage ignore next 5 */
if (isMain(import.meta.url)) await main(() => {
  const result = runPolicy(process.argv.slice(2));
  writeJson(result);
  if ('healthy' in result && result.healthy === false) process.exitCode = 1;
});
