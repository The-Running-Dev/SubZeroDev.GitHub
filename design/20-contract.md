# Contract — SubZeroDev.GitHub: adopt the SubZeroDev repositories

From `design/10-design.md`, which was revised after two red-team passes:
`design/redteam/2026-12-11-10-design.md` (pass 1) and `design/redteam/2026-12-12-10-design.md`
(pass 2). All premises are confirmed (D14). Owner decisions D8, D9 and D10 are decided
(D11, D12, D13). Written once; a pull request that departs from it says so.

## Invariants

- **I1 — Effective protection never weakens** *(D8, decided)*.
  - **What may not weaken:** for every adopted repository, at every point of the adoption
    except the residual window below, the effective protection of `main` must not be weaker
    than it was when the snapshot was taken (`compareProtection` returns no weakening).
    The only exceptions are the reductions listed in its adoption record.
  - **Classic removal:** classic protection is removed only for a repository that meets
    all three conditions:
    - `verifyMainRules` returned `Verified` for it in the same run;
    - its classic protection, `Main` ruleset and rules for `main`, read again just before
      the delete, equal the reads taken before the plan;
    - those reads equal the snapshot's stable fields.
  - **Repositories with no protection:** a repository that had neither a `Main` ruleset nor
    classic protection stays unprotected until its apply creates the ruleset. It is never
    reported as adopted before it verifies.
  - **Residual window:** a change made by someone else between the last read and the
    DELETE request is not detected. This is accepted.

  *Maintained by: adopt prepare (reductions), `assertAdoptionPlan`, adopt apply.*
- **I2 — Checks carried over.** For every adoption record, each check in its `checks` must
  be in the repository's YAML `required_checks` with the same pin.
  - **Pin exception:** where the record's `pins` resolves a context differently, the
    resolved pin applies instead. A resolution that broadens the pin must also be a listed
    reduction (I1).
  - **Contents of `checks`:** the union of the checks read from the pre-adoption `Main`
    ruleset and from classic protection, plus any checks added by later refreshes. An
    entry is never removed once merged.

  *Maintained by: `unionChecks`, adopt prepare, check script.*
- **I3 — Exclusions are untouchable.** No script writes to, imports, transfers or plans a
  change for a repository in the exclusion list. *Maintained by: every script, through
  `assertNotExcluded` before any step that can lead to a write.*
- **I4 — Transfers only when approved and confirmed** *(D9, decided)*. `transferRepository`
  sends a request only when all of the following hold:
  - the entry is in `config/transfers.json` as read from `origin/main` after a fetch;
  - the source repository's id equals the entry's `source_id`, and its `full_name` is
    `<from>/<name>`;
  - the destination name is proven vacant;
  - the operator typed the source id at an interactive terminal in the same run;
  - the repository is not in state.

  *Maintained by: transfer script.*
- **I5 — Adoption plans are scoped.** A plan applied by adopt apply contains only these
  changes, and only for the selected records (`var.adopt`):
  - imports of the repository and its `Main` ruleset, each importing the id its record
    holds;
  - in-place updates of those resources;
  - creation of a `Main` ruleset for a repository whose record has none.

  No delete, no replace, no change at any other address, and no protection value weaker
  than I1 allows. *Maintained by: `assertAdoptionPlan`.*
- **I6 — Snapshot before change; preparing again changes nothing.**
  - **Order of writes:** a repository's adoption snapshot is complete on disk before its
    YAML or record is written. Every write goes to a temporary file and is renamed into
    place.
  - **Re-running prepare:** when the stable fields are equal, a second prepare writes no
    file. It completes a half-written prepare only when the surviving half equals what it
    would write; otherwise it refuses.
  - **Snapshot after the import:** once the repository is in state, its snapshot is not
    rewritten except by an amendment refresh.
  - **Transfer snapshot:** complete before phase `requested`, and never overwritten once
    that phase is written. A refusal before `requested` allows a fresh one.

  *Maintained by: adopt prepare, transfer script.*
- **I7 — One owner per folder.**
  - A YAML file's owner is its folder name under `repositories/`.
  - Each module call reads only its own folder.
  - A name present in both folders fails the plan.

  *Maintained by: root config.*
- **I8 — Existing addresses are stable.** No resource address of the 4 pre-existing
  managed repositories changes. *Maintained by: root config.*
