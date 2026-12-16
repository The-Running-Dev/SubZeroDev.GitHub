# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

## 2026-12-16 - D27 Stage distribution through reviewed repository bindings

Context: Distributing variables for every definition immediately would put
unreviewed drift into the creation and adoption plans and could take over a
pre-existing variable.

Chosen: bind the full repository name and numeric ID after adoption is
complete. Use a separately reviewed, single-variable plan under the existing
owner aliases and state host. Accept an import only when its existing value
is identical. The binding is distribution only, with mandatory enforcement
required at workflow cutover.

Rejected: automatically adding the variable on initial repository import or
accepting arbitrary variable changes in an adoption plan.

## 2026-12-15 - D26 adopt:record refuses a creation with no Main ruleset in the state

Status: made while fixing issue #114, which the owner asked to have fixed. Changes D25's
record of a null ruleset id.

Context: an apply that creates the repository and fails on its `Main` ruleset leaves the
repository in the state. `adopt:record` then refused only if the `repositories` output
lacked the name, with a message that did not say why; with the name in the output and no
ruleset id, it would have recorded a repository with no `Main`.

Chosen: the state must hold `github_repository_ruleset.main` too, or the command refuses
`NotCreated` and says the apply did not finish. `main_ruleset_id` comes from that resource.
The repository module always creates the ruleset, so every finished creation has one.

Rejected:
- **Keeping `null` and letting `adopt:apply` create the ruleset:** the record would call an
  unfinished creation adopted.

## 2026-12-15 — D25 A separate adopt:record command repairs a stopped creation

Status: chosen by the owner when contract U8 was designed.

Context: a creation that stops after its apply but before its record leaves YAML and
state without a record. `check:adoption` reports `RecordMissing`, `new-repository`
refuses to run again because the YAML exists, and the recovery page's hand steps are the
only fix.

Chosen: `npm run adopt:record -- --owner <owner> --name <name>`, both required.
- It runs under the run lock and refuses while an adoption is pending.
- It refuses `Managed`, `Excluded` and `NotCreated` from the files alone.
- It proves identity: GitHub's id must equal the state's `repo_id`, `full_name` must be
  `<owner>/<name>`, and the `repositories` output must name the same owner.
- It writes progress `complete`, then the record, through one `writeCreatedRecord` shared
  with `new-repository`. `checks` come from the YAML.
- It never plans, applies, pushes or writes to GitHub. `new-repository`'s stop message
  names the command.

Rejected:
- **`new-repository --resume`:** resuming naturally continues to the push and activation,
  and adds a third mode to `new-repository` and `new-project`.
- **`check:adoption --fix`:** a read-only check that runs in CI would write files, and it
  would repair every `RecordMissing` at once.
- **GitHub's read alone as identity:** a repair runs later than the creation's apply, when
  a renamed or recreated repository could answer under the name.
- **A default owner:** a repair could reconcile the wrong owner's name.
- **A copy of the record write in each command:** two copies could drift into two record
  shapes.

## 2026-12-15 — D24 Premises for repairing a stopped creation

Status: premises confirmed by the owner ("Agree with all") when contract U8 was designed.

Context: U8, a creation stopped between its apply and its record. It has never happened.

Chosen:
- The repair covers only a YAML whose repository the state holds, with no record. A
  repository missing from the state stays `Undefined` / `RecordMissing` (D21 premise 3).
- Identity is proved from GitHub, the state's `repo_id` and the `repositories` output;
  anything else is `IdentityMismatch` and writes nothing.
- It writes local files only. A stopped push or activation is finished separately, and
  `checkAdoption` reports it once the record exists.
- `checks` come from the YAML; the rest of the record is as D22.
- Run lock, state host, no pending adoption, and a pull request with the YAML.
- Strict: one named repository per run; a pre-existing, excluded or recorded name is
  refused, and so is a progress file in any phase but `complete`.

