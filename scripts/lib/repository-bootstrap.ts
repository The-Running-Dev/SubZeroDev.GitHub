import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from './artifact-policy.ts';
import type { Context } from './context.ts';
import { fail } from './errors.ts';
import { assertNonDestructivePlan, assertTargetScopedPlan } from './plan-guard.ts';
import type { Phase, Plan } from './plan-guard.ts';
import type { Owner } from './owners.ts';
import type { ProcessOptions } from './process.ts';

type Tofu = (args: string[], processOptions?: ProcessOptions) => string;
export interface BootstrapFacts {
  head: string;
  stateDigest: string;
  owner: Owner;
  name: string;
  phase: Phase;
  publish: boolean;
  seed: string;
  definition: string;
  live: unknown;
  rulesetId?: number;
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const isSha256 = (value: string) => /^[a-f0-9]{64}$/.test(value);

export function bootstrapStateDigest(root: string): string {
  const file = join(root, 'terraform.tfstate');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    fail('WrongHost', 'reviewed bootstrap needs the existing encrypted terraform.tfstate on the state host.');
  }
  const bytes = readFileSync(file);
  if (!isEncrypted(bytes)) fail('WrongHost', 'terraform.tfstate is not in the expected encrypted format.');
  return digest(bytes);
}

function isEncrypted(bytes: Buffer): boolean {
  const { encrypted_data: data } = JSON.parse(bytes.toString('utf8')) ?? {};
  return typeof data === 'string' && data.length > 0;
}

// A digest names both the encrypted binary and the state, configuration and live facts
// under which it can run. Verification copies the binary outside the synced checkout.
export function reviewedBootstrap(ctx: Context, tofu: Tofu, facts: BootstrapFacts, approval: string | undefined,
  assertFresh: () => void, applyStarted: () => void): void {
  const { phase, owner, name, publish } = facts;
  const plans = join(ctx.root, '.adoption', 'repository-plans');
  const review = (bytes: Buffer) => Buffer.from(`${JSON.stringify({ version: 1, ...facts, planDigest: digest(bytes) }, null, 2)}\n`);
  const inspect = (path: string): Plan => {
    const plan = JSON.parse(tofu(['show', '-json', path])) as Plan;
    assertNonDestructivePlan(plan, false);
    assertTargetScopedPlan(plan, phase, name, true, publish, owner);
    if (phase === 'Activate' && !plan.resource_changes?.some(({ change }) =>
      change.actions[0] === 'update' && change.before?.id === String(facts.rulesetId))) {
      fail('IdentityMismatch', 'the activation plan ruleset ID differs from the live adoption record.');
    }
    if (plan.resource_drift?.some(({ change }) => change.actions.length !== 1 || change.actions[0] !== 'no-op')) {
      fail('PlanRefused', 'the reviewed bootstrap would record remote drift.');
    }
    return plan;
  };
  const planTo = (path: string, preview: boolean) => {
    tofu(['plan', '-input=false', '-no-color', `-out=${path}`], preview ? { stdio: 'inherit' } : {});
    return inspect(path);
  };

  if (approval === undefined) {
    mkdirSync(plans, { recursive: true });
    const staging = mkdtempSync(join(plans, 'preview-'));
    try {
      const path = join(staging, 'bootstrap.tfplan');
      planTo(path, true);
      assertFresh();
      const bytes = readFileSync(path);
      if (!isEncrypted(bytes)) fail('PlanRefused', 'OpenTofu did not save an encrypted plan.');
      const document = review(bytes);
      const sha256 = digest(document);
      writeFileSync(join(staging, 'review.json'), document, { flag: 'wx', mode: 0o600 });
      const retained = join(plans, sha256);
      renameSync(staging, retained);
      ctx.log.success(`${phase} ${owner}/${name} with main at ${facts.seed}.`);
      ctx.log.info(`Saved review at ${retained}; approval SHA-256 ${sha256}.`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return;
  }

  const folder = join(plans, approval);
  const document = readFileSync(join(folder, 'review.json'));
  const bytes = readFileSync(join(folder, 'bootstrap.tfplan'));
  if (digest(document) !== approval || !document.equals(review(bytes)) || !isEncrypted(bytes)) {
    fail('PlanStale', 'the approved plan, state, checkout, seed or live facts changed.');
  }
  const isolated = mkdtempSync(join(tmpdir(), 'subzerodev-bootstrap-'));
  try {
    const exact = join(isolated, 'reviewed.tfplan');
    writeFileSync(exact, bytes, { flag: 'wx', mode: 0o600 });
    const approved = inspect(exact);
    const current = planTo(join(isolated, 'recheck.tfplan'), false);
    const changes = (plan: Plan) => canonicalJson([plan.resource_changes, plan.resource_drift, plan.output_changes]);
    if (changes(approved) !== changes(current)) fail('PlanStale', 'a read-only recheck differs from the approved plan.');
    assertFresh();
    applyStarted();
    tofu(['apply', '-input=false', exact], { stdio: 'inherit' });
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}