- **I9 — Converged means clean.** `checkAdoption` returns no findings only if all of these
  hold:
  - **Plan and canaries:** `tofu plan` with an empty `var.adopt` reports no changes, and
    both owner canaries pass.
  - **Complete inventory:** for each owner, the unarchived `SubZeroDev.*` repositories
    split exactly into pre-existing, adopted and excluded, with no repository in two of
    those sets.
  - **Pre-existing repositories:** each has its YAML and state.
  - **Adoption records:** each has its YAML, its state, the GitHub id it records, and
    progress `complete`.
  - **No orphan YAML:** no YAML outside the pre-existing set lacks an adoption record. A
    repository created by `new-repository` or `new-project` has one, written by that run
    (D22), or by `adopt:record` when that run stopped before it (D25).
  - **Classic protection:** no adopted repository's `main` has it.
  - **Verification:** each repository passes `verifyMainRules`.
  - **I2** holds.
  - **Exclusions:** each excluded repository's normalised baseline is equal field by
    field.

  *Maintained by: check script.*
- **I10 — State changes only from `main`.** Adopt apply writes state only from a checkout
  whose `HEAD` equals `origin/main` and whose tracked files are unmodified. *Maintained by:
  adopt apply.*
- **I11 — One writer** *(D10, decided)*.
  - **Scope:** adopt prepare, apply, rebind, record, takeover, transfer prepare, transfer,
    check, `new-repository` and `new-project`.
  - **Rules:** each of them refuses on any host other than the one named in
    `.adoption/host.json`, and in a linked git worktree. Each holds the run lock from start
    to finish.
  - **Lock from another host:** such a lock is never replaced automatically.

  *Maintained by: `acquireRunLock`, `assertStateHost`.*
- **I12 — Identity is the GitHub id and the exact full name.** A record, snapshot or
  transfer entry refers to one GitHub repository id. A read whose id or `full_name` differs
  from the one expected is an error, never a match; this includes a redirect after a
  transfer. *Maintained by: `github.ts`, the adopt, transfer and check scripts, and the
  owner canary.*
- **I13 — Absence and vacancy are proven, not inferred.**
  - **Absence:** a read reports a thing as absent only on a response that says so: an
    empty list, GitHub's "Branch not protected", or a 409 "Git Repository is empty" for a
    ref. A 404 on a repository is `NotFound`, never "absent".
  - **Vacancy:** a name is vacant under an organization only after `proveVacant`.

  *Maintained by: `github.ts`.*
- **I14 — The provider resolves the intended owner** *(new, pass-2 F1)*.
  - **Before tofu or gh runs:** no tofu or gh process starts while any of `GITHUB_OWNER`,
    `GITHUB_ORGANIZATION`, `GITHUB_BASE_URL`, `GH_HOST`, `GH_ENTERPRISE_TOKEN` or
    `GITHUB_ENTERPRISE_TOKEN` is set, and child environments never carry them.
  - **Owner canary:** each provider configuration carries an owner canary. A plan fails
    when the canary's `full_name` or id differs.

  *Maintained by: `assertProviderEnvironment`, root config.*
- **I15 — Pending adoptions are invisible to ordinary plans** *(new, pass-2 F7)*.
  - **Selection:** a repository with an adoption record is in a module map only when its
    progress is `in_state` or later, or it is selected in `var.adopt`.
  - **Import blocks:** they exist only for selected names.
  - **Stopped runs:** a plan with no selection fails while any progress file is at
    `applying`.

  *Maintained by: root config, adopt apply.*

## Public surface

TypeScript, Node 22.18+, in the existing style (`Context` passed in, tests substitute it).