Refinement, recorded with the design: premise 6 as put to the owner refused any existing
progress file. The design accepts one already at `complete`, because `new-repository`
writes progress before the record, and a stop between the two leaves exactly that.

Rejected: a broader repair that also adopts hand-made repositories, which would undo D21's
premise 3; and a repair that finishes the push and activation, which would make a record
repair a creation step.

## 2026-12-14 — D23 S8: new-project --local-only does not check visibility against the owner

Status: chosen in the S8 build.

Context: S8.3 says `new-project` fails `PlanForbidden` for a private repository under
The-Running-Dev before it creates the project folder. With `--local-only` nothing is created
on GitHub, so there is no `Main` ruleset for the Free plan to refuse.

Chosen: the check runs only when the project will be published; `--local-only` scaffolds and
commits, and `new-repository.ts` makes the same check when the project is published later.

Rejected: refusing `--local-only --visibility private` under The-Running-Dev, which would block
a scaffold that never reaches GitHub; and ignoring the owner in the publish hint, which would
send a later publish to the wrong owner.

## 2026-12-14 — D22 A created repository gets a full adoption record

Status: chosen by the owner when contract U7 was designed.

Context: after adoption began, a repository created by `new-repository` or `new-project`
has a YAML and state but is neither `preexisting`, which never grows, nor adopted.
`checkAdoption` reports it as `Undefined` and `RecordMissing`, and no recovery covers a
lost `Main`.

Chosen: `new-repository` writes, after its creation apply and in the same run, progress
`complete` and then a full adoption record:
- the GitHub id and the state's `Main` ruleset id;
- `checks` from `--required-check`;
- `previous_ruleset_ids: []`, `pins: {}`, `reductions: []`, `initialise_main: false`.

The record goes into the same pull request as the YAML. Every existing check covers the
repository as adopted, and `adopt:rebind` (D20) recovers its `Main`. Rebind takes a
snapshot when the repository has none. "Adopted" now also means "created after adoption
began", and a host without `.adoption/progress` drops such a repository from the plan,
as it does an adopted one.

Rejected:
- **A third `created` list of `{owner, name, id}`:** it keeps "adopted" meaning one thing,
  but adds a second identity path to `checkAdoption` and leaves no `adopt:rebind` for a
  lost `Main`.
- **Derive from state, so that a YAML in state and in no list counts as created:** no file
  changes, but a hand-written YAML plus an apply would also come out clean, and no id is
  recorded.
- **Let `preexisting` grow:** breaks "never grows" and I8's fixed set, and carries no id.
- **Write the record only at the end of the run:** a stopped push or activation would
  leave the repository unlisted instead of reported.

## 2026-12-14 — D21 Premises and owner option for created repositories

Status: premises confirmed by the owner ("Agree with all") when contract U2 and U7 were
designed.

Context: `new-repository` and `new-project` create only under The-Running-Dev, and U7
left created repositories unlisted.

Chosen:
- No data fix: no repository has been created that way since adoption began.
- `preexisting` stays frozen at the four.
- The check stays strict for anything the scripts did not create.
- `--owner`, default The-Running-Dev, reaches every owner-dependent step:
  - the YAML folder;
  - the guarded module address;
  - bootstrap enforcement;
  - the push remote;
  - the nuget policy owner.
- A private repository under The-Running-Dev is refused before anything is written.
- The new record is committed with the YAML. AgentKit's `/setup-project` needs a matching
  change to stage `config/adoptions.json` and pass the owner.

Rejected:
- **A required `--owner`:** breaks `/setup-project` and every documented command.
- **Create the private repository and let its ruleset fail:** leaves a repository with no
  `Main` and a failed apply.
- **Wait until an AbsoluteZeroDev repository is needed:** the owner-aware guard and record
  are designed together, and the default keeps today's callers unchanged.

## 2026-12-14 — D20 Rebind removes a deleted `Main` ruleset from the state

Status: decided during the S6.9 live run, under the owner's go-ahead to run S6.9.

