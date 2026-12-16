# Slices — SubZeroDev.GitHub: adopt the SubZeroDev repositories

From `design/10-design.md` and `design/20-contract.md`, both revised after two red-team
passes: `design/redteam/2026-12-11-10-design.md` and `design/redteam/2026-12-12-10-design.md`.
All premises are confirmed (D14). D8, D9 and D10 are decided (D11, D12, D13).

**Order.** The order proves the riskiest bet first, on one repository: that an existing
repository can be imported through `main` and brought to the standard without a
destructive plan and without weakening protection.

**Ids.** These ids are gaps and are not reused:
- removed in the pass-1 revision: S1.2, S1.5, S1.7, S1.10, S2.4, S3.3, S3.6, S4.5;
- replaced in the pass-2 revision by new ids: S1.12, S1.14, S1.19, S1.20, S2.1, S2.2, S3.1,
  S3.7, S3.8, S3.9, S3.10, S4.1, S6.3, S6.4.

**Live work.** Every live step below needs a separate execution assignment: a transfer, a
GitHub configuration change, a repository initialisation, or an apply against production
state. "Fixture" means a fake runner or mocked-provider test, with no GitHub write.

## Rollout order (pass 2)

1. **S1 — first public adoption (GameEngine).** Before its live apply, the fixture
   criteria for three groups pass:
   - restart: S1.13, S1.25;
   - stale snapshot: S1.30;
   - keeping classic protection: S1.6, S1.22, S1.26, S1.31.
2. **S2 — second owner.** Before any AbsoluteZeroDev import, two groups pass:
   - provider resolution: S2.11, S2.12;
   - output-only change: S2.8.
3. **S3 — transfers.** Before the first live transfer request, S3.18 requires every
   fixture case for these groups to pass:
   - identity: S3.12;
   - approval: S3.17;
   - resume and loss accounting: S3.13, S3.16;
   - branchless initialisation: S3.15.
4. **S4 and S5** — the remaining adoptions under each owner, after S2 (S4 also after S1).
5. **S6** — the converge check and docs.
6. **S7–S9 — created repositories (D21, D22).** S7 proves the riskiest bet first, under
   the default owner: a repository `new-repository` creates comes out clean in
   `check:adoption` because of its record alone. S8 adds `--owner`. S9 proves both live
   on a disposable repository.
7. **S10–S11 — a creation stopped before its record (D24, D25).** S10 proves the riskiest
   bet first, read-only on the state host: `tofu show -json` exposes the GitHub id the
   state holds at a repository's module address. S10 then builds `adopt:record` on fixtures.
   S11 proves it live on a disposable repository.

## S1 — Adopt one public repository end to end
Status: done
Delivers: I can bring one existing public repository that has its own `Main` ruleset and
classic protection under management with a prepare command, a reviewed pull request and an
apply command, keeping its required checks and its stricter settings, and never leaving its
`main` less protected.

Touches:
- `scripts/adopt-repository.ts`;
- the libraries in `scripts/lib/`:
  - `github.ts`;
  - `owners.ts` (The-Running-Dev only);
  - `run-lock.ts`, with state host and takeover;
  - `protection.ts`;
  - `plan-guard.ts` (`assertAdoptionPlan`, `verifyMainRules`);
- the root config:
  - `variables.tf` (`adopt`);
  - `main.tf` (progress-gated maps, and `import` blocks for `var.adopt`);
- `modules/repository`, which gains the `protection` inputs;
- the config files:
  - `config/adoptions.json`, with `preexisting`;
  - `config/adoption-exclusions.json`;
- `.gitignore` (`.adoption/`);
- `repositories/SubZeroDev.GameEngine.yaml`;
- `package.json`: `adopt:prepare`, `adopt:apply`, `adopt:rebind`, `adopt:takeover`;
- tests.

Depends on: none