```ts
// scripts/lib/owners.ts
export type Owner = 'The-Running-Dev' | 'AbsoluteZeroDev';
export const owners: readonly Owner[];
export function moduleAddress(owner: Owner, name: string): string;   // module.repository[...] | module.organization_repository[...]
export function definitionPath(root: string, owner: Owner, name: string): string;
export function readExclusions(root: string): ReadonlyMap<string, Exclusion>;
export function readPreexisting(root: string): ReadonlySet<string>;   // config/adoptions.json "preexisting"
export function assertNotExcluded(exclusions: ReadonlyMap<string, Exclusion>, name: string): void;

// scripts/lib/run-lock.ts
export interface RunLock { release(): void }
export function assertStateHost(root: string): void;   // throws WrongHost, NotPrimaryCheckout, ConflictedCopy, StateRolledBack
export function acquireRunLock(root: string, command: string): RunLock;
//   calls assertStateHost; throws RunLocked; replaces only a dead holder on this host, under
//   run.lock.reclaim, and logs it; release() records the state's serial and lineage in host.json
export function takeOver(root: string, fromHost: string, confirm: (prompt: string) => string): void;
//   operator only; quarantines the old lock and host file; refuses on conflicted copies

// scripts/lib/github.ts — environment and access
export function assertProviderEnvironment(env: NodeJS.ProcessEnv): void;   // throws ProviderEnvironment
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;   // without the provider variables
// Every call runs `gh api` with GH_TOKEN set to GITHUB_TOKEN. Throws NoToken if GITHUB_TOKEN
// is unset, TokenMismatch if GH_TOKEN is set to anything else.
export function assertAccess(ctx: Context, owner: Owner): void;   // personal: token login = owner; organization: membership role admin

// scripts/lib/github.ts — reads
export interface RequiredCheck { context: string; integration_id?: number }   // absent = any app
export interface RepositoryState {
  id: number; owner: Owner; name: string; full_name: string; visibility: 'public' | 'private';
  description: string; homepage_url: string | null; topics: string[];
  default_branch_name: string;   // what GitHub reports; "main" even for an empty repository
  archived: boolean; admin: boolean;
}
//   readRepository throws IdentityMismatch when full_name ≠ `${owner}/${name}` (a redirect)
export type BranchFacts =
  | { kind: 'HasMain' }                          // git/ref/heads/main 200
  | { kind: 'Branchless' }                       // branches [] and ref 409 "Git Repository is empty"
  | { kind: 'MainMissing'; branches: string[] }; // branches exist, no main → DefaultBranchNotMain or ApiFailed
export function readBranchFacts(ctx: Context, owner: Owner, name: string): BranchFacts;
export interface Ruleset {
  id: number; name: string; source: 'Repository' | 'Organization';
  enforcement: 'active' | 'disabled' | 'evaluate'; target: string;
  include: string[]; exclude: string[]; bypass_actors: unknown[];
  checks: RequiredCheck[]; raw: unknown;
}
export interface BranchRule { type: string; ruleset_id: number; parameters: unknown }
export interface ClassicProtection { checks: RequiredCheck[]; raw: unknown }   // app_id null or -1 → no integration_id
export function readRepository(ctx: Context, owner: Owner, name: string): RepositoryState;       // 404 → NotFound
export function readRepositoryById(ctx: Context, id: number): RepositoryState;                   // 404 → NotFound
export function readRuleset(ctx: Context, owner: Owner, name: string, id: number): Ruleset;      // 404 → NotFound
export function rulesetExists(ctx: Context, owner: Owner, name: string, id: number): boolean;  // false only on 404
export function readMainRuleset(ctx: Context, owner: Owner, name: string): Ruleset | null;       // null only when the list has no "Main"
export function readRulesForBranch(ctx: Context, owner: Owner, name: string, branch: string): BranchRule[];
export function readClassicProtection(ctx: Context, owner: Owner, name: string, branch: string): ClassicProtection | null;  // null only on "Branch not protected"
export function listOwnerRepositories(ctx: Context, owner: Owner, prefix: string): RepositoryState[];  // private included
export type Vacancy =
  | { kind: 'Vacant'; listed: number; owned_private: number; public: number }
  | { kind: 'Taken'; id: number }
  | { kind: 'Unproven'; reason: string };
export function proveVacant(ctx: Context, organization: Owner, name: string): Vacancy;
//   404 (or a redirect to another name) + admin role + paginated type=all listing without the
//   name (case-insensitive) + listing length = owned_private_repos + public_repos
export function unionChecks(ruleset: RequiredCheck[], classic: RequiredCheck[], pins: Readonly<Record<string, number | null>>): RequiredCheck[];
//   stable order by context; one entry per context; throws ChecksConflict for a context with
//   two different pins (pinned vs unpinned counts) unless `pins` resolves it (null = any app)

export type CheckObservation = 'Observed' | 'ObservedOtherApp' | 'NotObserved' | 'NoMergedPullRequests' | 'HistoryMissing';
export type CommitKind = 'head' | 'merge' | 'test_merge';
export function observeChecks(ctx: Context, owner: Owner, name: string, checks: RequiredCheck[], pullRequests: number):
  Array<{ check: RequiredCheck; observation: CheckObservation; apps: number[];
          seen: Array<{ kind: CommitKind; sha: string; via: 'check_run' | 'status' }> }>;
//   head and recorded merge commits of the last `pullRequests` merged pull requests, and the
//   test-merge commit of up to 5 open ones; advisory only

// scripts/lib/protection.ts — pure
export interface EffectiveProtection {
  pull_request_required: boolean; required_approving_review_count: number;
  dismiss_stale_reviews: boolean; require_code_owner_review: boolean; require_last_push_approval: boolean;
  required_conversation_resolution: boolean; allowed_merge_methods: string[];
  required_checks: RequiredCheck[]; strict_required_checks: boolean;
  block_deletion: boolean; block_force_push: boolean; linear_history: boolean; signatures: boolean;
  lock_branch: boolean; push_restricted: boolean; bypass_actors: string[]; admins_bound: boolean;
}
export function effectiveProtection(classic: ClassicProtection | null, rules: BranchRule[], rulesets: Ruleset[]): EffectiveProtection;
export interface Weakening { field: keyof EffectiveProtection; before: unknown; after: unknown }
export function compareProtection(before: EffectiveProtection, after: EffectiveProtection): Weakening[];
export interface Reduction { field: keyof EffectiveProtection; before: unknown; after: unknown; reason: string }
export function unlisted(weakenings: Weakening[], reductions: readonly Reduction[]): Weakening[];
export function keptStricter(before: EffectiveProtection): RepositoryProtection;   // the YAML `protection` block
export interface RepositoryProtection { strict_required_checks?: boolean; required_approving_review_count?: number; allowed_merge_methods?: string[] }

// scripts/lib/github.ts — writes (each idempotent)
export type RemoveResult = 'Removed' | 'AlreadyAbsent';
export function removeClassicProtection(ctx: Context, owner: Owner, name: string, branch: string): RemoveResult;  // re-reads to confirm
export type InitResult = 'Initialised' | 'AlreadyHasBranch';
export function initialiseMain(ctx: Context, owner: Owner, name: string): InitResult;
//   create-only README.md on main via the contents API (no sha); if main appeared since the
//   last read, throws BaselineChanged; never writes when readBranchFacts is HasMain
export type TransferRequestResult = 'Requested' | 'AlreadyRequested';
export function requestTransfer(ctx: Context, sourceId: number, from: Owner, to: Owner): TransferRequestResult;
export function awaitArrival(ctx: Context, sourceId: number, to: Owner, waitSeconds: number): 'Arrived';   // throws TransferTimeout

// scripts/lib/plan-guard.ts — added
export function assertAdoptionPlan(plan: Plan, selected: readonly AdoptionRecord[], before: ReadonlyMap<string, EffectiveProtection>): void;
export type VerifyResult =
  | { kind: 'Verified'; ruleset_id: number; retained: Array<{ ruleset_id: number; rules: string[] }> }
  | { kind: 'Mismatch'; reasons: string[] };   // e.g. "main ref missing", "ruleset 12 not in rules for main", "strict weaker than before"
export function verifyMainRules(ctx: Context, owner: Owner, name: string, rulesetId: number,
  expected: { checks: RequiredCheck[]; protection: RepositoryProtection },
  before: EffectiveProtection, reductions: readonly Reduction[]): VerifyResult;
//   Verified only if: default branch name is main and the main ref exists; the ruleset is
//   active, targets branches, includes ~DEFAULT_BRANCH, has no bypass actors, and has the
//   standard's rules with `expected.protection` and exactly `expected.checks`; the rules for
//   main include that ruleset id's rules; and compareProtection(before, live) has nothing
//   outside `reductions`. Rules from other sources are allowed and returned as `retained`.
//   One function, used by apply and by the check (pass-2 F16).

// scripts/adopt-repository.ts
export interface PrepareOptions {
  owner: Owner; names: string[]; pins?: Record<string, number | null>;
  reduce?: Reduction[]; refresh?: boolean;
}
export interface PrepareReport {
  name: string; result: 'Prepared' | 'AlreadyPrepared' | 'Completed' | 'Refreshed' | 'Amended';
  checks: RequiredCheck[]; protection: RepositoryProtection; reductions: Reduction[];
  observations: ReturnType<typeof observeChecks>; retained: Array<{ id: number; name: string; source: string }>;
  initialiseMain: boolean;
}
export function prepareAdoption(options: PrepareOptions, ctx: Context): PrepareReport[];
export interface ApplyReport {
  name: string; result: 'Adopted' | 'AlreadyAdopted' | 'BaselineChanged';
  changed?: string[]; initialised: InitResult | 'NotNeeded';
  verify?: VerifyResult; classic?: RemoveResult | 'None' | 'Kept';
}
export function applyAdoptions(ctx: Context): ApplyReport[];
export function rebindAdoption(owner: Owner, name: string, ctx: Context): { old: number; current: number | null };
//   takes a snapshot first when the repository has none (a created repository, D22)
export function writeProgress(ctx: Context, owner: Owner, name: string, phase: Phase): void;   // exported for new-repository

// scripts/new-repository.ts (D21, D22)
export interface RepositoryOptions {
  owner?: Owner;   // default The-Running-Dev
  name: string; description: string; visibility?: 'public' | 'private'; topics?: string[];
  requiredChecks?: string[]; path?: string; planOnly?: boolean; force?: boolean; publish?: boolean;
}
export function createRepository(options: RepositoryOptions, ctx: Context, machine?: Machine): void;
export function createRepositoryLocked(options: RepositoryOptions, ctx: Context): void;   // new-project, under its lock
//   after a successful creation apply: progress `complete`, then the adoption record
//   (owner, name, GitHub id, the state's Main ruleset id, checks from --required-check,
//   previous_ruleset_ids [], pins {}, reductions [], initialise_main false), through
//   writeCreatedRecord; a stop before the record names `adopt:record` (D25)

// adopt:record (D24, D25) — the record repair for a creation stopped before its record
export interface RecordOptions { owner: Owner; name: string }   // both required; no default owner
export function recordRepository(options: RecordOptions, ctx: Context, machine?: Machine): AdoptionRecord;
//   under the run lock, after assertNoAdoptionPending; refuses Managed, Excluded, NotCreated
//   from the files before any OpenTofu or GitHub call; proves identity from the state's
//   repo_id, the repositories output and GitHub (IdentityMismatch); checks from the YAML;
//   writes only progress and the record; never plans, applies, pushes or writes to GitHub
export function writeCreatedRecord(ctx: Context, record: AdoptionRecord): void;
//   progress `complete` with the current state serial, then the record appended in name
//   order; shared by new-repository and adopt:record

// scripts/lib/plan-guard.ts — changed (D21)
export function assertTargetScopedPlan(plan: Plan, phase: 'Create' | 'Activate', owner: Owner, name: string,
  withPath: boolean, publish?: boolean): void;   // addresses from moduleAddress(owner, name)

// scripts/transfer-repository.ts
export type TransferRiskCategory = 'outside_collaborators' | 'non_member_assignees' | 'packages' | 'oidc_workflows';
export interface TransferEntry {
  name: string; source_id: number; from: Owner; to: Owner;
  accept: TransferRiskCategory[]; accepted_losses?: string[];
}
export type TransferPhase = 'snapshot' | 'requested' | 'arrived' | 'verified' | 'loss';
export function prepareTransfers(names: string[], from: Owner, to: Owner, ctx: Context): TransferEntry[];
export function readApprovedTransfers(ctx: Context): TransferEntry[];   // from origin/main after a fetch
export function transferListed(names: string[], ctx: Context, confirm: (prompt: string) => string):
  Array<{ name: string; phase: TransferPhase; result: 'Transferred' | 'AlreadyAtTarget' | 'Resumed'; losses: string[] }>;

// scripts/check-adoption.ts
export type Finding =
  | { kind: 'PlanNotEmpty'; addresses: string[]; outputs: string[] }
  | { kind: 'CanaryFailed'; owner: Owner; got: string | null }
  | { kind: 'Undefined'; owner: Owner; name: string }
  | { kind: 'Uncategorised'; owner: Owner; name: string; in: Array<'preexisting' | 'adopted' | 'excluded'> }
  | { kind: 'PreexistingIncomplete'; name: string; missing: Array<'yaml' | 'state'> }
  | { kind: 'RecordIncomplete'; owner: Owner; name: string; missing: Array<'yaml' | 'state' | 'progress'> }
  | { kind: 'RecordMissing'; owner: Owner; name: string }   // YAML outside preexisting without a record
  | { kind: 'IdentityMismatch'; owner: Owner; name: string; recorded: number; actual: number }
  | { kind: 'BindingLost'; owner: Owner; name: string; recorded_ruleset: number; live_ruleset: number | null }
  | { kind: 'ClassicProtectionLeft'; owner: Owner; name: string }
  | { kind: 'VerifyMismatch'; owner: Owner; name: string; reasons: string[] }
  | { kind: 'ChecksDropped'; owner: Owner; name: string; missing: RequiredCheck[] }
  | { kind: 'ExcludedChanged'; name: string; fields: Array<{ path: string; before: unknown; after: unknown }> };
export function checkAdoption(ctx: Context, machine?: Machine): { findings: Finding[]; observations: Record<string, ReturnType<typeof observeChecks>> };
```