Context: S6.9 deleted the probe repository's `Main` ruleset on GitHub. The design assumed
the provider drops a ruleset from the state on a 404. It does so only in memory: a plan
refreshes without writing the state, so the address stayed. `check:adoption` reported
`BindingLost`, but `adopt:apply` reported the probe `AlreadyAdopted` and changed nothing,
and `adopt:rebind` refused because the address was still in the state. Nothing could
recover the binding except a plain `tofu apply`, which also applies every other drift.

Chosen: `adopt:rebind` reads the id the state holds from the `repositories` output. Only
when GitHub answers 404 for that id does it run `tofu state rm` on that one ruleset
address, then record the live `Main` id or `null` as before. When the record has no id,
because `adopt:apply` created `Main`, the state's id is the one appended to
`previous_ruleset_ids` (the probe's first rebind recorded nothing). `adopt:apply` then
imports or creates `Main` within its guard. A ruleset that still exists on GitHub is never
removed.

Rejected:
- **`adopt:apply` detects the deleted ruleset itself:** apply runs from `origin/main` and
  never changes a record, so the old id would stay in `main_ruleset_id` with no trace in
  `previous_ruleset_ids`; rebind already keeps that history through a pull request.
- **`tofu apply -refresh-only`:** it writes every refreshed value in the state for all
  repositories, not only the deleted ruleset.
- **A plain `tofu apply`:** applies every pending drift, outside the adoption guard.

## 2026-12-12 — D19 S1.32 moves to S6

Status: decided by the owner after S1's live run.

Context: S1.32 tests, in a disposable repository, that a deleted `Main` ruleset is
reported as `BindingLost`, that `adopt:rebind` binds a recreated one, and that a plain
`tofu plan` never imports. The converge check that reports `BindingLost` is
`check:adoption`, which S6 builds, and S6 depends on S1. Kept in S1, the criterion could
never pass, and S1 and every slice after it would stay blocked.

Chosen: move all three cases to S6 as S6.9, run in one disposable repository once
`check:adoption` exists. S1 is done on its other criteria, all of which passed, the live
ones on SubZeroDev.GameEngine on 2026-12-12.

Rejected:
- **Running the rebind case now and moving only `BindingLost`:** it splits one
  disposable-repository test across two slices and creates and deletes a repository twice.
- **Building a converge check inside S1:** it duplicates S6's `check:adoption`.

## 2026-12-12 — D18 U4: unknown values in an adoption plan

Status: decided at S1.9, from the real GameEngine plan of S1.11.

Context: contract U4 left open how `assertAdoptionPlan` treats values the provider fills
only on apply. The real plan for `-var adopt=[SubZeroDev.GameEngine]` imports
`github_repository.this` with an in-place update and `github_repository_ruleset.main` with
no change. Both have an empty `after_unknown`.

Chosen: keep the guard as built. It refuses a `Main` ruleset whose `rules`,
`bypass_actors`, `enforcement` or `conditions` are unknown until apply, since protection
cannot be judged from them. Other unknown values are allowed: they are computed ids and
etags, which a ruleset created for a repository without `Main` always has.

The in-place update sets `allow_merge_commit` from false to true, the module's setting for
every managed repository. On `main` the `Main` ruleset still allows only squash and
rebase, so protection on `main` is unchanged.

Rejected:
- **Refusing every unknown value:** it would refuse every adoption that creates `Main`
  (S1.16), whose new ruleset id is unknown until apply.
- **An allow-list of attributes:** the real plan gives no attribute to list.

## 2026-12-12 — D17 Review fixes to the S1 build

Status: decided in the S1 build, from the independent review of pull request #76.

Context: the review found no blockers and five should-fix gaps in restart, gating and
locking.

Chosen:
- **Restart after the classic delete:** a `verified` record whose classic protection is
  already gone is not `BaselineChanged`; apply logs it and finishes.
- **Order:** apply finishes records stopped at `applying` before any other, since the
  root config refuses every plan while one exists.
- **Lost progress files:** prepare writes phase `prepared`. Where the state file exists, a
  plan fails for a record with no progress file instead of dropping and archiving it.
  Prepare refuses to recreate one for a record already in state.
- **Run lock:** a dead lock is replaced only under `run.lock.reclaim`, so two runs cannot
  both take it; losing the create, or an unreadable lock, is `RunLocked`.
- **State rollback:** each release records the state's serial and lineage in `host.json`;
  a later run refuses an older serial or another lineage (`StateRolledBack`).
- **Takeover:** refuses while a run on this host holds the lock.
- **Variable files:** apply refuses a `terraform.tfvars` or `*.auto.tfvars` in the
  checkout, which could override what it passes.

Rejected:
- **Checking visibility in the plan guard:** the module never plans a visibility change for
  an adopted record, and `CanaryFailed` already covers a provider pointed elsewhere.
- **A guard against a recycled process id:** a recycled id reads as alive, so the run
  refuses; that errs safe.

## 2026-12-12 — D16 S1 is built up to its live steps

Status: decided in the S1 build, within the pass-2 handoff's limit. That assignment covers
design and disposable verification only.

Context: S1 mixes criteria that fakes and fixtures can prove with criteria that need the
operator's state passphrase or a GitHub write. Those live steps need a separate execution
assignment.

Chosen:
- **Scope of the build:** every unit and fixture criterion is built and tested, and S1.1
  ran for real, read-only. S1 stays `todo`, `Blocked by:` the execution assignment, which
  runs:
  - S1.3 and S1.11, the real prepare and plan;
  - S1.4, S1.8 and S1.9;
  - the live half of S1.21;
  - S1.32.

  The prepare in S1.11 writes `repositories/SubZeroDev.GameEngine.yaml`, so this build does
  not add that file.
- **Verification:** the slice's `verifyMainRules` is `judgeMainRules` in
  `scripts/lib/plan-guard.ts`. It is a pure function of the rules GitHub applies to `main`.
  `adopt:apply` reads those rules and calls it, so tests judge fixed inputs without a fake
  GitHub.
- **Plan guard baseline:** `assertAdoptionPlan` gets the rules kept on `main` (retained
  rulesets) with the snapshot's protection. A planned `Main` is then judged by the
  protection `main` would actually have, as `judgeMainRules` judges it after apply.
- **Credentials in baselines:** snapshot normalisation drops `temp_clone_token`, a
  short-lived clone credential that GitHub returns in repository settings. It is never
  written to `.adoption/` or `config/`.
- **S1.23 fixtures:** the gating fixtures run with `tofu test` against a temporary copy of
  the root configuration, inside `tests/tofu.integration.ts`. The copy holds the fixture's
  definitions, adoption records and progress files.

Rejected:
- **Marking S1 `done` with the live criteria pending:** `get-next-slice` would treat the
  adoption as proven.
- **Leaving S1 `todo` without `Blocked by:`:** the next `/next` would rebuild S1 instead of
  moving to S2.
- **A GitHub-reading `verifyMainRules` in the library:** it duplicated the read that
  `adopt:apply` already makes.

## 2026-12-12 — D15 Approach confirmed: adopt in place through `main`, one state, two static owners

Status: decided by the owner. This confirms D1 as revised by D2 and D7.

Context: the approach was the last unconfirmed `/design` gate, left open so the plan could
be red-teamed first.

Chosen: the approach in `design/10-design.md`.
- **State and owners:** one state, with a static provider configuration and module call
  per owner.
- **Adoption:** `adopt:prepare` on a branch, a pull request, then `adopt:apply` from
  `origin/main` on the state host, with `import` blocks scoped by `var.adopt`.
- **Classic protection:** removed only after verification and a re-read.
- **Transfers:** the 4 private repositories go first, through the durable transfer phases.

Rejected: the alternatives in the design's table and in D1, including one state per owner,
organization rulesets, a provider `for_each` and `tofu import` from a branch.

## 2026-12-12 — D14 Premises 2 and 6 confirmed

Status: decided by the owner.

Context: two design premises were still unconfirmed after the pass-2 decisions.

Chosen: both confirmed.
- **Premise 2:** adoption replaces only the `Main` ruleset and classic protection on
  `main`. Other rulesets that apply to `main`, named otherwise or organization-level, stay
  in place, keep enforcing, and are listed as *retained*. Tag rulesets and rulesets on
  other branches are untouched.
- **Premise 6:** this plan covers two owners, The-Running-Dev and AbsoluteZeroDev, named
  statically. A third owner would be a config change, not something the design generalises
  for.

With D3 and D11–D13, every premise in `design/10-design.md` is settled.

Rejected:
- **Replacing every ruleset that applies to `main`:** it would delete rulesets the standard
  does not define.
- **Generalising to any number of owners now:** a dynamic provider `for_each` moves every
  address (see D1).

## 2026-12-12 — D13 One state host; recovery by explicit takeover

Status: decided by the owner (D10, pass-2 F15).

Context: D10 proposed who operates the state, including after a workstation is lost.

Chosen: D10 as written.
- **Writer:** only the host named in `.adoption/host.json`, and only from its primary
  checkout, runs a state-changing command or the converge check.
- **Recovery:** `adopt:takeover --from <host>` moves the state host. It needs the operator
  at a terminal typing the old host name, and it refuses while a Dropbox conflicted copy
  exists.
- **Locks:** a lock from another host is never replaced automatically.
- **Design and contract:** premise 4, I11 and the design's Open question 8 are settled.
  S1.27 is the acceptance.

Rejected: any host may write, which splits the state through Dropbox; a remote backend
with locking, which reverses #73.

## 2026-12-12 — D12 Merge approves an adoption; a transfer also needs the operator at a terminal

Status: decided by the owner (D9, pass-2 F17).

Context: D9 proposed what counts as approval, since a merge with 0 reviews proves only that
a change went through `main`.

Chosen: D9 as written.
- **Adoption records and listed reductions:** merging the pull request approves them.
- **A transfer needs three things:**
  - the merged entry on `origin/main`;
  - a matching `source_id`;
  - the operator at an interactive terminal typing that source id.

  An agent run without a terminal stops with `ConfirmationRequired`.
- **Design and contract:** premise 5, I4 and the design's Open question 7 are settled.
  S3.17 is the acceptance.

Rejected: a required approving review, which the owner's own account cannot give; merge
alone for transfers.

## 2026-12-12 — D11 Adoption keeps stricter existing protection

Status: decided by the owner (D8, pass-2 F2).

Context: D8 proposed treating the standard as a floor in place of the brief's "pure
standard".

Chosen: D8 as written.
- **Brief:** `design/00-brief.md` is amended in the Problem, Non-goals and Definition of
  done sections.
- **Design and contract:** premise 3, I1 and the design's Open question 6 are settled.
- **Reductions:** the adoption record lists each reduction, and merging the adoption pull
  request approves it. Settings with no ruleset equivalent, such as `enforce_admins`, are
  listed as reductions.

Rejected: the pure standard, which loses strict checks on 6 repositories and widens merge
methods on 11.

## 2026-12-12 — D10 One state host; recovery by explicit takeover (proposed)

Status: proposed. The owner has to decide who operates the state after a workstation is lost
(pass-2 F15).

Context: the state, the run lock and `.adoption/` sync through Dropbox. Two problems
follow:
- a lock is only valid on the host that wrote it, and a linked worktree has its own
  `.adoption/`;
- a synced copy of a lock from another host can never be proven stale, and two hosts
  writing the same state create Dropbox conflicted copies.

Chosen: one state host, named in `.adoption/host.json`, and only its primary checkout runs a
state-changing command or the check. Other hosts and worktrees exit `WrongHost` or
`NotPrimaryCheckout`.

If the host is lost, `adopt:takeover --from <host>` on the new host does the following:
- it needs a terminal;
- the operator types the old host name;
- it refuses while a Dropbox conflicted copy of the state or `.adoption/` exists;
- it quarantines the old lock and host file;
- it rewrites the host file.

Rejected:
- **Automatic replacement of a lock from another host:** a live run elsewhere is
  indistinguishable from a dead one, and the result is two writers.
- **A remote state backend with locking:** it moves the state off the encrypted local file
  that #73 just adopted, which is a separate change.
- **Allowing any checkout:** linked worktrees keep separate `.adoption/` folders, so a
  second run sees no lock.

## 2026-12-12 — D9 Merge approves an adoption; a transfer also needs the operator at a terminal (proposed)

Status: proposed. The owner has to decide the approval model (pass-2 F17).

Context: "on `origin/main`" means merged, not reviewed. The owner merges their own pull
requests with 0 approvals (all review counts observed 0), and agents can merge through the
kit. A transfer is the one step that cannot be undone by the tool.

Chosen:
- **Adoption records:** merging the pull request is the approval. The plan guard, the
  identity checks and `verifyMainRules` bound what an apply can do.
- **A transfer entry needs three things:**
  - the merged entry on `origin/main`;
  - a matching `source_id`;
  - a confirmation at an interactive terminal, where the operator types the repository's
    source id.

  Without a terminal (an agent run), the transfer exits `ConfirmationRequired`.

Rejected:
- **Requiring an approving review on GitHub:** a single owner cannot approve their own pull
  request, so this would need a second account or a bypass, and the bypass is the weaker
  control.
- **Merge alone for transfers:** an agent could merge the list and transfer in one run.
- **A signed tag per transfer:** heavier than the threat, for 4 transfers.

## 2026-12-12 — D8 The standard is a floor: adoption keeps stricter existing protection (proposed)

Status: proposed. The owner has to decide this, and it amends the brief (pass-2 F2, brief
conflict). The brief says "pure standard" for every adopted repository.

Context: the protection survey on 2026-12-12 found settings stricter than the standard:
- strict checks: classic protection on GameEngine, Journal, Platform, PluginContract and
  Plugins.GitHub, and rulesets on GameEngine and PSGenerator;
- `enforce_admins` on 3 repositories;
- 11 `Main` rulesets that allow only squash and rebase.

Applying the pure standard would silently weaken each of these. I1 promised that protection
never weakens, so the two conflicted.

Chosen:
- Effective protection after adoption is at least what it was before. Effective protection
  is the union of classic protection and every ruleset that applies to `main`.
- Stricter values are kept in the YAML's `protection` block: `strict_required_checks`,
  `required_approving_review_count` and `allowed_merge_methods`.
- A weakening is allowed only when the record lists it in `reductions`. The owner approves
  it by merging the adoption pull request. Without that, `ReductionNotApproved`.
- A pin that broadens a check, from app-pinned to unpinned, is a weakening.
- The standard applies only where nothing stricter existed.

Proposed brief amendment: replace "pure standard" with "the standard as a floor; stricter
existing protection is kept unless the owner lists a reduction". This is not edited in
`design/00-brief.md` until the owner decides.

Rejected:
- **Pure standard (the brief as written):** it loses strict checks on 6 repositories and
  widens merge methods on 11, with no record of either.
- **Freezing each repository's existing protection with no standard:** it defeats the point
  of one standard.

Residual: classic settings with no ruleset equivalent cannot be kept after classic
protection is removed. `enforce_admins` is the example; its ruleset equivalent is "no
bypass actors". The record lists each such setting as a reduction.

## 2026-12-12 — D7 Design revised for red-team pass 2026-12-12

Status: proposed, pending D8–D10 and confirmation of premises 2, 3 and 6.

Context: `design/redteam/2026-12-12-10-design.md` ruled pass-2 F1 and F3–F17 defects, and
F2 a brief conflict.

Chosen:
- **Provider environment:** every command refuses provider-overriding environment
  variables, and children run with a scrubbed environment. A canary data source checks the
  owner, using a repository that has no redirect under the other owner (F1).
- **Protection:** compared as effective protection (D8). The baseline is re-read before
  apply and before classic removal, and `BaselineChanged` stops the run (F2, F3).
- **Branch facts:** branch facts kept separate from the default-branch name. A branchless
  repository gets a create-only first commit before any ruleset (F4).
- **Transfers:** durable transfer phases, with losses accepted only through the merged
  list. Each entry holds its source id. Vacancy is proven by a complete listing and a count
  cross-check (F5, F6, F12).
- **Imports:** they exist only under `-var adopt=[...]`, and progress files gate the pending
  records, so plain plans never adopt (F7).
- **Partition:** pre-existing, adopted and excluded are separate sets (F8).
- **Exclusion baseline:** field-level, and `unavailable` where it is forbidden (F9).
- **Rebind:** `adopt:rebind` handles a ruleset recreated with a new id (F10).
- **Prepare:** idempotent with temp-plus-rename (F11).
- **Output-only plans:** acceptance for a plan that only changes an output (F13).
- **Check observation:** reports head, merge and test-merge commit kinds (F14).
- **State host:** one host (D10) (F15).
- **Verification:** one verify that prepare, apply and the check share (F16).
- **Transfer approval:** the operator confirms at a terminal (D9) (F17).

Rejected:
- **Leaving GameEngine's strict setting to a later pass:** S1 would itself weaken the
  pilot.
- **Keying imports on the repository name:** redirects resolve a transferred name to
  another owner.
- **Trusting a 404 as vacancy:** a private repository is hidden from a token without
  access.

Evidence (read-only and disposable, 2026-12-12):
- **Provider 6.13.0:** `GITHUB_OWNER` and `GITHUB_ORGANIZATION` override the configured
  owner. A 404 data lookup plans silently.
- **Canary:** SubZeroDev.Infra as canary passed wrongly through its redirect; PluginKit
  failed correctly.
- **Redirects:** 9 of 11 AbsoluteZeroDev names redirect from The-Running-Dev.
- **Presentation:** branches `[]`, and its ref returns 409.
- **FileManager:** 404 under AbsoluteZeroDev; the listing count is 11.
- **Output-only plans:** exit 2 with 0 resource changes, then exit 0 after apply.
- **GameEngine:** pull request head SHAs differ from their merge SHAs.

Supersedes: D2's verification-by-checks-only and its trust of a 404 at the destination.
Refines D4: prepare sets `initialise_main` from branch facts, not from the default-branch
name. Apply re-reads the branch facts and writes create-only, and only while the repository
is still branchless.

## 2026-12-11 — D6 Required checks are kept and their producers observed

Status: decided by the owner (red-team F12 ruling).
Context: a check carried over from old protection may no longer be produced; the first
design's "unseen on the last 20 `main` commits" signal looked at the wrong commits and
ignored statuses and app identity.
Chosen: keep every check; `observeChecks` reads check runs (with app id) and commit statuses
on the head commits of the last 10 merged pull requests, and reports each check as
observed, observed from another app, not observed, or no merged pull requests. Advisory.
Rejected: removing the signal (the owner wants to know which gates may be dead); dropping
unseen checks automatically (breaks the brief's "checks carried over").

## 2026-12-11 — D5 Adoption working files live in a git-ignored `.adoption/`

Status: decided by the owner (red-team F16 ruling).
Context: snapshots are raw, unencrypted API responses for private repositories; this
repository is public.
Chosen: `.adoption/` at the checkout root, in `.gitignore`, backed up with the state by the
folder's Dropbox sync; it also holds transfer snapshots and the run lock.
Rejected: a folder outside the checkout (not backed up unless arranged); "next to the
state" without a git-ignore (could be committed to a public repository).

## 2026-12-11 — D4 SubZeroDev.Presentation gets an initial commit, then is adopted

Status: decided by the owner (red-team F14 ruling; settles design Open question 3).
Context: Presentation has no commits, so no `main` to protect; an active ruleset would
block the first push.
Chosen: its adoption record carries `initialise_main`; `adopt:apply` creates `README.md` on
`main` through the contents API before the ruleset exists, then adopts it normally.
Rejected: waiting for the owner's first push (S3 could not finish unattended); excluding it
(changes the brief's definition of done).

## 2026-12-11 — D3 Private repositories' names and details may be public

Status: decided by the owner (red-team F8, brief conflict).
Context: this repository is public; adopting the 14 private repositories commits their
names, descriptions, homepages and topics, plus the transfer list and adoption records.
Chosen: accept it; YAML copies those fields for private repositories as for public ones
(confirms design Premise 1). Raw snapshots stay out of git (D5).
Rejected: names only (applying the standard would blank the other fields on GitHub);
making this repository private in AbsoluteZeroDev (a new transfer, URL and CI change).

## 2026-12-11 — D2 Design revised for red-team pass 2026-12-11

Status: proposed, pending owner confirmation of premises 2–6 and the approach.
Context: `design/redteam/2026-12-11-10-design.md` ruled F1–F7 and F9–F17 defects.
Chosen: adoption in two commands with a pull request between them (prepare writes snapshot,
YAML and a committed adoption record without touching state; apply runs only from
`origin/main`); `import` blocks generated from `config/adoptions.json`, applied from
`main`; identity by GitHub repository id; verification through GitHub's rules for `main`;
a run lock across every state-changing command and the check; transfers only from the
list on `origin/main`, after a transfer snapshot and a refusal on unaccepted risk; a 404 on
a repository is never "absent"; `GH_TOKEN` forced to `GITHUB_TOKEN`; a conflicting check pin
refuses unless `--pin` resolves it; the output stays keyed by name; the converge check
compares against the adoption records.
Rejected: `tofu import` from a branch (D1's choice; it writes state for addresses `main` does
not declare, so a plan from `main` would archive the repository — F2); importing on
`--plan-only` (left state and files that blocked the real run — F1); an output keyed
`<owner>/<name>` (breaks `new-repository` — F9).
Supersedes: D1's rejection of `import` blocks.

## 2026-12-11 — D1 Adopt in place, one state, two static owners (proposed)

Status: proposed, pending owner confirmation after red-team.
Context: about 46 existing SubZeroDev repositories across The-Running-Dev (user, Free) and
AbsoluteZeroDev (organization, Team) must come under one standard; 4 private ones move to
the organization first.
Chosen: one state, one module call per owner with static provider aliases, a script that
imports existing resources and applies under a scoped plan guard, classic protection removed
by API only after the ruleset is verified.
Rejected: one state per owner (cross-state moves for every transfer, duplicated CI, no gain
at two owners); organization rulesets (unavailable to a user account, and per-repository
checks still need repository rulesets); provider `for_each` (moves every address, fragile
when an owner is removed); `import` blocks (an import id kept in YAML forever); deleting
classic protection through a plan (would need a delete exception in the plan guard).

## Open
- **Owner decisions from pass 2:** none open. D8, D9 and D10 are decided (D11, D12, D13).
- **Premises and approach:** all confirmed (D3, D11–D15).
- **Design and contract:** contract Unresolved U6. U2 and U7 are decided (D21, D22), U8
  (D24, D25); U4 at S1.9.
- **Implementation-dependent:**
  - pass-2 F10's import-by-id after a ruleset is recreated (S1.32, disposable repository);
  - F3's residual race window, which is documented, not closed.
- **Red-team pass 1** (`design/redteam/2026-12-11-10-design.md`): corrected (D2), with F8
  settled (D3).
- **Red-team pass 2** (`design/redteam/2026-12-12-10-design.md`): F1 and F3–F17 corrected in
  the design (D7); F2 settled (D11).
- **Live execution:** transfers, GitHub configuration changes and production applies need a
  separate execution assignment.