Acceptance:
  - S1.1 `npm run adopt:prepare -- --owner The-Running-Dev --name SubZeroDev.AgentKit.ExecutionProof-20261109`
    exits non-zero with `Excluded`, makes no GitHub write and no state change, and writes no
    file.
  - S1.3 The YAML's `required_checks` is exactly `docs / Build` and `engine / Result`, each
    with `integration_id: 15368`. Its `description`, `visibility` and `topics` equal
    GitHub's values before the run.

    Observed 2026-12-12: true; the prepare is pull request #79.
  - S1.4 After `adopt:apply`, three reads hold:
    - `verifyMainRules` returns `Verified`;
    - `GET /repos/The-Running-Dev/SubZeroDev.GameEngine/branches/main/protection` returns
      404 "Branch not protected";
    - `GET .../rules/branches/main` lists the `Main` ruleset's id with the same two checks.

    Observed 2026-12-12: `Verified`; the protection read returns 404 "Branch not
    protected"; the rules for `main` are ruleset 19779713's `deletion`, `non_fast_forward`,
    `pull_request` and `required_status_checks` with the two checks.
  - S1.6 Unit tests with a fake runner:
    - a plan containing a `delete` is refused with `PlanRefused`, and no apply is invoked;
    - so is a plan containing a replace;
    - so is a plan with any change at an address outside the selected records;
    - a `Mismatch` from `verifyMainRules` leaves `removeClassicProtection` uncalled.
  - S1.8 After the run, `tofu plan` from `main` reports no changes.

    Observed 2026-12-12: "No changes", exit code 0 with `-detailed-exitcode`.
  - S1.9 U4 is decided from S1.11's real plan, and the decision is recorded in
    `design/90-decisions.md`.

    Observed 2026-12-12: D18.
  - S1.11 `adopt:prepare -- --owner The-Running-Dev --name SubZeroDev.GameEngine` on a
    branch:
    - writes the snapshot under `.adoption/`, the YAML, and the adoption record with the
      repository id and the `Main` ruleset id;
    - prints a plan (`-var adopt=[SubZeroDev.GameEngine]`) that shows two imports and
      passes `assertAdoptionPlan`;
    - leaves `tofu state list` and GitHub unchanged;
    - leaves classic protection in place.

    Observed 2026-12-12: `Plan: 2 to import, 0 to add, 1 to change, 0 to destroy.`; the
    change is `allow_merge_commit` false → true (D18); the state held no GameEngine address
    until apply.
  - S1.13 Apply from a branch and after a stop:
    - `adopt:apply` on the branch exits `NotOnMain`;
    - after the pull request merges, it runs from `origin/main`;
    - in a unit test, an apply stopped after the tofu apply and before classic removal is
      completed by a second `adopt:apply` (verify and removal);
    - a third `adopt:apply` reports `AlreadyAdopted`.

    Observed 2026-12-12: the apply from `origin/main` imported both resources, verified
    and removed classic protection; the next run reported "already adopted". On a branch
    one commit ahead of `origin/main`, `adopt:apply` exits `NotOnMain`.
  - S1.15 Unit tests for `unionChecks`:
    - classic `app_id` null and `-1` become unpinned;
    - `[a@1, b@1]` ∪ `[b@1, c]` is `[a@1, b@1, c]`;
    - `b@1` ∪ `b` and `b@1` ∪ `b@2` throw `ChecksConflict`;
    - with `--pin b=1`, both resolve to `b@1`, and the record keeps the resolution in
      `pins`.
  - S1.16 Unit test: a repository with no `Main` ruleset and no classic protection:
    - prepares a record with `main_ruleset_id: null`;
    - gets a plan that creates the ruleset;
    - is reported adopted only after `Verified`.
  - S1.17 Unit tests for access:
    - `GITHUB_TOKEN` unset → `NoToken`;
    - `GH_TOKEN` set to another value → `TokenMismatch`;
    - a 404 on the repository → `NotFound`, never treated as absent;
    - a 404 on protection without "Branch not protected" → `ApiFailed`;
    - `admin: false` → `NoAdmin`.
  - S1.18 A second `adopt:prepare` started while one holds the run lock exits `RunLocked`.
    A lock left by a dead process on this host is replaced and logged.
  - S1.21 *(D8)* GameEngine's YAML has `protection.strict_required_checks: true` and
    `protection.allowed_merge_methods: [squash, rebase]`; its record has no `reductions`.
    The live `Main` ruleset after apply has both values.

    Observed 2026-12-12:
    - classic protection has strict true;
    - the `Main` ruleset has strict true and allows only squash and rebase.

    After apply, the live `Main` ruleset has strict true and allows only squash and rebase.
  - S1.22 Unit tests for `assertAdoptionPlan`:
    - an import whose imported id differs from the record's id → `PlanRefused`;
    - a planned `Main` ruleset weaker than the snapshot's effective protection →
      `ReductionNotApproved`, unless the record lists that reduction.

    Two weaker examples: strict true → false, and merge methods widened.
  - S1.23 *(pass-2 F7, fixture with mocked providers)* With one pending record for a
    branchless repository and one completed record:
    - a plain `tofu plan`, with no `adopt` variable, plans no import, no ruleset and no
      change for the pending record;
    - the completed record plans no changes;
    - with a progress file at `applying`, the plain plan fails and names the repository;
    - only `-var adopt=[name]` plans the import.
  - S1.24 *(pass-2 F11, replaces S1.12)* Re-running prepare:
    - a second prepare reports `AlreadyPrepared`, and every file under `.adoption/`,
      `repositories/` and `config/` keeps its content hash and modification time;
    - a prepare stopped after the snapshot and YAML writes is completed by the next run
      (`Completed`), which writes only the record;
    - a surviving YAML edited by hand → `DefinitionDiffers` naming the file;
    - a leftover temporary file is deleted.
  - S1.25 *(restart)* Unit tests stop `adopt:apply` at each point and run it again; each
    re-run completes the adoption and removes classic protection only after `Verified`:
    - stopped at `applying`, after the apply failed partway → the re-run plans again;
    - stopped at `in_state` → the re-run verifies;
    - stopped at `verified` → the re-run re-reads and removes classic protection.
  - S1.26 *(pass-2 F16, replaces S1.14)* Unit tests for `verifyMainRules`.

    `Mismatch`, naming the reason, for each of:
    - the `main` ref missing;
    - the ruleset is `disabled` or `evaluate`;
    - include is not `~DEFAULT_BRANCH`;
    - a bypass actor;
    - the ruleset id is absent from the rules for `main`;
    - the checks or `protection` values differ;
    - effective protection is weaker than before.

    And one case that must agree everywhere: a managed `Main` A that equals the YAML, plus
    an inherited ruleset B that is in the snapshot. Prepare, `verifyMainRules` and the
    converge check all return the same result: `Verified`, with B listed as retained, and
    no finding.
  - S1.27 *(pass-2 F15, D10)* Unit tests for the state host:
    - on a host other than `.adoption/host.json` → `WrongHost`;
    - in a linked worktree → `NotPrimaryCheckout`;
    - a lock synced in from another, unavailable host → `RunLocked` naming that host, and
      the lock is never replaced automatically;
    - `adopt:takeover --from <host>` with no terminal → `ConfirmationRequired`;
    - takeover with a Dropbox conflicted copy present → `ConflictedCopy`;
    - with the host name typed, takeover quarantines the old lock and host file, and the
      next run proceeds.
  - S1.28 *(pass-2 F9, replaces S1.19)* Before any other S1 step,
    `config/adoption-exclusions.json` holds SubZeroDev.AgentKit.ExecutionProof-20261109
    with its id and the field-level baseline:
    - normalised settings;
    - rulesets and rules for `main` recorded as `unavailable: PlanForbidden`;
    - classic protection recorded as `unavailable:PlanForbidden`.

    Also, `.adoption/` is in `.gitignore`, and `git status` shows no file under it.

    Observed 2026-12-12: id 1451802994, private; the classic protection read returns 403
    "Upgrade to GitHub Pro".
  - S1.29 *(pass-2 F14, replaces S1.20)* The prepare report lists, per check, its
    `observeChecks` result with the commit kinds (`head`, `merge`, `test_merge`) and the SHA
    where it was seen. It also lists any ruleset other than `Main` that applies to `main`.

    Fixture cases:
    - a check reported only on head commits;
    - a check reported only on a test-merge commit;
    - a check reported as a legacy status;
    - a pull request whose commits return 404 → `HistoryMissing`.

    Observed 2026-12-12: GameEngine pull requests 775, 774 and 773 have head SHAs that
    differ from their merge SHAs.
  - S1.30 *(pass-2 F3, stale snapshot)* Unit tests.

    Repository A is prepared and its pull request merged. Then each of the following
    happens, and each stops `adopt:apply` with `BaselineChanged` naming the field, with no
    plan, no apply and classic protection kept:
    - check B is added to classic protection during review;
    - the `Main` ruleset's enforcement is changed;
    - the default branch is changed.

    A change injected between verify and the pre-delete re-read also gives
    `BaselineChanged` and keeps classic protection.

    The residual race is tested too: a change injected after the pre-delete read is not
    detected, as the design documents, and the post-delete read and report show what was
    removed.
  - S1.31 *(pass-2 F2, D8)* Unit tests for `compareProtection` and `keptStricter`:
    - classic strict true + ruleset strict false → YAML strict true;
    - a review count of 1 in classic protection → YAML count 1;
    - a check pinned to 15368 in one source and unpinned in the other → `ChecksConflict`;
    - resolving that check to unpinned with `--pin` is a weakening that needs a listed
      reduction;
    - an added bypass actor, admins no longer bound, and a widened merge-method set are
      each reported as a weakening.
  - S1.32 Moved to S6 as S6.9 (D19): its first case needs S6's converge check.
  - S1.33 *(pass-2 F1, first half)* Each of `GITHUB_OWNER`, `GITHUB_ORGANIZATION`,
    `GITHUB_BASE_URL`, `GH_HOST`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` makes
    every adopt command exit `ProviderEnvironment` before any `tofu` or `gh` process
    starts. The fake runner sees no call.
Out of scope: the second owner, transfers, adopting more than one repository, any owner
option for `new-repository`.

## S2 — Manage repositories under AbsoluteZeroDev
Status: done
Live 2026-12-12: S2.8, then S2.3.
- S2.8: the production plan exited 2 with 0 resource changes and one output update, `repositories`, adding `owner`. After the apply it exits 0. `tofu state list` kept every managed resource and gained only the two canary data sources, which OpenTofu keeps in the state.
- S2.3: SubZeroDev.Infra was prepared (#82), imported and verified. Its `Main` ruleset is 28406752, and it had no classic protection. `tofu plan` afterwards exits 0.
- The first `adopt:apply` stopped after the import, at `in_state`, because Dropbox held the progress file and the rename failed with EPERM. The second run resumed it. Atomic writes now retry such a rename for about two seconds.
Reconciled: the same name in both owner folders, and a lost progress file, fail at `tofu validate`, before any plan. `tofu test` cannot plan an import under a mocked provider, so S2.9 checks the imports at the organization address through the locals that build them, with a plan targeted at one unrelated instance. The guard is always on in `new-repository` and `new-project`; `--target-scoped` stays accepted and does nothing, and `--force` only overwrites a definition. The prepare-time check that a canary returns 404 under the other owner is `tests/canary.test.ts`, which CI runs with the workflow token to lift the rate limit.
Delivers: I can define and adopt repositories that belong to the AbsoluteZeroDev
organization from the same configuration and state as my own, without disturbing the
repositories already managed or the scripts that create new ones.

Touches:
- the root config:
  - `providers.tf`;
  - `variables.tf`;
  - `main.tf`, with the canary data sources;
  - `outputs.tf`, which adds `owner`;
- `modules/repository` (`release_reviewer` required);
- the repository files:
  - `repositories/The-Running-Dev/`, which receives the existing files;
  - `repositories/AbsoluteZeroDev/SubZeroDev.Infra.yaml`;
- the scripts:
  - `scripts/lib/owners.ts`;
  - `scripts/new-repository.ts` and `scripts/new-project.ts`: YAML path, run lock, state
    host, `AdoptionPending`, guard always on;
  - `scripts/lib/plan-guard.ts`: addresses per owner;
- `tests/*.tftest.hcl`;
- tests.

Depends on: S1

Acceptance:
  - S2.3 `adopt:prepare -- --owner AbsoluteZeroDev --name SubZeroDev.Infra`, its pull
    request and `adopt:apply` import the repository and its `Main` ruleset, then apply and
    verify. Its YAML has no `required_checks` key, and `tofu plan` afterwards reports no
    changes.
  - S2.5 `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:tofu` pass.
  - S2.6 The `repositories` output is still keyed by name, and each value has `owner`.
    A unit test runs `new-repository` with a fake runner whose `tofu output` returns that
    shape, and it pushes to the `http_clone_url` for the new name.
  - S2.7 `new-repository --plan-only` for a new name writes
    `repositories/The-Running-Dev/<name>.yaml`, and its target-scoped guard still passes.
    It exits `RunLocked` while another run holds the lock.
  - S2.8 *(pass-2 F13, replaces S2.1)* After the existing YAML files move and `owner` is
    added to the output, with no AbsoluteZeroDev file yet:
    - `tofu plan -detailed-exitcode` exits 2;
    - `tofu show -json` of that plan has no `resource_changes` entry other than no-op or
      read;
    - its only output change is `repositories`, as an update, which adds `owner`;
    - `tofu state list` is identical before and after (I8);
    - after the apply, `tofu plan -detailed-exitcode` exits 0.

    Observed 2026-12-12 in a disposable configuration:
    - the plan with only the added output exits 2 and reports "Changes to Outputs";
    - it has 0 non-no-op resource changes;
    - its output change is `update`;
    - after the apply, the plan exits 0.
  - S2.9 *(replaces S2.2)* A `tofu test` run with mocked providers shows the following:
    - a file in `repositories/AbsoluteZeroDev/` is planned at
      `module.organization_repository["<name>"]` with the AbsoluteZeroDev provider;
    - its adoption record is planned as imports at that address only when `var.adopt` names
      it;
    - the same name in both owner folders fails validation;
    - a name in both `preexisting` and `adoptions` fails validation.
  - S2.10 *(pass-2 F7, creation commands)* With a pending record, `new-repository` and
    `new-project` exit `AdoptionPending` before any plan. With only completed records, they
    plan their one repository through the target-scoped guard.
  - S2.11 *(pass-2 F1, provider level, read-only against GitHub)* With provider 6.13.0, the
    canary postcondition and a plan of the real root configuration:
    - the plan fails before apply when the canary is wrong;
    - the canaries in `main.tf` are repositories whose name returns 404 under the other
      owner, and a test checks this.

    Observed 2026-12-12 in a disposable configuration with an AbsoluteZeroDev canary,
    SubZeroDev.PluginKit (id 1491387760, no redirect):

    | Environment | Plan |
    |---|---|
    | clean | passes |
    | `GITHUB_OWNER=The-Running-Dev` | fails: "got '<none>'" |
    | `GITHUB_ORGANIZATION=The-Running-Dev` | fails: "got '<none>'" |

    Observed with SubZeroDev.Infra as the canary instead: it passed even with
    `GITHUB_OWNER` or `GITHUB_ORGANIZATION` set to The-Running-Dev. The name redirects
    from The-Running-Dev to AbsoluteZeroDev, so it is unfit as a canary.

    With The-Running-Dev's canary SubZeroDev.GitHub:
    - `GITHUB_ORGANIZATION=AbsoluteZeroDev` → fails: "got '<none>'";
    - SubZeroDev.Infra under owner The-Running-Dev → fails: got
      'AbsoluteZeroDev/SubZeroDev.Infra'.
  - S2.12 *(pass-2 F1, import identity)* Fixture: an AbsoluteZeroDev import whose plan's
    imported `repo_id` differs from the record (the name resolved under another owner, or
    through a redirect) → `PlanRefused` naming both ids. No apply runs.
Out of scope: transfers, adopting other AbsoluteZeroDev repositories, an owner option for
`new-repository` / `new-project`.

## S3 — Move the private repositories to AbsoluteZeroDev and adopt them
Status: done
Transferred 2026-12-13 under the execution assignment S3.18 asks for, the operator typing each source id at a terminal (D9). S3.14 holds:
- Presentation, Notes, Settings and FileManager are each readable under AbsoluteZeroDev with its `source_id` and `visibility: private`.
- Each phase file is `verified`, and the compare reported no differences.
S3.4 holds: FileManager still has its `release` environment with the same secret names (RELEASE_APP_PRIVATE_KEY, UPDATER_PACKAGE_SIGNING_KEY) and the same variable name (RELEASE_APP_CLIENT_ID).
Adoption prepared 2026-12-13 under AbsoluteZeroDev: the 4 YAML files and records.
- None has a ruleset or classic protection.
- The plan imports 4, adds 4 `Main` rulesets and changes 4 repositories to the standard settings.
- Presentation is branchless, so its apply first creates `README.md` (`initialiseMain`).
Done 2026-12-14: the adoption is applied, and all four are `Adopted` with `Main` verified and progress `complete`. None had classic protection.
- S3.5 holds. FileManager (29476793), Notes (29476851) and Settings (29476954) each have one `active` `Main` ruleset.
- Presentation (29476903) has one too, on the `main` its apply created.
- `tofu plan` then reported no changes.
Built 2026-12-12: S3.2, S3.12, S3.13, S3.15, S3.16 and S3.17 pass in fixtures (`tests/transfer-repository.test.ts`, and the branchless cases in `tests/adopt-repository.test.ts`). S3.11 ran live and read-only: `config/transfers.json` lists FileManager (1437093359), Settings (1489937543), Notes (1433633979) and Presentation (1482139086), from The-Running-Dev to AbsoluteZeroDev, each with an empty `accept`. The S3.15 fixture found that a `main` another writer pushed after prepare passed as the run's own first commit; `adopt:apply` now writes `applying` before that commit and treats a new `main` as its own only from then on.
Delivers: My four private repositories end up in the organization, where rulesets work on
private repositories. A durable record shows where each move stands and anything it
changed, and they are managed with the same standard as the rest.

Touches:
- `scripts/transfer-repository.ts`;
- `scripts/lib/github.ts`:
  - `requestTransfer`;
  - `awaitArrival`;
  - `proveVacant`;
  - `readBranchFacts`;
  - `initialiseMain`;
  - the transfer reads;
- `config/transfers.json`;
- `repositories/AbsoluteZeroDev/` (4 files);
- `config/adoptions.json`;
- `package.json` (`transfer:prepare`, `transfer`);
- tests.

Depends on: S2

Acceptance:
  - S3.2 `npm run transfer -- --name SubZeroDev.Workspace` exits `NotListed`.
    `--name SubZeroDev.GameEngine`, added to the list in a test fixture only, exits
    `Managed`.
  - S3.4 SubZeroDev.FileManager still has its 1 environment under AbsoluteZeroDev, with the
    same secret and variable names.
  - S3.5 Adoption under AbsoluteZeroDev imports, applies and verifies FileManager, Settings
    and Notes. Each had no ruleset and no classic protection, and each now has an `active`
    `Main` ruleset that `verifyMainRules` reports `Verified`.
  - S3.11 *(pass-2 F6, replaces S3.1)* `transfer:prepare` writes `config/transfers.json`
    with exactly SubZeroDev.FileManager, SubZeroDev.Settings, SubZeroDev.Notes and
    SubZeroDev.Presentation. Each entry has:
    - its `source_id` read from GitHub;
    - The-Running-Dev as source and AbsoluteZeroDev as destination;
    - its `accept` list.

    The file is merged to `main` before any transfer runs.
  - S3.12 *(pass-2 F6, F12, replaces S3.7)* Fixture cases:

    | Case | Result |
    |---|---|
    | entry in the working copy only | `NotApproved` |
    | a same-name repository with another id at the source (replacement) | `IdentityMismatch` |
    | a repository of that name, with another id, under the destination | `TargetNameTaken` |
    | 404 at the destination, but the listing is incomplete, the token is not an admin, or the count cross-check fails (hidden) | `VacancyUnproven` |
    | 404, full listing without the name, counts equal (legitimately vacant) | proceeds to the snapshot |

    No transfer request in any refused case.

    Observed 2026-12-12: `repos/AbsoluteZeroDev/SubZeroDev.FileManager` returns 404; the
    listing has 11 repositories, none of that name; `owned_private_repos` 9 +
    `public_repos` 2 = 11.
  - S3.13 *(pass-2 F5, replaces S3.8)* Two cases:
    - Before each transfer request, `.adoption/transfers/<name>.json` holds `source_id`,
      every category the design lists, and phase `snapshot`.
    - A fixture with an outside collaborator and an empty `accept` exits `TransferRisk`
      with no request and leaves phase `snapshot`. After the collaborator is removed, the
      next run takes a fresh snapshot without that collaborator and proceeds.
  - S3.14 *(replaces S3.9)* After the four transfers:
    - each is readable under AbsoluteZeroDev with its `source_id` and
      `visibility: private`;
    - each phase file is `verified`;
    - any difference the compare reported was restored, or added to the entry's
      `accepted_losses` through a merged pull request, before the phase became `verified`.
  - S3.15 *(pass-2 F4, replaces S3.10)* Fixture cases for the branchless path:
    - **Classification:** metadata `default_branch: main`, branches `[]`, and ref 409 "Git
      Repository is empty" → `Branchless`.
    - **First apply:** it creates `README.md` with a create-only request before any plan,
      and no ruleset exists before that commit.
    - **Second apply:** it reads `HasMain` and makes no contents write.
    - **Another writer first:** a `main` created by someone else between prepare and apply
      → `BaselineChanged`, no write, no plan.
    - **Plain plan:** it never touches the pending record (S1.23).

    Observed 2026-12-12 for SubZeroDev.Presentation:
    - id 1482139086;
    - `default_branch` "main";
    - `branches` `[]`;
    - `git/ref/heads/main` returns 409 "Git Repository is empty.";
    - `rules/branches/main` returns 403.
  - S3.16 *(pass-2 F5, resume and loss)* Fixtures stop the transfer at three points and run
    it again:
    - after phase `requested`, before arrival → the re-run polls by id, does not send a
      second request while GitHub shows one pending, then compares;
    - after `arrived`, before the compare → the re-run compares;
    - after `TransferLoss` (phase `loss`) → every re-run compares again and exits
      `TransferLoss` until the entry's `accepted_losses` covers the differences or they are
      restored.

    No resume reports `AlreadyAtTarget` before phase `verified`.
  - S3.17 *(pass-2 F17, D9)* Fixture cases:

    | Case | Result |
    |---|---|
    | entry only edited locally | `NotApproved` |
    | entry merged through a pull request with 0 approvals, run without a terminal (an agent) | `ConfirmationRequired` |
    | entry merged through an explicitly approved pull request, run without a terminal | `ConfirmationRequired` |
    | either merged case at a terminal where the operator types the source id | proceeds |
    | a wrong id typed | `ConfirmationRequired` |
  - S3.18 *(rollout gate)* No live transfer request is sent until two things are true:
    - S3.2 and S3.11–S3.17 pass in fixtures;
    - a separate execution assignment covers the transfers.
Out of scope: renaming, changing visibility, transferring public repositories, updating
local clones' remotes.

## S4 — Adopt the remaining The-Running-Dev repositories
Status: done
Batch 1 of 4 prepared 2026-12-13: AgentKit, Journal, Platform, ServiceContract, PluginContract, Plugins.GitHub, PSGenerator, WinGet, Workspace and Adventures. The plan imports 10 repositories and 6 `Main` rulesets and creates 4. Every required check was `Observed` from app 15368, and no record lists a reduction. S4.2 holds in the prepared YAML. S4.8 also needs the four private repositories moved out by S3.
Batch 1 applied 2026-12-13. All 10 are `Adopted` with `Main` verified. The new rulesets are 29406692 (Adventures), 29406710 (AgentKit), 29406753 (PluginContract) and 29406776 (ServiceContract). Classic protection was removed on AgentKit, Journal, Platform, PluginContract, Plugins.GitHub, PSGenerator and ServiceContract. S4.3 holds: all eight return 404 "Branch not protected". `tofu plan` then reported no changes.
Batch 2 of 4 prepared 2026-12-13: Adventures.Content, Automation, Automation.Acceptance, com, Data.Json, DockerWatchDog, Edge, GameOfLife, Gitea and GitService. None requires a check, and no record lists a reduction. Automation.Acceptance keeps its own `Protect main` ruleset (29369615), which is reported as retained.
Batch 2 applied 2026-12-13. All 10 are `Adopted` with `Main` verified, and none had classic protection. The new rulesets are 29407407 (Automation.Acceptance), 29407487 (DockerWatchDog), 29407518 (Edge) and 29407656 (Gitea). Automation.Acceptance's `Protect main` (29369615) is retained. `tofu plan` then reported no changes.
Batch 3 of 4 prepared 2026-12-13: HollowMoon.Releases, HotCorners.Releases, Media.Releases, Platform.UI.LandingPage, Platform.UI.Portfolio, Runners, Skills, SkyNetHR, SunTrap and UpdaterProbe.Releases. None requires a check, and no record lists a reduction. SkyNetHR's ruleset loses its always-bypass for the admin role, so the standard applies to admins too. Batch 4 is Uptime.
Batch 3 applied 2026-12-13. All 10 are `Adopted` with `Main` verified, and none had classic protection. The new rulesets are 29408006, 29408019, 29408040, 29408070, 29408102 and 29408155. `tofu plan` then reported no changes.
Batch 4 of 4 prepared 2026-12-13: Uptime. It requires no check, lists no reduction and gets a new `Main` ruleset.
S4.9 count corrected 2026-12-13: the 2026-12-12 survey output lists 10 `Main` rulesets that allow only squash and rebase, not 11. They are on Adventures.Content, com, Data.Json, GameEngine, Journal, Platform, Platform.UI.LandingPage, Plugins.GitHub, PSGenerator and Workspace. Each one's pre-adoption snapshot shows the narrower set, and all 10 are live as `squash+rebase`. The strict-check six are GameEngine, Journal, Platform, PluginContract, Plugins.GitHub and PSGenerator.
Batch 4 applied 2026-12-13. Uptime is `Adopted` with `Main` verified (new ruleset 29410219) and had no classic protection. `tofu plan` then reported no changes, so S4.6 holds and no record is pending.
Criteria checked 2026-12-13, after batch 4:
- S4.2: holds in the YAML.
- S4.3: holds since batch 1.
- S4.4: no batch left more than 10 records pending, and no verify failed.
- S4.6: holds.
- S4.7: every check in all four batches was `Observed` from the app its YAML pins, so none goes to `design/90-decisions.md`.
- S4.9: holds. The 6 strict-check repositories and the 10 `squash+rebase` `Main` rulesets are kept, and no record lists a reduction.
- S4.8: fails only on 4 repositories. The live read of the 42 unarchived `SubZeroDev.*` repositories under The-Running-Dev finds:
  - 4 `preexisting`;
  - 33 adopted, each with YAML, a record and progress `complete`;
  - the excluded ExecutionProof-20261109;
  - FileManager, Notes, Presentation and Settings, which S3 moves to AbsoluteZeroDev.
Done 2026-12-13, after S3 moved the four private repositories to AbsoluteZeroDev. S4.8 holds: a live read finds 38 unarchived `SubZeroDev.*` repositories under The-Running-Dev:
- 4 `preexisting`;
- 33 adopted with progress `complete`;
- the excluded ExecutionProof-20261109.
Delivers: Every public SubZeroDev repository I own is managed and carries the checks and the
stricter settings it had before, with no classic protection left on any of them, and I know
which of those checks may no longer be produced.

Touches:
- `repositories/The-Running-Dev/` (one file per adopted repository);
- `config/adoptions.json`;
- `design/90-decisions.md` (any `--pin` resolution or reduction).

Depends on: S1, S2

Acceptance:
  - S4.2 SubZeroDev.AgentKit's YAML has `videos`, `checks` and `node / Result`.
    SubZeroDev.Plugins.GitHub's has both `Application quality` checks and `docs / Build`.
    SubZeroDev.WinGet's has `machine-state` without `integration_id`, and `build / Result`
    with 15368.
  - S4.3 `GET .../branches/main/protection` returns 404 "Branch not protected" for
    GameEngine, AgentKit, Journal, Platform, ServiceContract, PluginContract, Plugins.GitHub
    and PSGenerator.
  - S4.4 Each adoption pull request leaves at most 10 records pending. A failure stops the
    apply for that repository, and no classic protection is removed for a repository whose
    verify did not pass.
  - S4.6 `tofu plan` reports no changes.
  - S4.7 Each adoption pull request's description carries the prepare report's
    `observeChecks` results. Every check reported `NotObserved` or `ObservedOtherApp` is
    named in `design/90-decisions.md`, as kept or as a follow-up.
  - S4.8 *(pass-2 F8, replaces S4.1)* Every unarchived `SubZeroDev.*` repository under
    The-Running-Dev is in exactly one of three sets:
    - `preexisting`: BibleStudy, GitHub, MemoryKit and WindowManager, each with its YAML
      and state and no adoption record;
    - adopted: YAML, record and progress `complete`;
    - excluded: SubZeroDev.AgentKit.ExecutionProof-20261109.
  - S4.9 *(pass-2 F2, D8)* Each repository whose protection before adoption had either of
    these keeps it in its YAML `protection` and in its live `Main` ruleset:
    - strict checks: 6 repositories observed;
    - fewer merge methods than the standard: 10 `Main` rulesets observed.

    No record lists a reduction unless the owner approved it in its pull request.
Out of scope: fixing CI in any adopted repository, changing repository contents,
non-SubZeroDev repositories, archived repositories.

## S5 — Adopt the remaining AbsoluteZeroDev repositories
Status: done
Batch 1 of 2 prepared 2026-12-13:
- The 10 repositories are Architecture, Cleaner, Dashboard, FileManager.Releases, HollowMoon, HotCorners, Licensing, Licensing.Distribution, Media and Platform.Updater.
- None requires a check, and no record lists a reduction or retained ruleset.
- The plan imports 5 existing `Main` rulesets: Cleaner, Dashboard, HollowMoon, HotCorners and Media.
- Dashboard's ruleset gains dismiss-stale.
- It creates 5 rulesets.
- Batch 2 is PluginKit.

The organization now has 12 unarchived `SubZeroDev.*` repositories, not the 11 in the brief. FileManager.Releases moved there from The-Running-Dev around 2026-12-12, outside this repository; its old name redirects. S5.2 now counts six repositories without a ruleset.
Batch 1 applied 2026-12-13. All 10 are `Adopted` with `Main` verified, and none had classic protection. Cleaner, Dashboard, HollowMoon, HotCorners and Media keep their ruleset ids. The new rulesets are 29419757 (Architecture), 29419952 (FileManager.Releases), 29420155 (Licensing), 29420163 (Licensing.Distribution) and 29420208 (Platform.Updater). `tofu plan` then reported no changes.
Batch 2 of 2 prepared 2026-12-13: PluginKit. It requires no check, lists no reduction and gets a new `Main` ruleset.
Batch 2 applied 2026-12-13. PluginKit is `Adopted` with `Main` verified (new ruleset 29420686) and had no classic protection.
Done 2026-12-13, checked live against the 12 unarchived `SubZeroDev.*` repositories under AbsoluteZeroDev:
- S5.1: each has its YAML, an adoption record and progress `complete`.
- S5.2: each has one `active` `Main` ruleset that verified. Infra (28406752), Dashboard, Media, HollowMoon, Cleaner and HotCorners keep their ruleset ids. Architecture, FileManager.Releases, Licensing, Licensing.Distribution, Platform.Updater and PluginKit got new ones.
- S5.3: `tofu plan` reports no changes.
Delivers: Every SubZeroDev repository in the organization is managed with the same standard
as my own.

Touches:
- `repositories/AbsoluteZeroDev/` (one file per adopted repository);
- `config/adoptions.json`.

Depends on: S2

Acceptance:
  - S5.1 Every unarchived `SubZeroDev.*` repository under AbsoluteZeroDev has a YAML file
    and an adoption record.
  - S5.2 Each has an `active` `Main` ruleset that verifies. The six that had one keep their
    ruleset id: Infra, Dashboard, Media, HollowMoon, Cleaner and HotCorners. The six that
    had none got one through the missing-ruleset path.
  - S5.3 `tofu plan` reports no changes.
Out of scope: organization-level settings, members, teams, organization rulesets.

## S6 — Prove the definition of done and document it
Status: done
Built 2026-12-14: S6.2, S6.5, S6.6 and S6.8 pass in fixtures (`tests/check-adoption.test.ts`); so do the `BindingLost` cases of S6.9 for a deleted, replaced or unrecorded `Main` ruleset. S6.7: the adoption page (`docs/docs/14-adoption-and-transfer.md`), the operations page and the recovery page (`docs/docs/15-recovery.md`) pass the documentation gate; the site build runs in CI. S6.1 passed live 2026-12-14: the first run exited `AdoptionDrift` with the single finding `Undefined AbsoluteZeroDev/SubZeroDev.Licensing.Server` (id 1496345546, public, empty, created that day); the owner chose to adopt it, `adopt:apply` imported it, created `Main` (29484451) and gave `main` its first commit (1 imported, 1 added, 1 changed, 0 destroyed), and `npm run check:adoption` then exited 0 with no findings. A repository created by `new-repository` / `new-project` would be reported the same way (contract U7).
S6.9 passed live 2026-12-14 on the disposable `The-Running-Dev/SubZeroDev.RecoveryProbe` (id 1496497925, adopted in #98 with `Main` 29488248):
- Deleted `Main`: `check:adoption` reported `BindingLost`, but `adopt:apply` alone reported `AlreadyAdopted`, because a plan refreshes only in memory and the deleted ruleset stayed in the state. D20 (#99, #100) makes `adopt:rebind` remove a ruleset that GitHub no longer has from the state, taking the old id from the state when the record has none. After the rebind, `adopt:apply` was refused (`PlanRefused`) over a `subzerodev-releases` bypass actor added by hand to Licensing.Server's `Main` (29484451). At the owner's direction the bypass was removed, and `adopt:apply` then created `Main` 29493783; `check:adoption` exited 0.
- Recreated `Main`: 29493783 was deleted and recreated by hand from its own body as 29494501. `check:adoption` reported `PlanNotEmpty` and `BindingLost` (recorded 29493783, live 29494501). `adopt:rebind` (#101) removed 29493783 from the state and recorded 29493783 → 29494501 in `previous_ruleset_ids`, with `checks` unchanged. After merge, `adopt:apply` imported 29494501 (1 imported, 0 added, 0 changed) and verified it; `check:adoption` exited 0 and a plain plan showed no changes.
- A plain `tofu plan` never imported: after the deletion and after the recreation it planned only a creation, and while the adoption was `applying` the `AdoptionPending` precondition refused it.
- The probe was then archived through #102: the plan destroyed only its repository and ruleset, `archive_on_destroy` archived it, and `check:adoption` exited 0 with a plain plan showing no changes.
Delivers: Anyone running the repository on the state host can check in one command that
adoption is complete and stays complete, and the docs explain both owners, adoption,
transfer and recovery.

Touches:
- `scripts/check-adoption.ts`;
- `package.json` (`check:adoption`);
- `docs/docs/`:
  - the adoption page;
  - owner changes;
  - the operations page;
  - recovery;
- `README.md`;
- tests.

Depends on: S3, S4, S5

Acceptance:
  - S6.1 `npm run check:adoption` exits 0 and prints no findings on the live accounts.
  - S6.2 Unit tests:
    - each `Finding` kind is produced from a fake-runner fixture that contains exactly that
      problem, and none from a clean fixture;
    - `ChecksDropped` is produced when a YAML check is removed even though the live
      ruleset matches the YAML.
  - S6.5 `check:adoption` exits `RunLocked` while another run holds the lock.
  - S6.6 *(pass-2 F9, replaces S6.3)* `check:adoption` compares ExecutionProof with the
    S1.28 baseline field by field. Fixtures, each giving `ExcludedChanged` with the field
    path and both values:
    - a ruleset's enforcement changed;
    - a required check added inside a ruleset;
    - one classic setting changed;
    - a part that was `unavailable` becoming readable.
  - S6.7 *(replaces S6.4)* The docs site builds, and three pages cover the new commands:
    - **The adoption page** names:
      - the commands `adopt:prepare`, `adopt:apply`, `adopt:rebind`, `transfer:prepare`,
        `transfer` and `check:adoption`;
      - the adoption records;
      - `preexisting`;
      - the exclusion and transfer lists.
    - **The operations page** says three things:
      - an adoption pull request is followed by `adopt:apply` on the state host;
      - transfers need the operator at a terminal;
      - plain `tofu apply` never adopts.
    - **The recovery page** describes `adopt:takeover`.
  - S6.8 *(pass-2 F8)* Fixtures:
    - 4 pre-existing repositories, 1 adopted with one record, and 1 excluded → no
      findings;
    - a pre-existing repository missing its YAML, or missing its state →
      `PreexistingIncomplete` naming it;
    - a new YAML with no record → `RecordMissing`;
    - a name in both `preexisting` and `adoptions` → `Uncategorised`.
  - S6.9 *(was S1.32, pass-2 F10, D19; disposable repository)* In a disposable
    repository under The-Running-Dev, three cases:
    - deleting the managed `Main` ruleset leads `check:adoption` to report
      `BindingLost`, and `adopt:rebind` then `adopt:apply` (D20) creates a new one;
    - recreating a `Main` ruleset with a new id, then `adopt:rebind`, records old → new in
      `previous_ruleset_ids` and leaves `checks` unchanged; after merge, `adopt:apply`
      imports the new id and verifies;
    - a plain `tofu plan` never imports in any of these states.
Out of scope: scheduling the check in CI (the state is local), an owner option for
`new-repository` / `new-project`.

## S7 — Record the repositories the scripts create
Status: done
Delivers: The owner can create a repository with `new-repository` or `new-project` and
have the adoption check accept it straight away, and recover its `Main` ruleset the same
way as an adopted repository.

Touches:
- `scripts/new-repository.ts`;
- `scripts/adopt-repository.ts` (`writeProgress` exported; `rebindAdoption` snapshot);
- tests: `tests/new-repository.test.ts`, `tests/new-project.test.ts`,
  `tests/check-adoption.test.ts`, `tests/adopt-repository.test.ts`.

Depends on: none

Acceptance:
  - S7.1 Fixture, without `--path` and with `--required-check build`: after the creation
    apply,
    - `.adoption/progress/The-Running-Dev/<name>.json` holds phase `complete` and the
      state serial after the apply;
    - `config/adoptions.json` gains one record with:
      - the id GitHub returns;
      - `main_ruleset_id` from the `repositories` output;
      - `checks` holding `build`;
      - `previous_ruleset_ids: []`, `pins: {}`, `reductions: []`, `initialise_main: false`;
    - the progress file is written before the record;
    - `preexisting` is byte-identical.
  - S7.2 Fixture with `--path`: the progress file and the record exist before
    `git push` runs. When the push fails, both stay, and the error still says "Creation
    apply completed; main push did not complete."
  - S7.3 Plan-only writes no progress file and no record; `config/adoptions.json` is
    byte-identical.
  - S7.4 When the creation apply exits non-zero, no progress file and no record are
    written.
  - S7.5 When GitHub returns a `full_name` other than `The-Running-Dev/<name>`, or the
    output's `owner` differs, the run fails `IdentityMismatch` and writes neither file.
  - S7.6 Each of these fails before any `tofu` call, even with `--force`, and writes
    nothing:
    - a name in `preexisting` → `Managed`;
    - a name with an adoption record → `Managed`;
    - an excluded name → `Excluded`.

    A YAML under the same owner with no record still needs `--force`, as today.
  - S7.7 `check:adoption` fixtures:
    - a repository with the record from S7.1, its state, its YAML and no snapshot → no
      findings;
    - the same repository without the record → `RecordMissing`, as before.
  - S7.8 Fixture: `adopt:rebind` on a created repository with no snapshot writes a
    snapshot before progress `applying`; the `adopt:apply` that follows reports
    `Adopted`, not `BaselineChanged`.
  - S7.9 Fixture: `new-project` without `--local-only` produces the same progress file
    and record as S7.1.

Out of scope:
- `--owner` (S8);
- AgentKit's `/setup-project`;
- a repair command for a creation stopped before its record (U8).

## S8 — Create repositories under either owner
Status: done
Delivers: The owner can create a repository, or scaffold and publish a project, directly
under AbsoluteZeroDev instead of creating it under The-Running-Dev and transferring it.

Touches:
- `scripts/new-repository.ts`;
- `scripts/new-project.ts`;
- `scripts/lib/plan-guard.ts` (`assertTargetScopedPlan` takes the owner);
- `README.md`;
- `docs/docs/14-adoption-and-transfer.md`, `docs/docs/15-recovery.md`;
- tests: `tests/new-repository.test.ts`, `tests/new-project.test.ts`,
  `tests/adoption-lib.test.ts`.

Depends on: S7

Acceptance:
  - S8.1 Fixture, `--owner AbsoluteZeroDev`:
    - the YAML is written to `repositories/AbsoluteZeroDev/<name>.yaml`;
    - the guard accepts a creation plan under `module.organization_repository["<name>"]`;
    - the guard refuses a plan with any address under `module.repository["<name>"]`;
    - the record's `owner` is `AbsoluteZeroDev`, and the progress file is under
      `.adoption/progress/AbsoluteZeroDev/`.
  - S8.2 Without `--owner`, every existing `new-repository` and `new-project` test passes
    unchanged, and the YAML is under `repositories/The-Running-Dev/`.
  - S8.3 `--visibility private` with no `--owner` or with `--owner The-Running-Dev` fails
    `PlanForbidden` before the run lock, writing no file. `new-project` fails the same way
    before it creates the project folder.
  - S8.4 `--owner` with any value other than the two owners exits non-zero, names both,
    and writes nothing.
  - S8.5 A YAML for the name under the other owner fails `Managed`, even with `--force`.
  - S8.6 `--capabilities` prints `targetScoped: true` and
    `owners: ["The-Running-Dev", "AbsoluteZeroDev"]`.
  - S8.7 Fixtures with `--owner AbsoluteZeroDev`:
    - with `--publish`, the release environment and deployment-policy addresses under
      `module.organization_repository["<name>"]` pass the guard, and the printed nuget
      policy names `AbsoluteZeroDev`;
    - with `--path`, `origin` is the output's `http_clone_url`, and Activate accepts only
      that module's ruleset enforcement change.
  - S8.8 Docs, all passing the documentation gate:
    - the README's *Create a repository* and *Create a project* tables list `--owner`;
    - the adoption page says created repositories get a record, with no U7 caveat;
    - the recovery page describes a creation stopped before its record (U8): YAML and
      state with `RecordMissing`, reconciled by hand.

Out of scope:
- AgentKit's `/setup-project`;
- `release_reviewer`;
- transfers.

## S9 — Prove a created repository live
Status: done
S9 passed live 2026-12-14 on the disposable `AbsoluteZeroDev/SubZeroDev.CreateProbe`:
- S9.1: `new-repository --owner AbsoluteZeroDev --name SubZeroDev.CreateProbe` on the state host created the public repository (id 1496903529) with `Main` 29520694 `active`, wrote progress `complete` (state serial 70) and the full record; #108 carried the YAML and `config/adoptions.json` together.
- S9.2: after #108 merged, `npm run check:adoption` exited 0 with no findings and a plain `tofu plan -detailed-exitcode` reported no changes, with no manual step.
- S9.3: #109 removed the YAML and record; the saved archive plan destroyed only the probe's repository and `Main` (0 added, 0 changed, 2 destroyed), `archive_on_destroy` archived the repository on GitHub, and `check:adoption` then exited 0 with no findings and a plain plan showed no changes.
Delivers: The owner sees a real repository created under AbsoluteZeroDev pass the
adoption check with no manual step, and then archived cleanly.

Touches: `repositories/AbsoluteZeroDev/`, `config/adoptions.json` (live; no code)

Depends on: S8

Acceptance:
  - S9.1 *(live, disposable)* `new-repository --owner AbsoluteZeroDev --name
    SubZeroDev.CreateProbe` on the state host creates a public repository with an active
    `Main`, and writes its YAML, progress `complete` and record. Its pull request carries
    the YAML and `config/adoptions.json` together.
  - S9.2 After that pull request merges, `npm run check:adoption` exits 0 with no
    findings, and a plain `tofu plan` reports no changes.
  - S9.3 The probe is archived through a pull request that removes its YAML and record.
    The plan destroys only its repository and `Main`, and afterwards `check:adoption`
    exits 0.

Out of scope: creating anything under The-Running-Dev live, and a private probe.

## S10 — Repair a creation stopped before its record
Status: done
Delivers: When creating a repository stops after GitHub has it but before its adoption
record is written, the owner can run one command that checks it really is that repository
and writes the record, instead of reconciling it by hand.

Touches:
- `scripts/record-repository.ts` (new: `recordRepository`, `writeCreatedRecord`, the
  `adopt:record` command);
- `scripts/new-repository.ts` (record write through `writeCreatedRecord`; stop message);
- `scripts/lib/errors.ts` (`NotCreated`);
- `package.json` (`adopt:record`);
- `README.md`, `docs/docs/index.md` (generated), `docs/docs/15-recovery.md`;
- tests: `tests/record-repository.test.ts` (new), `tests/new-repository.test.ts`.

Depends on: none

Acceptance:
  - S10.1 *(read-only, on the state host, first)* The state read `adopt:record` uses
    returns, for every repository in `config/adoptions.json`, the id its record holds.
    It reads `repo_id` from `tofu show -json` at `moduleAddress(owner, name)`'s
    `github_repository.this`, and runs no plan or apply. The pull request reports each
    owner/name and the two ids.
  - S10.2 Fixture, a stopped creation under `AbsoluteZeroDev`:
    - setup: YAML with required checks `build` and `test@15368`; the state holding
      `repo_id` 101 at `module.organization_repository["<name>"]`; the output naming
      `AbsoluteZeroDev` with `ruleset_id` 202; GitHub answering `AbsoluteZeroDev/<name>`
      with id 101; no record and no progress.
    - `adopt:record --owner AbsoluteZeroDev --name <name>` exits 0.
    - It writes `.adoption/progress/AbsoluteZeroDev/<name>.json` at `complete` with the
      state's serial, and then a record holding:
      - `id` 101 and `main_ruleset_id` 202;
      - `checks` for `build` and `test` with integration id 15368;
      - `previous_ruleset_ids: []`, `pins: {}`, `reductions: []`, `initialise_main:
        false`.
    - The record is in name order, and `preexisting` is byte-identical.
    - `checkAdoption` on the result reports neither `RecordMissing` nor `Undefined` for
      the repository.
  - S10.3 The same fixture with a progress file already at `complete` exits 0, rewrites
    the progress and appends the record.
  - S10.4 Refusals from the files, each leaving every file byte-identical, with no
    `tofu` and no `gh` call recorded:
    - a pre-existing name, in any letter case, fails `Managed`;
    - a name with a record under either owner fails `Managed`;
    - a YAML under the other owner fails `Managed`;
    - an excluded name fails `Excluded`;
    - no YAML under the owner fails `NotCreated`;
    - progress at `prepared`, `in_state` or `verified` fails `NotCreated`;
    - progress at `applying` fails `AdoptionPending`.
  - S10.5 No resource at the module address in the state fails `NotCreated`, with no
    GitHub call recorded and nothing written.
  - S10.6 Each case below fails `IdentityMismatch`, writes nothing, and names both
    values:
    - the output names the other owner, or has no entry;
    - GitHub's `full_name` differs;
    - GitHub's id differs from the state's `repo_id`.
  - S10.7 Options and guards, each writing nothing:
    - missing `--owner` or `--name`, or an owner other than the two, exits non-zero and
      names the options;
    - a live lock fails `RunLocked`;
    - an incomplete record fails `AdoptionPending`.
  - S10.8 Across S10.2–S10.7, the fake runner records no `tofu plan`, `tofu apply` or
    `git` call, and only `GET` calls to GitHub.
  - S10.9 `new-repository` writes its record through `writeCreatedRecord`, and every
    existing `new-repository` and `new-project` test passes unchanged. A run that fails
    after its apply and before its record prints `npm run adopt:record -- --owner <owner>
    --name <name>` with its values, next to "the adoption record was not written".
  - S10.10 Docs, passing the documentation gate:
    - the README lists `adopt:record`;
    - the recovery page's *A creation stopped before its record* section runs the
      command instead of its hand steps, and keeps the push and activation step for
      `--path`.
  - S10.11 `npm run test:coverage` holds the existing thresholds.

Out of scope:
- changing `check:adoption`, including a `--fix` option;
- finishing a stopped push or activation;
- AgentKit's `/setup-project`;
- any live write.

## S11 — Prove the repair live
Status: done
S11 passed live 2026-12-15 on the disposable `AbsoluteZeroDev/SubZeroDev.RecordProbe`:
- S11.1: `new-repository` created the public repository (id 1496997054) with `Main` 29528703 `active`; after its record and progress file were removed, `check:adoption` reported `RecordMissing`.
- S11.2: `adopt:record` exited 0 and wrote a record equal in all 9 fields to the one copied aside; #115 carried the YAML and `config/adoptions.json` together.
- S11.3: after #115, a plain `tofu plan -detailed-exitcode` reported no changes and `check:adoption` had no finding for the probe. It exited 1 on one unrelated finding, `AbsoluteZeroDev/SubZeroDev.Cleaner.Releases` with no definition.
- S11.4: #116 removed the YAML and record; the saved archive plan destroyed only the probe's repository and `Main` (0 added, 0 changed, 2 destroyed), and the repository is archived.
- After #118 adopted `SubZeroDev.Cleaner.Releases` (`Main` 29530513), `check:adoption` exited 0 with no findings and a plain plan showed no changes. That is the exit 0 S11.3 and S11.4 ask for, read after the probe was archived.
Delivers: The owner sees `adopt:record` rebuild, on a real repository, exactly the record
that creating it wrote, and the repository then pass the adoption check and be archived
cleanly.

Touches: `repositories/AbsoluteZeroDev/`, `config/adoptions.json` (live; no code)

Depends on: S10

Acceptance:
  - S11.1 *(live, disposable)* On the state host and on a branch,
    `new-repository --owner AbsoluteZeroDev --name SubZeroDev.RecordProbe` creates a
    public repository with an active `Main`. The run's record is copied aside; then the
    record and the progress file are removed, simulating a stop. `check:adoption` reports
    `RecordMissing` for it.
  - S11.2 `npm run adopt:record -- --owner AbsoluteZeroDev --name
    SubZeroDev.RecordProbe` exits 0 and writes a record equal, field for field, to the
    one copied aside. Its pull request carries the YAML and `config/adoptions.json`
    together.
  - S11.3 After that pull request merges, `npm run check:adoption` exits 0 with no
    findings, and a plain `tofu plan` reports no changes.
  - S11.4 The probe is archived through a pull request that removes its YAML and record.
    The saved plan destroys only its repository and `Main`. Afterwards `check:adoption`
    exits 0 and a plain plan reports no changes.

Out of scope: a real interrupted run, anything under The-Running-Dev, and a private probe.

## S12 - Define and distribute the Actions artifact policy

Status: done

Depends on: S11

Acceptance:
- Schema 1 defines every class and rejects malformed defaults, bindings and
  local overrides. Sparse overrides only change retention within approved
  limits.
- Mock plans bind the reserved variable to the repository identity under
  both providers. Pending adoptions and unrelated resource changes are
  refused.
- The policy command plans exact changes, refuses collisions and drift, and
  verifies writes in fake API tests. Legacy templates are included in the
  designated adoption inventory.
- Existing guarded creation, adoption and transfer remain in effect. Live
  apply, the template implementation and mandatory check activation follow
  under their respective prerequisites.

## S13 - Retain reviewed repository bootstrap plans

Status: done

Depends on: S12

Acceptance:
- A creation preview retains an encrypted plan and an approval digest bound
  to the existing state, exact repository, proposed definition and seed SHA.
- Apply rechecks the approved state, GitHub facts and target-scoped plan,
  applies the retained plan, and pushes only the approved commit to the new
  repository's empty `main` ref.
- Main ruleset activation requires its own reviewed plan and live read-back.
  Canonical deployment also requires the trusted artifact-policy check and
  live policy binding. Fixtures exercise both phases without GitHub writes.