**Callers may rely on:**
- every write returning a result rather than throwing when the target already holds;
- reads following I12 and I13;
- `verifyMainRules` reading GitHub, never state.

**Callers must never:**
- call a write for an excluded name;
- call `removeClassicProtection` without a `Verified` result and an unchanged pre-delete
  re-read for that repository from the same run;
- call `gh` or parse its output outside `github.ts`;
- start a child process with the raw environment;
- run a state-changing step without holding the run lock.

Command line:

```
npm run adopt:prepare -- --owner <Owner> --name <name> [--name <name> ...] [--pin <context>=<integration id>|any ...]
                         [--reduce <field>=<value>:<reason> ...] [--refresh]
npm run adopt:apply [-- --owner <Owner> --name <name>]
npm run adopt:rebind -- --owner <Owner> --name <name>
npm run adopt:takeover -- --from <host>
npm run transfer:prepare -- --from <Owner> --to <Owner> --name <name> [--name <name> ...]
npm run transfer -- --name <name> [--name <name> ...]
npm run check:adoption
```

- **`adopt:prepare` limits:** it refuses when it would leave more than 10 records not yet
  complete.
- **`adopt:apply`:** without options it selects every incomplete record. With `--owner` and
  `--name`, both or neither, it acts on that one record only. A targeted run refuses a name
  with no record (`InvalidOption`), and refuses with `AdoptionPending`, before any write,
  while another repository's progress is `applying`.
- **`adopt:takeover` and `transfer`:** they require an interactive terminal.
- **`new-repository` and `new-project`:**
  - they keep their arguments and gain `--owner The-Running-Dev|AbsoluteZeroDev`, default
    The-Running-Dev (D21);
  - their YAML path is `repositories/<owner>/<name>.yaml`;
  - they always run the target-scoped guard, for `<owner>`'s module;
  - they refuse with `AdoptionPending` while any record is not complete;
  - they refuse `--visibility private` with The-Running-Dev (`PlanForbidden`), before
    anything is written;
  - they refuse a name that is pre-existing, has an adoption record, or has a YAML under
    the other owner (`Managed`), or is excluded (`Excluded`), even with `--force`; a YAML
    under the same owner still needs `--force`, as today;
  - after the creation apply they write progress `complete` and an adoption record
    (D22); `config/adoptions.json` goes into the same pull request as the YAML;
  - `--capabilities` prints `{ targetScoped: true, owners: Owner[] }`.
- **`adopt:record`** (D25): `npm run adopt:record -- --owner <owner> --name <name>`, both
  required.
  - It reconciles one creation stopped after its apply and before its record.
  - It writes progress `complete` and the record, and nothing else.
  - Its record goes into one pull request with the YAML.
  - It accepts a progress file already at `complete`, and refuses any other phase
    (`NotCreated`).

## Persisted schemas

- **`repositories/<owner>/<name>.yaml`** — key: (folder, file name).
  - **Keys:** the same as today, plus an optional
    `protection: { strict_required_checks, required_approving_review_count, allowed_merge_methods }`.
  - **Migration:** the 4 existing files move to `repositories/The-Running-Dev/` unchanged;
    no state change.
- **`config/adoptions.json`** — committed.
  ```
  {
    "preexisting": ["SubZeroDev.BibleStudy", "SubZeroDev.GitHub", "SubZeroDev.MemoryKit", "SubZeroDev.WindowManager"],
    "adoptions": [{
      "owner": Owner, "name": string, "id": number, "main_ruleset_id": number | null,
      "previous_ruleset_ids": number[], "checks": RequiredCheck[], "pins": { [context]: number | null },
      "reductions": Reduction[], "initialise_main": boolean
    }]
  }
  ```
  Constraints:
  - (owner, name) and id are unique, and no adoption shares a name with `preexisting`.
  - Every entry has a YAML file.
  - `id` never changes, and `checks` only grows.
  - `main_ruleset_id` changes only through rebind, which appends the old value to
    `previous_ruleset_ids`.
  - An entry is removed only together with its YAML (archive).
  - `preexisting` never grows.
  - `new-repository` appends an entry for each repository it creates, with
    `previous_ruleset_ids: []`, `pins: {}`, `reductions: []` and `initialise_main: false`
    (D22). Its progress file is written first, at `complete`. `adopt:record` appends the
    same entry for a creation stopped before it, with `checks` from the YAML (D25).
- **`config/adoption-exclusions.json`** — committed.
  `{ "repositories": [{ "owner", "name", "id", "baseline": Baseline }] }`, where `Baseline`
  holds four parts:
  - `settings`: the normalised repository object;
  - `rulesets`: either `{ "unavailable": "<code>" }` or a map from id to the normalised
    ruleset, with enforcement, conditions, rules, bypass actors and checks;
  - `rules_for_main`: available or unavailable, as for `rulesets`;
  - `classic_protection`: either `"unavailable:<code>"`, `"none"`, or the normalised
    protection with every field.

  Normalising drops `created_at`, `updated_at`, `pushed_at`, `node_id`, every `*_url`,
  `_links`, the counts, `size` and `permissions`. Constraint: a name here has no YAML
  under any owner and no adoption record.
- **`config/transfers.json`** — committed.
  `{ "transfers": [{ "name", "source_id", "from", "to", "accept": TransferRiskCategory[], "accepted_losses"?: string[] }] }`.
  Constraints:
  - `from ≠ to`;
  - a name appears once;
  - `source_id` is written by `transfer:prepare`, not by hand;
  - entries are never removed;
  - the file is read from `origin/main` only.
- **`.adoption/`** — git-ignored (added to `.gitignore` in S1), never committed; every file
  is written to a temporary file and renamed:
  - `host.json`: `{ host, since, state_serial, state_lineage }`.
  - `snapshots/<owner>/<name>.json`:
    `{ taken_at, repository, branch_facts, settings, main_ruleset, rules_for_main, other_rulesets, classic_protection, effective_protection }`
    (raw API JSON plus the derived protection). The stable fields are everything except
    `taken_at`.
  - `progress/<owner>/<name>.json`: `{ phase: 'applying' | 'in_state' | 'verified' | 'complete', at, state_serial }`.
  - `transfers/<name>.json`:
    `{ phase: TransferPhase, phases: { [phase]: at }, source_id, from, to, snapshot: { collaborators, invitations, open_issues, open_pull_requests, environments, secret_names, variable_names, deploy_keys, webhooks, pages, packages, oidc_workflows }, losses?: string[] }`.
  - `run.lock`: `{ pid, host, command, started_at, token }`.
  - `quarantine/<at>-<file>`: anything `adopt:takeover` set aside.
- **State** — the existing encrypted local state.
  - **New addresses:** `module.organization_repository["<name>"].*` for AbsoluteZeroDev,
    and the canary data sources `data.github_repository.canary_<owner>`.
  - **Existing addresses:** `module.repository["<name>"].*` belongs to The-Running-Dev and
    is unchanged.
  - **Output:** `repositories` stays keyed by name and gains `owner`.
  - **New variable:** `adopt` (list of names, default empty); only `adopt:apply` sets it.

## Error semantics

One error class, `AdoptionError`, with a `code`; no bare `Error` from new code.

| Code | Raised by | When | Retryable | Caller does |
|---|---|---|---|---|
| `NoToken` | `github.ts` | `GITHUB_TOKEN` unset | no | stop, report |
| `TokenMismatch` | `github.ts` | `GH_TOKEN` set and different from `GITHUB_TOKEN` | no | stop, report |
| `ProviderEnvironment` | `assertProviderEnvironment` | a provider owner or host variable is set | no | stop, name the variable |
| `CanaryFailed` | root config (plan), check | a provider's canary `full_name` or id differs, or is empty | no | stop before apply |
| `NoAdmin` | `assertAccess`, prepare | token is not the owner, not an organization admin, or lacks admin on the repository | no | stop, report |
| `WrongHost` | `assertStateHost` | host ≠ `.adoption/host.json`, or no host file | no | stop; `adopt:takeover` if the state host is lost |
| `NotPrimaryCheckout` | `assertStateHost` | run from a linked worktree | no | stop |
| `ConflictedCopy` | `assertStateHost`, takeover | a Dropbox conflicted copy of the state or `.adoption/` exists | no | owner resolves by hand |
| `StateRolledBack` | `assertStateHost` | the state's serial is below, or its lineage differs from, what the last run recorded | no | restore the state from Dropbox version history |
| `RunLocked` | `acquireRunLock`, takeover | a live run holds the lock, or a run on another host does; another run is replacing a dead lock; the lock is unreadable | yes (same host) | wait, re-run; another host: takeover |
| `Excluded` | `assertNotExcluded` | name in exclusion list | no | stop, report |
| `NotCreated` | `adopt:record` | no YAML under the owner; a progress file in a phase other than `complete`; or no repository or no `Main` ruleset in the state at `moduleAddress(owner, name)` | no | stop; with no ruleset, finish the apply from a saved plan and re-run (D26); otherwise follow the `Undefined` / `RecordMissing` guidance |
| `NotFound` | `github.ts` | 404 on a repository or ruleset | no | stop; for prepare under AbsoluteZeroDev, run the transfer first |
| `PlanForbidden` | `github.ts`, `new-repository` | 403 "Upgrade to GitHub Pro"; or `--visibility private` with The-Running-Dev | no | stop, report "transfer first"; a baseline records it as `unavailable`; `new-repository` writes nothing |
| `RateLimited` | `github.ts` | 403/429 with rate-limit headers | yes, after reset | stop the run; re-run resumes |
| `ApiFailed` | `github.ts` | any other non-2xx, including a 404 on protection that is not "Branch not protected" | yes | stop the run; re-run resumes |
| `Managed` | prepare, transfer, `new-repository`, `adopt:record` | repository in state, or pre-existing; for `new-repository` and `adopt:record`, also an adoption record or a YAML under the other owner | no | stop; prepare reports `AlreadyAdopted` instead when its record is complete |
| `DefaultBranchNotMain` | prepare, verify | default branch name is not `main` | no | stop, report |
| `ChecksConflict` | `unionChecks` | one context pinned two ways and not resolved by `--pin` | no | stop; owner re-runs prepare with `--pin` |
| `ReductionNotApproved` | prepare, `assertAdoptionPlan` | a weakening not listed in `--reduce` / the record | no | stop; owner lists it or changes the YAML |
| `DefinitionDiffers` | prepare | YAML or record exists and differs from what this run would write | no | stop; owner reconciles by hand |
| `TooManyPending` | prepare | more than 10 records would be incomplete | no | stop; apply the pending ones first |
| `AdoptionPending` | `new-repository`, `new-project`, `adopt:record`, plain plan, targeted `adopt:apply` | an adoption record is not complete, or a progress file is `applying` | no | run `adopt:apply` first |
| `NotOnMain` | apply | `HEAD` ≠ `origin/main` or tracked files modified | no | stop |
| `IdentityMismatch` | prepare, apply, transfer, check, `new-repository`, `adopt:record` | repository id ≠ recorded id, or `full_name` ≠ the expected owner/name; for `adopt:record`, GitHub's id ≠ the state's `repo_id`, or the `repositories` output names another owner or none | no | stop, report both |
| `BaselineChanged` | apply, `initialiseMain` | live protection or branch facts differ from the snapshot or from the pre-plan read | no | skip the repository, keep classic; `adopt:prepare --refresh` and a new pull request |
| `InitFailed` | apply | initial commit rejected for another reason | yes | stop before planning; re-run |
| `PlanRefused` | `assertAdoptionPlan`, check | plan breaks I5; for check, `tofu plan`, `show` or `output` fails other than on a canary | no | stop before apply, print the offending addresses; check prints OpenTofu's message |
| `PlanStale` | apply | OpenTofu rejects the saved plan twice | yes | re-run |
| `ApplyFailed` | apply | `tofu apply` non-zero | yes | stop; progress stays `applying`; remove no classic protection |
| `VerifyFailed` | apply | `verifyMainRules` returns `Mismatch` | no | keep classic protection; print reasons; continue with the next repository; exit non-zero |
| `NotListed` | transfer | name absent from `origin/main`'s transfer list | no | stop |
| `NotApproved` | transfer | name in the working copy's list but not `origin/main`'s | no | stop; merge the entry first |
| `ConfirmationRequired` | transfer, takeover | no interactive terminal, or the typed value differs | no | the operator runs it at a terminal |
| `TargetNameTaken` | transfer | another repository holds the name under the new owner | no | stop |
| `VacancyUnproven` | transfer | `proveVacant` returns `Unproven` | no | stop, print the reason |
| `TransferRisk` | transfer | snapshot has an item in a category not in `accept` | no | stop; phase stays `snapshot`; owner adds the category or deals with the item |
| `TransferRefused` | transfer | GitHub rejects the transfer | no | stop, print GitHub's message |
| `TransferTimeout` | transfer | id not readable under the new owner within `waitSeconds` | yes | re-run; it resumes at `requested` |
| `TransferLoss` | transfer | post-transfer read differs from the snapshot outside `accept` and `accepted_losses` | no | phase `loss`; exit non-zero on this and every re-run until the entry accepts the losses or they are restored |
| `StateLocked` | prepare, apply, check | OpenTofu reports its lock held | yes | wait, re-run |
| `AdoptionDrift` | check | `checkAdoption` returns findings | no | print the report; exit non-zero naming the finding kinds |

## Unresolved

- **U1** — *Settled (pass-1 F12 ruling):* every check is kept; `observeChecks` reports
  producers.
- **U2** — *Settled (D21):* `new-repository` and `new-project` take `--owner`, default
  The-Running-Dev; private under The-Running-Dev is refused.
- **U3** — *Settled (pass-1 F16 ruling):* snapshots live under `.adoption/` in the checkout.
- **U4** — *Settled (D18):* `assertAdoptionPlan` refuses a `Main` ruleset whose rules,
  bypass actors, enforcement or conditions are unknown until apply, and allows other
  computed values. The real GameEngine plan had none.
- **U5** — *Settled (pass-2 F10):* import blocks exist only for names in `var.adopt`, so a
  record's ruleset id is acted on only by `adopt:apply`. The id changes only through
  `adopt:rebind`, which first removes a deleted ruleset still in the state (D20). Whether
  the provider imports a rebound id cleanly is proven in a disposable repository in S6.9.
- **U6** — Whether GitHub still returns check runs on the head and recorded merge commits
  of merged pull requests whose head branch was deleted. Advisory only; S1.29 records it.
- **U7** — *Settled (D22):* a repository created by `new-repository` / `new-project` gets
  a full adoption record and progress `complete` in the same run, so `checkAdoption`
  checks it as adopted.
- **U8** — *Settled (D24, D25):* a creation that stops after its apply but before its
  record is written is reconciled by `adopt:record`, which proves the repository's identity
  from the state and GitHub and writes the record `new-repository` would have written.
## Actions artifact policy

- Both owner aliases publish only a committed, validated schema-1 payload
  under the approved full repository name and numeric ID. A pending
  adoption cannot receive the variable.
- Class modes, allowed windows and the complete list of classes are defined
  centrally. Repository overrides can only set class retention within those
  windows. Unknown, duplicate or invalid input is refused.
- The policy command may apply only an explicitly reviewed single-variable
  OpenTofu plan or a single repository retention change. Both require state
  identity, live identity and read-back. A variable collision preserves the
  current value. Existing plan guards still govern adoption and creation.
- Enforcement starts with a mandatory check at activation. Legacy and
  canonical templates coexist at separate repository names throughout
  migration. The governance change neither moves artifacts nor changes
  release, billing, or runner configuration.
