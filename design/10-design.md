# Design — SubZeroDev.GitHub: adopt the SubZeroDev repositories

Source: `design/00-brief.md`. Written 2026-12-11. Revised 2026-12-11 for red-team pass 1
(`design/redteam/2026-12-11-10-design.md`, F1–F17), and 2026-12-12 for red-team pass 2
(`design/redteam/2026-12-12-10-design.md`, cited as "pass-2 F<n>").

**Status: confirmed 2026-12-12.** The `/design` gates (premises, then an approach choice) were
deferred at the owner's request so the plan could be red-teamed first. Both gates have now
passed (D14, D15). Premise 1 and Open
questions 1, 2, 3 and 5 are settled by the owner's pass-1 rulings.

**D8 Protection** is decided (D11): effective protection is kept at cutover. Premise 3 and
Open question 6 are settled, and the brief is amended to match.

**D9 Approval** is decided (D12): a merge approves an adoption, and a transfer also needs
the operator at a terminal. Premise 5 and Open question 7 are settled.

**D10 State operator** is decided (D13): one declared state host, with takeover by the
operator. Premise 4 and Open question 8 are settled. No pass-2 owner decision is open.

Premises 2 and 6 are confirmed (D14), so every premise is now settled, and the approach is
confirmed (D15). This revision is design only:
no transfer, GitHub configuration change, repository initialisation or apply against
production state has run.

**2026-12-14:** contract U2 and U7 are designed in Repositories created after adoption
(D21, D22).

**2026-12-15:** contract U8 is designed in A creation stopped before its record (D24,
D25).

## Premises

1. **"Pure standard" covers behaviour, not identity** *(confirmed by the pass-1 F8
   ruling)*. Merge, feature, branch and ruleset settings are replaced by the standard.
   Description, homepage, topics and visibility are read from GitHub and written into each
   repository's YAML, so adoption does not blank them. This applies to private repositories
   too: their names and these fields are committed to this public repository.
2. **Only the `Main` ruleset and classic protection on `main` are replaced**
   *(confirmed, D14)*. Other rulesets that apply to `main` (named otherwise, or
   organization-level) stay in place and keep enforcing; adoption records them in the
   snapshot and lists them in its report as *retained*. Tag rulesets and rulesets on other
   branches are untouched.
3. **The standard is the floor; a repository keeps any stricter protection it had**
   *(decided, D8 and D11; the brief is amended)*.
   - **Checks:** required checks are the union of the `Main` ruleset's and classic
     protection's checks.
     - A check pinned to an app stays pinned; an unpinned check (classic `app_id` null or
       `-1`) stays unpinned.
     - One context pinned differently in the two sources stops adoption (`ChecksConflict`)
       unless `--pin` resolves it.
   - **Stricter settings kept:** where the pre-adoption protection on `main` is stricter
     than the standard, the stricter value goes into the YAML's `protection` block. Three
     settings are covered:
     - strict ("require branches to be up to date");
     - the approving review count;
     - a narrower set of allowed merge methods.
   - **Reductions:** any other way the new protection would be weaker is a *reduction*.
     Adoption refuses it unless the adoption record lists it under `reductions`. Examples
     of a reduction:
     - a field the standard cannot express;
     - a pin resolution that broadens which app satisfies a check;
     - an owner choice to relax.
   - Merging the record is the approval for a listed reduction (see Premise 5).
4. **One state, one writer: the declared state host's primary checkout** *(decided,
   D10 and D13)*.
   - **Where the state lives:** a local encrypted file at the root of the primary
     checkout in Dropbox (since PR #73). `.adoption/host.json` names the one host allowed
     to change it.
   - **Who may write:**
     - Every state-changing run, and the converge check, refuses on any other host
       (`WrongHost`) or in a linked worktree (`NotPrimaryCheckout`).
     - Every such run holds the run lock for its whole duration.
     - Other hosts receive the state only as a Dropbox backup.
   - **Moving the state host:** `adopt:takeover` moves the state host after a workstation
     is lost (see Concurrency). CI only checks the configuration.
5. **Approval is a merge to `main`; a transfer also needs the operator at a terminal**
   *(decided, D9 and D12)*.
   - **Adoption:** an adoption applies only definitions on `origin/main`. GitHub allows
     zero approving reviews on this repository, so a merged pull request proves the change
     went through `main`, not that someone reviewed it. For adoption, that merge is the
     approval.
   - **Transfer:** a transfer runs only for an entry of `config/transfers.json` on
     `origin/main` whose recorded source id matches. Moving a repository between owners
     cannot be undone by this tool, so the command also needs the operator at an
     interactive terminal to type the source repository's id. An unattended agent cannot do
     that, and is refused with `ConfirmationRequired`.
6. **Two owners is the limit for this plan** *(confirmed, D14)*. The-Running-Dev and
   AbsoluteZeroDev are named statically; a third owner is a config change, not something
   the design generalises for.

## Approach (confirmed, D15)

The problem: about 46 existing repositories across two owners must come under one state
with the standard applied, without losing their required checks, without lowering any
`main`'s protection, and with 4 of them first moved between owners.

- **Minimal viable — adopt in place through `main`, one state, two static owners
  (chosen).**
  - **Shape:** a second provider configuration for AbsoluteZeroDev and a second instance of
    the existing repository module.
  - **Adoption is two commands with a pull request between them:**
    - `adopt:prepare`, on a branch, reads each repository from GitHub and writes three
      things: a snapshot, its YAML and an entry in `config/adoptions.json`. It also shows
      the plan. It changes neither state nor GitHub.
    - After that pull request merges, `adopt:apply`, run from `origin/main` on the state
      host, does the rest:
      - re-reads the protection;
      - applies the plan with `import` blocks for exactly the repositories it is adopting;
      - verifies the ruleset that actually applies to `main`;
      - re-reads once more and removes classic protection.
  - **Pending adoptions stay out of ordinary plans.** Until `adopt:apply` has brought a
    repository into state, a plain `tofu plan` or `tofu apply` does not see it.
  - **Transfers:** a transfer script moves the 4 private repositories first. It records
    what a transfer can lose and keeps a durable record of where each transfer stands.
  - **Costs:**
    - two near-identical module calls;
    - a pull request per adoption batch;
    - a script that talks to the GitHub API directly for reads, transfer, initial commit
      and classic protection removal;
    - a small set of local progress files.
  - **Forecloses:** per-owner isolation of state.
- **Ideal — one state per owner, generic owner list.** Each owner gets its own root config
  and state, generated from a list of owners. Costs: a second passphrase or shared one,
  duplicated CI, and a cross-state transfer (remove from one state, import into the other)
  for every future move. Not needed for two owners.
- **Lateral — GitHub organization rulesets instead of per-repository rulesets.** Put the
  standard ruleset on AbsoluteZeroDev at organization level. Rejected: The-Running-Dev is a
  user account and cannot have organization rulesets, so the two owners would diverge, and
  per-repository required checks would still need repository rulesets.

## Data model

**Repository definition** — persisted, committed, one YAML file per repository at
`repositories/<owner>/<name>.yaml`. Identity: (owner, name); names are unique across owners.
Fields, all optional:

| Field | Type | Source on adoption |
|---|---|---|
| description | string | copied from GitHub |
| homepage_url | string or null | copied from GitHub |
| visibility | `public` or `private` | copied from GitHub |
| topics | list of string | copied from GitHub |
| auto_init | bool | always `false` for adopted repositories |
| required_checks | list of {context: string, integration_id?: number} | union of `Main` ruleset and classic protection checks |
| protection | {strict_required_checks?: bool, required_approving_review_count?: number, allowed_merge_methods?: list} | only where the pre-adoption protection was stricter than the standard (D8); absent means the standard |
| publish | bool | not set on adoption |

Ownership: the owner is derived from the folder name, never written inside the file. The
existing 4 managed repositories move from `repositories/<name>.yaml` to
`repositories/The-Running-Dev/<name>.yaml`; their state addresses do not change (see
Alternatives).

**Pre-existing managed repositories** — SubZeroDev.BibleStudy, SubZeroDev.GitHub,
SubZeroDev.MemoryKit and SubZeroDev.WindowManager, which were managed before this plan.
They are listed by name in `config/adoptions.json` under `preexisting`, have a YAML file
and state, and have **no** adoption record: there is no pre-adoption baseline to record for
them, and prepare refuses them (`Managed`). The converge check treats them as their own
category (pass-2 F8).

**Adoption record** — persisted, committed, `config/adoptions.json` under `adoptions`, one
entry per adopted repository:
- owner, name and GitHub repository id;
- the `Main` ruleset id read at prepare, or null;
- the checks carried over;
- any `pins`;
- the `reductions` the owner approves (field, before, after, reason);
- whether `main` must be initialised first;
- `previous_ruleset_ids` (see Rebind).

Written by `adopt:prepare` in the same change as the YAML. It binds the definition to one
GitHub repository by id and is the durable record of the checks the brief requires to be
kept. `checks` never loses an entry once merged. A refresh (below) may add checks. An entry
always has a YAML file; removing a repository from management (archive) removes both in one
change.

**Managed repository** — persisted in the local encrypted state. Per repository: the
repository, its `Main` ruleset, and optionally the release environment and its two
deployment policies. Created by apply (including imports); removed only by archiving
(existing `archive_on_destroy`).

**Transfer list** — persisted, committed, `config/transfers.json`. Each entry holds:
- the repository's name and its **source repository id**;
- its current owner and its new owner;
- the transfer-loss categories the owner accepts for it (see Transfer);
- `accepted_losses`, added after a transfer if the owner accepts a reported loss.

The source id is read and written by `transfer:prepare` on a branch, so the reviewed entry
names one repository, not a name (pass-2 F6). Entries stay as history.

**Exclusion list** — persisted, committed, `config/adoption-exclusions.json`. Holds
SubZeroDev.AgentKit.ExecutionProof-20261109 with its id and a field-level baseline:
- the normalised repository settings;
- every ruleset's full normalised content;
- the rules GitHub reports for `main`;
- classic protection on `main`, in full.

Normalising drops volatile fields (timestamps, node ids, links, counts). A part GitHub
refuses to show is recorded as that refusal, never as absent (pass-2 F9). Observed
2026-12-12: ExecutionProof is a private repository of a Free-plan user, so its classic
protection read returns 403 "Upgrade to GitHub Pro"; its baseline records `unavailable` for
protection and rulesets, and a change of visibility or plan that makes them readable is
itself a change.

**State host** — persisted, not committed, `.adoption/host.json`: the host name allowed to
change the state, since when, and the state's serial and lineage at that moment (D10).

**Local working files** — persisted, not committed, under `.adoption/` at the checkout root
(git-ignored, backed up with the state by the folder's Dropbox sync):
- *Adoption snapshot* `.adoption/snapshots/<owner>/<name>.json`: the repository's settings,
  id and branch facts, its `Main` ruleset, every ruleset GitHub reports as applying to
  `main`, and classic protection, as read at prepare. Written only through a temporary file
  and a rename, and only when a stable field changed (pass-2 F11). Raw, unencrypted JSON;
  it holds no secrets (GitHub never returns secret values) but is private metadata.
- *Adoption progress* `.adoption/progress/<owner>/<name>.json`: `{ phase, at, state_serial }`
  with `phase` one of `prepared`, `applying`, `in_state`, `verified`, `complete` (see
  Apply). Prepare writes `prepared`, so every record has one on the state host. It tells
  the root config which adoptions are in state (pass-2 F7, D17).
- *Transfer record* `.adoption/transfers/<name>.json`: the transfer snapshot plus its
  `phase` (see Transfer) and each phase's time (pass-2 F5).
- *Run lock* `.adoption/run.lock`: process id, host, command, start time and a random token.
- *Quarantine* `.adoption/quarantine/`: locks and records set aside by `adopt:takeover`.

**Derived, in memory only:** the set of repositories per owner (from folder listing); the
effective protection of `main` before and after (below); the import ids (repository name;
`<name>:<ruleset id>` for an existing `Main` ruleset).

**Effective protection of `main`** — derived. The combined policy of every *active* source
that applies to `main`: classic protection plus each active ruleset in GitHub's rules for
`main`. Compared field by field:
- **Pull requests:** whether a pull request is required, the approving review count,
  dismiss stale reviews, code-owner review, last-push approval, conversation or thread
  resolution, and the allowed merge methods.
- **Checks:** required checks with their pins, and strict.
- **Pushes:** deletion and force-push blocking, linear history, signatures, branch lock and
  push restrictions.
- **Who is bound:** bypass actors and admin enforcement.

A field is *weaker* after than before when:
- a protective flag goes from on to off;
- a count falls;
- the allowed merge methods gain a method;
- a check is missing, or its pin is broadened (pinned → any app, or another app);
- a bypass actor is added;
- admins stop being bound.

Observed 2026-12-12 across the 52 unarchived SubZeroDev repositories:
- 6 repositories require strict checks;
- 10 `Main` rulesets allow only squash and rebase, where the standard allows merge too;
- 2 have dismiss-stale off;
- 1 has thread resolution off;
- 1 has a bypass actor;
- 1 `Main` ruleset is disabled;
- every review count is 0.

Under the standard alone, the strict repositories and the 10 narrower merge-method sets
would each be a reduction.

## Module boundaries

| Module | Owns | Depends on | Exposes |
|---|---|---|---|
| Root config | provider per owner and its owner canary, the folder-to-map loading gated by adoption progress, one module call per owner, `import` blocks for the names in `var.adopt` only | repository module | `repositories` output keyed by name (unchanged), each with an added `owner` |
| Repository module | the standard for one repository, with the optional stricter `protection` values | GitHub provider passed in | inputs gain `strict_required_checks`, `required_approving_review_count`, `allowed_merge_methods` defaulting to the standard; `release_reviewer` becomes a required user login |
| GitHub client (script lib) | every GitHub API call, token and provider-environment checks, telling absence from lack of access, branch facts, vacancy proof | `gh api` through the process runner | typed reads and idempotent writes |
| Protection lib (script lib) | effective protection, comparison, reductions | nothing | pure functions |
| Run lock and host (script lib) | one state-changing run at a time on the one state host, takeover | file system, git | acquire / release / takeover |
| Plan guard (existing lib) | what a saved plan may contain | protection lib | gains an adoption phase, import-identity and protection checks |
| Adopt script | `adopt:prepare`, `adopt:apply`, `adopt:rebind`, `adopt:takeover` | GitHub client, run lock, plan guard, tofu runner, writers | CLI |
| Transfer script | `transfer:prepare`, `transfer` | GitHub client, run lock, git (to read `origin/main`) | CLI |
| Check script | the definition-of-done checks across both owners | GitHub client, protection lib, run lock, tofu runner | CLI, exit code |

Direction: scripts → (GitHub client, protection lib, run lock, plan guard, writers) →
process runner. The root config → repository module. No script depends on another script;
no lib depends on a script. Acyclic.

## Control flow

**Every command, first.**
- Refuse if any of these is set: `GITHUB_OWNER`, `GITHUB_ORGANIZATION`, `GITHUB_BASE_URL`,
  `GH_HOST`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` (`ProviderEnvironment`).
- Start child processes with an environment that has none of them.

Observed 2026-12-12 with provider 6.13.0 (pass-2 F1):
- `GITHUB_ORGANIZATION` overrides both `GITHUB_OWNER` and the explicit `owner`, and
  `GITHUB_OWNER` overrides `owner`.
- A lookup by name follows transfer redirects, and a 404 on a data source is a silent
  empty value.

**Root config gating (pass-2 F7).**
- **Which repositories a plan sees:** a repository with an adoption record enters its
  owner's module map only in two cases:
  - its progress file says `in_state` or later;
  - its name is in `var.adopt`, which defaults to empty and is set only by `adopt:apply`.
- **Imports:** `import` blocks are generated only for names in `var.adopt`.
- **A run cut short:** a plan with an empty `var.adopt` fails if any progress file says
  `applying`, because that run stopped where its repository may already be in state. A
  `terraform_data` precondition makes the failure name the repository and say "run
  `npm run adopt:apply`".
- **A lost progress file (D17):** where the state file exists, a plan fails if any record
  has no progress file, and names the record. Without that file the plan would drop the
  repository and archive it; the fix is to restore the file from Dropbox version history.

So a plain `tofu plan` or `tofu apply`, `new-repository` and `new-project` never import a
pending repository, never create its ruleset, and never plan to archive a half-adopted
one; they refuse before any change. Without a `.adoption/` folder (CI, another host,
another worktree) every record counts as not in state.

**Provider owner canary (pass-2 F1).**
- Each provider configuration reads one canary repository by name through a
  `data "github_repository"` with a postcondition. The postcondition requires `full_name`
  to equal `<owner>/<canary>` and `repo_id` to equal the configured id.
- The canary must be a repository that has no redirect under the other owner. Prepare
  and check confirm this: a read of the canary's name under the other owner must return
  404.
  - Most AbsoluteZeroDev repositories were transferred from The-Running-Dev, so their
    names redirect. On 2026-12-12, SubZeroDev.PluginKit and
    SubZeroDev.Licensing.Distribution were the only ones without a redirect.
  - A redirect defeated a canary on SubZeroDev.Infra.
- A failed postcondition fails the plan, so nothing is applied.

**Prepare (`adopt:prepare`, one or more names under one owner, on a branch).** Takes the
run lock. Changes neither state nor GitHub.
1. Start by deleting any leftover temporary files in `.adoption/`. Then refuse a name that
   is excluded, pre-existing, already in state (`Managed`), or not readable with admin
   rights under the owner (`NotFound`, `NoAdmin`). Refuse when the read returns a
   `full_name` other than `<owner>/<name>` (a redirect: `IdentityMismatch`).
2. Read branch facts (pass-2 F4):
   - the default branch name from the repository;
   - the branch list;
   - `git/ref/heads/main`.

   Classify the repository:
   - *Branchless:* the branch list is `[]` and the ref read returns 409 "Git Repository
     is empty". The record gets `initialise_main: true`.
   - *Has `main`:* the ref read returns 200.
   - Refuse a default branch name other than `main` (`DefaultBranchNotMain`). Refuse any
     other combination (`ApiFailed` with the observations).
3. Read the repository (with its id), its `Main` ruleset, the rules GitHub reports for
   `main`, and classic protection on `main`, into a temporary snapshot.
4. Compute required checks (union, normalising unpinned classic checks); refuse on a
   conflicting pin (`ChecksConflict`). Compute the effective protection before, the
   protection the YAML will give, and any reductions (D8). Refuse when a reduction is not
   listed in `--reduce` (`ReductionNotApproved`).
5. Decide what to write (pass-2 F11).

   | Found | Matches this run? | Result |
   |---|---|---|
   | YAML and record, snapshot's stable fields unchanged | both equal | `AlreadyPrepared`; delete the temporary snapshot; change no file |
   | Only the YAML, or only the record | equal | write the missing half (`Prepared`, "completed an interrupted prepare") |
   | Any existing file | differs | `DefinitionDiffers`, naming the file |
   | (with `--refresh`) | — | rewrite all three, only while the repository is not in state, or as an amendment when it is (below) |

   Writes are snapshot → YAML → record. Each goes to a temporary file first, then is
   renamed into place.
6. Run `tofu plan -var adopt=[names]` (read-only; the `import` blocks show as planned
   imports) and check it with the adoption guard. Print the plan summary.
7. Report per repository:
   - carried-over checks;
   - each check's observed producer (below);
   - the effective-protection comparison, with the stricter values kept and the reductions
     listed;
   - rulesets other than `Main` that apply to `main` and stay.

The operator commits the YAML and `config/adoptions.json` and opens a pull request.

**Refresh and amendment (pass-2 F3).**
- **Before the import:** when the live protection has changed since prepare and the
  repository is not yet in state, `adopt:prepare --refresh` rewrites snapshot, YAML and
  record.
- **After the import:** the record can only grow. A refresh adds the new checks to
  `checks` (none is removed) and adds any new stricter value or reduction to the record.
- Either way it is a new pull request.

**Apply (`adopt:apply`, after the pull request merges).** Takes the run lock.
1. Refuse unless the host is the state host (`WrongHost`), the checkout is the primary one
   (`NotPrimaryCheckout`), and it is at `origin/main` after a fetch with no change to
   tracked files (`NotOnMain`).
2. Select the incomplete records. A record whose progress says `complete` reports
   `AlreadyAdopted`. For each selected record:
   - re-read the repository and refuse if its id or `full_name` differs from the record
     (`IdentityMismatch`) or it is excluded;
   - re-read branch facts, the `Main` ruleset, the rules for `main` and classic protection;
   - compare their stable fields with the snapshot. On any difference, report
     `BaselineChanged` with the changed fields, skip that repository and continue (pass-2
     F3). The fix is `adopt:prepare --refresh` and a new pull request.
3. Write progress `applying` for the record. Then, for a record with `initialise_main`
   that is still branchless, create `README.md` on `main` through the contents API
   (pass-2 F4).
   - A `main` that appears before progress reaches `applying` was made by another writer:
     step 2 reports it as a `branch_facts` change (`BaselineChanged`). Only from
     `applying` on is a new `main` the run's own first commit (S3.15).
   - The create is create-only: it sends no `sha`, so it cannot overwrite.
   - If `main` exists by the time it runs (another writer pushed first), stop that
     repository with `BaselineChanged` and require a refresh.
   - A record whose `main` already exists is not written to again (`AlreadyHasBranch`).
   - No ruleset can exist yet: plain plans do not see this repository (gating above), and
     step 2 refused one that had a ruleset not in the snapshot.
4. Plan to a file with
   `-var adopt=[selected]`. The adoption guard allows only the following:
   - the selected records' imports, each importing the repository id the record holds,
     read from the plan's imported values;
   - in-place updates of their own resources;
   - creation of a `Main` ruleset where GitHub has none;
   - protection values that keep the effective protection, apart from listed reductions
     (D8).

   Any change at another address is refused and named. Apply the saved plan; if OpenTofu
   reports it stale, plan and check once more, then stop. After a successful apply, write
   progress `in_state`.
5. Verify each repository from GitHub (one definition shared with the converge check;
   pass-2 F16):
   - the default branch is `main` and the `main` ref exists;
   - the managed `Main` ruleset (by the id in state) is active, targets `~DEFAULT_BRANCH`,
     has no bypass actors, and has the standard's rules with the YAML's `protection`
     values and exactly the YAML's checks;
   - GitHub's rules for `main` include that ruleset id's rules;
   - the effective protection after is not weaker than before, apart from listed
     reductions.

   Rules from other sources are allowed and reported as retained. Progress becomes
   `verified`.
6. Read classic protection, the `Main` ruleset and the rules for `main` once more and
   compare them with the step-2 reads (pass-2 F3). On a difference, report
   `BaselineChanged` and keep classic protection. Otherwise delete classic protection on
   `main` immediately, if there is any. Then read again to confirm GitHub reports "Branch
   not protected". Progress becomes `complete`.
7. Report per repository: imported, applied, verified, classic removed, rulesets left in
   place, reductions applied.

The only window left open: an administrator changes classic protection between the step-6
read and the delete, which follows it at once. GitHub's delete has no condition on the
current value, so this is not detectable. It is accepted and documented (D8).

**Rebind (`adopt:rebind`, on a branch; pass-2 F10).** For a completed record whose `Main`
ruleset is gone from GitHub. A plan refreshes in memory only, so the state keeps the
ruleset's address until something writes the state (observed in S6.9, D20). When the state
still holds it, rebind reads the id from the `repositories` output, and only if GitHub
answers 404 for that id does it run `tofu state rm` on that one address. Then:
- **GitHub has a `Main` ruleset with a new id:** rebind writes that id into the record,
  appends the old one to `previous_ruleset_ids`, leaves `checks` unchanged, and sets
  progress to `applying`. The old id is the record's, or the state's when the record has
  none, because `adopt:apply` created `Main` and never writes a record. After the pull
  request merges, `adopt:apply` imports
  `<name>:<new id>` and verifies.
- **GitHub has no `Main` ruleset:** rebind records `main_ruleset_id: null` the same way;
  after the merge `adopt:apply` creates one, which its guard allows.

Without rebind, `adopt:apply` reports the record `AlreadyAdopted` and changes nothing.

The converge check reports the lost binding as `BindingLost`. Import blocks exist only
while `adopt:apply` runs for a name, so a stale import id in a record is never acted on.

**Check observation (advisory, in prepare and in the check script; pass-2 F14).** For each
required check of a repository, read check runs (with their app) and commit statuses on two
commits of each of its last 10 merged pull requests:
- the head commit;
- the merge commit GitHub recorded for it.

Also read the current test-merge commit of up to 5 open pull requests.

Classify the check:
- `Observed`, `ObservedOtherApp` or `NotObserved`, each with the commit kinds where it was
  seen (`head`, `merge`, `test_merge`) and whether it was a check run or a legacy status;
- `NoMergedPullRequests`;
- `HistoryMissing` when the commits can no longer be read.

GitHub does not keep the test-merge commit of an already merged pull request, so a check
that reports only on test-merge commits can show as `NotObserved` until a pull request is
open. The report says this. It never removes a check.

**Transfer prepare (`transfer:prepare`, one or more names, on a branch; pass-2 F6).**
- Read each source repository. Refuse a redirect (`full_name` other than `<from>/<name>`).
- Write or update its entry in `config/transfers.json` with `source_id`.

The operator merges it through a pull request.

**Transfer (`transfer`, one or more names).** Takes the run lock; refuses on another host
or in a linked worktree.

Phases, in `.adoption/transfers/<name>.json`; each is written to a temporary file and
renamed into place before the step it names (pass-2 F5):
- `snapshot`: preflight done, nothing sent;
- `requested`: written *before* the transfer request is sent;
- `arrived`: the source id is readable under the new owner;
- `verified`: the compare is clean, or every difference is accepted;
- `loss`: the compare found differences outside the accepted ones.

1. Fetch and read `config/transfers.json` from `origin/main`. Refuse a name not there
   (`NotListed`, or `NotApproved` when it is only in the working copy).
2. Resume from the phase file, if there is one:
   - `verified` → report `AlreadyAtTarget` and stop;
   - `arrived` or `loss` → go to step 8;
   - `requested` → go to step 7;
   - `snapshot` → start again at step 3 with a fresh snapshot, because no transfer began.
3. Read the source by name. Refuse unless its id equals the entry's `source_id` and its
   `full_name` is `<from>/<name>` (`IdentityMismatch`). Refuse if it is in state
   (`Managed`) or excluded.
4. Prove the destination name is vacant (pass-2 F12):
   - `GET repos/<to>/<name>` returns 404 or a redirect to another name;
   - the token is an organization admin;
   - the complete, paginated `orgs/<to>/repos?type=all` listing has no repository of that
     name (case-insensitive);
   - the listing's length equals the organization's `owned_private_repos + public_repos`.

   A repository of that name refuses (`TargetNameTaken`). If its id is the source id, the
   repository has already arrived: write `arrived` and go to step 8. Any check that cannot
   be made refuses (`VacancyUnproven`).

   Observed 2026-12-12: `repos/AbsoluteZeroDev/SubZeroDev.FileManager` returned 404; the
   listing had 11 repositories, none of that name; `owned_private_repos` 9 +
   `public_repos` 2 = 11.
5. Write the snapshot. It contains:
   - the source id;
   - collaborators and their permissions, and pending invitations;
   - open issues and pull requests with assignees;
   - environments with their protection rules and secret and variable names;
   - Actions secret and variable names;
   - deploy keys, webhooks and Pages;
   - packages linked to the repository;
   - workflows that request `id-token: write`.

   Then write phase `snapshot`.
6. Refuse (`TransferRisk`) if the snapshot has an item in a category GitHub changes on
   transfer and that category is not in the entry's accepted list. Those categories are:
   - collaborators who are not organization members;
   - assignees who are not members;
   - linked packages;
   - OIDC workflows.

   A refusal leaves phase `snapshot`, so the next run takes a fresh snapshot.
7. Require the operator's confirmation at an interactive terminal: typing the source id
   (D9; `ConfirmationRequired` without one). Write phase `requested`, then send the
   request.
   - On resume, send it again only if the source id is still under the old owner and
     GitHub reports no transfer in progress.
   - Wait, with a time limit, until the id is readable under the new owner, then write
     `arrived`. A timeout keeps `requested` (`TransferTimeout`, retryable).
8. Read the same categories under the new owner and compare them with the snapshot.
   - Every difference within `accept` or `accepted_losses` → write `verified`.
   - Otherwise → write `loss`, list each difference (`TransferLoss`) and exit non-zero.

   Every resume from `arrived` or `loss` runs this compare again; it never reports success
   without it. Adoption under the new owner is a separate prepare and apply.

**Converge check (`check:adoption`).** Read-only. Takes the run lock so it never reports a
half-finished run. Refuses on another host. Checks:
- `tofu plan` with an empty `var.adopt` shows no changes, and both owner canaries pass;
- each owner's unarchived `SubZeroDev.*` repositories equal the pre-existing, adopted and
  excluded sets, with no repository in two of them (pass-2 F8);
- each pre-existing repository has its YAML and state;
- each adoption record has its YAML, state, progress `complete` and the GitHub id it
  records;
- no YAML outside the pre-existing set lacks a record;
- no adopted repository's `main` has classic protection;
- each repository passes the shared verification of Apply step 5. A repository adopted
  before this check compares against its record, not a live "before";
- each YAML's checks include its record's carried-over checks;
- the excluded repository equals its baseline field by field, naming any changed field
  (pass-2 F9).

It exits non-zero on any difference, printing each. The check observation is printed as
advisory output.

## Distribution

Ships inside this repository: new npm scripts next to the existing `new-repository` and
`new-project`, run with the repository's Node toolchain and the installed `tofu`. Nothing is
published. First use is the existing checkout on the state host, with its state file and
passphrase, after `adopt:takeover` has written `.adoption/host.json` once. An upgrade is a
pull. The docs site gets three pages:
- adoption and transfer;
- the operations page, which says that adoption pull requests are followed by
  `adopt:apply`, and that transfers need the operator at a terminal;
- recovery after a workstation is lost.

## Failure modes

| Boundary | What fails | Detected by | System does | Left behind |
|---|---|---|---|---|
| Environment | a provider-owner or host variable is set | the start-up check | `ProviderEnvironment` before any call | nothing |
| Provider | a provider resolves to the other owner, or a lookup is redirected or empty | canary postcondition; import identity in the plan | plan fails (`CanaryFailed`) or guard refuses (`IdentityMismatch`) before apply | nothing |
| Token | `GITHUB_TOKEN` unset, or `GH_TOKEN` set to a different token | GitHub client | refuse (`NoToken`, `TokenMismatch`) before any call | nothing |
| GitHub read | 404 on the repository (absent or no access) | status code | `NotFound` error, never "absent" | nothing |
| GitHub read | token lacks admin on the repository | `permissions.admin` | `NoAdmin` | nothing |
| GitHub read | 403 on rulesets or protection of a private user-owned repository (Free plan) | status code | `PlanForbidden`: transfer first; in a baseline, recorded as `unavailable` | nothing |
| GitHub read | 404 on classic protection | message body | "Branch not protected" means absent; anything else is `ApiFailed` | nothing |
| GitHub read | rate limit | 403/429 with reset header | stop; retryable after reset | finished repositories' files only |
| Prepare | crash mid-run | re-run | temporary files deleted; a missing half is completed if the other half matches; an edited half is `DefinitionDiffers` | nothing in state or on GitHub |
| Prepare | protection would be weaker | protection compare | `ReductionNotApproved` unless listed | temporary snapshot only |
| Plain plan | a pending adoption exists | root config gating | not seen; a stopped run (`applying`) fails the plan | nothing |
| Apply | live protection changed since prepare | step-2 re-read | `BaselineChanged`, repository skipped | others continue |
| Plan guard | replace, delete, change outside the selected records, wrong import id, or weaker protection | guard | refuse before apply, naming the addresses | progress `applying`; plain plans refuse until a re-run |
| Apply | stale saved plan (another run changed state) | tofu error | plan once more, then stop | progress `applying` |
| Apply | partial apply (one repository fails) | tofu exit code | stop; remove no classic protection anywhere | applied repositories stay applied; re-run completes them |
| Verify | ruleset not active, not applying to `main`, bypassed, checks differ, or protection weaker | rules endpoint, ruleset read, protection compare | keep classic protection; fail | protected twice (ruleset plus classic), which is safe |
| Classic removal | protection changed after verify | step-6 re-read | `BaselineChanged`, keep classic | protected twice |
| Classic removal | changed between the step-6 read and the delete | not detectable | — | accepted residual window (D8) |
| Classic removal | already gone | "Branch not protected" | treat as done | nothing |
| Initial commit | contents API fails | status code | stop before planning that repository | no branch; re-run retries |
| Initial commit | another writer created `main` first | create-only write / re-read | `BaselineChanged`, refresh required | no ruleset; their commit |
| Ruleset binding | the `Main` ruleset was deleted or recreated on GitHub | converge check | `BindingLost`; `adopt:rebind`, then `adopt:apply` | protection unchanged on GitHub |
| Transfer | source id differs from the entry, or the name redirects | id and `full_name` compare | `IdentityMismatch`, no request | phase file `snapshot` at most |
| Transfer | destination name cannot be proven vacant | vacancy proof | `VacancyUnproven` or `TargetNameTaken`, no request | phase `snapshot` |
| Transfer | unaccepted risk category in the snapshot | snapshot | `TransferRisk`, no request | phase `snapshot` (re-taken next run) |
| Transfer | no operator at a terminal | TTY check | `ConfirmationRequired`, no request | phase `snapshot` |
| Transfer | crash or timeout after the request | phase `requested` | re-run polls by id, never reports success without the compare | phase `requested` |
| Transfer | something lost on transfer | post-transfer compare | `TransferLoss`, exit non-zero; every re-run compares again | phase `loss`; the snapshot says what to restore |
| Run lock | held by a live run | lock file and process check | `RunLocked`, retryable | nothing |
| Run lock | left by a dead run on this host | process check | replace it under `run.lock.reclaim` and log the old holder; a run that loses the race exits `RunLocked` | nothing |
| Run lock | unreadable | parse | `RunLocked`; delete it if no run is active | nothing |
| State host | the state is older than, or other than, the one the last run left | serial and lineage against `host.json` | `StateRolledBack`; restore the state from Dropbox version history | nothing |
| Run lock | left by another host | host field | `RunLocked` naming the host; recovery is `adopt:takeover` | nothing |
| State host | run on another host or in a linked worktree | `.adoption/host.json`, `git rev-parse` | `WrongHost`, `NotPrimaryCheckout` | nothing |
| State host | Dropbox conflicted copy of the state or `.adoption/` | file names | `ConflictedCopy`; the owner resolves by hand | nothing |
| Checks | a carried-over check is no longer produced | check observation | report `NotObserved` or `ObservedOtherApp` | merges to that `main` block until the check is fixed or removed from YAML and record |

No failure lowers a `main`'s protection, apart from listed reductions and the residual
window:
- before Apply step 4 nothing writes branch rules;
- step 4's guard refuses weaker protection;
- the ruleset is applied before classic protection is touched;
- classic protection is removed only for a repository that verified in the same run and
  whose protection was unchanged at the last read.

## Concurrency and ordering

- **One writer.** Only the state host's primary checkout changes state (D10). There:
  - `adopt:prepare`, `adopt:apply`, `adopt:rebind`, `transfer:prepare`, `transfer`,
    `check:adoption`, `new-repository` and `new-project` hold `.adoption/run.lock` from
    start to finish;
  - a second run exits `RunLocked`;
  - the OpenTofu state lock still guards each tofu call, and OpenTofu refuses a saved plan
    made stale by anything else.

  `new-repository` and `new-project` also refuse while any adoption record is not
  `complete` (`AdoptionPending`). Agents in linked worktrees are refused before they
  start.
- **Workstation loss (D10).** `adopt:takeover --from <host>`, run by the operator at a
  terminal on the new host:
  - refuses while any Dropbox conflicted copy of the state or of `.adoption/` exists;
  - refuses while a run on this host still holds the lock;
  - prints the state's serial and lineage and the lock's holder, and requires the operator
    to type the old host's name;
  - moves the old lock and `host.json` to `.adoption/quarantine/`;
  - writes `host.json` for this host.

  The next run then rebuilds where things stand from GitHub:
  - progress files are re-checked against `tofu state list`;
  - transfer phase files resume as in Transfer.

  The old host, if it comes back, is refused by `WrongHost`.
- **Transfer before adoption under AbsoluteZeroDev.** Enforced by two refusals, both inside
  the run lock:
  - prepare refuses a name not readable under the owner;
  - transfer refuses a name in state.
- **State changes come only from `origin/main`.** `adopt:apply` refuses any other checkout.
  Plain plans never see a pending adoption, so state never holds an address `main` does not
  declare.
- **Within a repository:** snapshot → YAML and record → merge → re-read → (initial commit)
  → import and apply → verify → re-read → remove classic. A re-run detects each step's
  completion from the progress file, state and GitHub.
- **Others pushing to `main` during adoption** are unaffected: protection never drops.
  Others changing protection during adoption are caught by the re-reads, except in the
  residual window.

## Alternatives considered

| Decision | Chosen | Rejected | Why rejected |
|---|---|---|---|
| Approach | adopt in place, one state, two static owners | per-owner state; organization rulesets | see Approach |
| Owner in config | one module call per owner, static provider aliases | provider `for_each` over a list of owners (OpenTofu ≥ 1.9) | removing an owner from the list while it has resources fails, and every existing address moves; two owners do not need it |
| Provider owner proof | refuse provider environment variables, a canary repository with no cross-owner redirect, and import ids in the plan | trust `owner =` | provider 6.13.0 lets the environment override it; a name lookup follows redirects (pass-2 F1) |
| Existing addresses | keep `module.repository[...]` for The-Running-Dev; add a new module call for AbsoluteZeroDev | one module keyed `<owner>/<name>` with `moved` blocks | 4 moves for no behaviour change, and a `moved` block cannot change a resource's provider |
| Import mechanism | `import` blocks for the names `adopt:apply` passes in `var.adopt`; local progress files gate the module maps | blocks for every record, always present | a plain apply consumes them without the initial commit, the re-read or verification (pass-2 F7) |
| Protection at cutover | keep effective protection, standard as floor, listed reductions (D8) | pure standard | lowers strict checks on 6 repositories and widens merge methods on 10 (pass-2 F2) |
| Stale review | re-read before the plan and before the delete | trust the merged record | a check added during review would be dropped (pass-2 F3) |
| Classic protection | removed by a direct API call after verify | import as `github_branch_protection` then delete via plan | the plan guard rightly refuses deletes; a delete exception for one resource type weakens it |
| Check source when both exist | union, conflicts refused | ruleset only; classic only; pinned wins | a single source can drop a check; picking a pin silently changes which app satisfies the gate |
| Verification | one definition: managed ruleset equals YAML; effective rules for `main` include it; others retained and reported | rules for `main` equal YAML exactly | fails every repository with a retained rule (pass-2 F16) |
| Identity | GitHub repository id and exact `full_name` | name | a different repository can hold the name, and names redirect after transfer |
| Transfer authority | entry with source id on `origin/main` plus a terminal confirmation (D9) | merge alone; required review | merge does not prove review (pass-2 F17); a required review cannot be given by the owner's own account |
| Transfer resume | durable phase file; compare on every resume after the request | stop when found at the target | hides a loss after a timeout or a crash (pass-2 F5) |
| Vacant destination | 404 plus admin listing plus count cross-check | 404 alone | a 404 also means "hidden" (pass-2 F12) |
| Branch existence | branch list and `main` ref, apart from the default branch name | default branch name | GitHub reports `main` for an empty repository (pass-2 F4) |
| Output key | name (unique across owners), with `owner` added | `<owner>/<name>` | breaks `new-repository`, which reads the output by name |
| Branchless repository | initial `README.md` commit, then the normal path | wait for a first push; exclude | waiting blocks S3 on the owner; excluding changes the definition of done |
| State operator | one declared state host, takeover by the operator (D10) | any host; a remote backend | any host splits the state through Dropbox; a remote backend reverses PR #73 |

## Repositories created after adoption (D21, D22)

Added 2026-12-14 for contract U2 and U7. Premises confirmed by the owner (D21), and the
approach chosen (D22).

**Premises (D21).**
1. No repository has been created by `new-repository` or `new-project` since adoption
   began, so nothing in `config/adoptions.json` moves.
2. `preexisting` stays frozen at the four; I8 and "never grows" hold.
3. A repository made by hand, or a YAML added without the scripts, is still `Undefined` or
   `RecordMissing`. Only one the scripts created, with its recorded id, is clean.
4. The owner choice reaches every owner-dependent step: the YAML folder, the guarded module
   address, the bootstrap enforcement, the push remote and the nuget policy owner. Leaving
   it out means The-Running-Dev, so `/setup-project` and `--capabilities` callers see no
   change.
5. A private repository under The-Running-Dev is refused before anything is created: the
   Free plan answers 403 for its `Main` ruleset.
6. The created repository's adoption record reaches `main` in the same pull request as its
   YAML. AgentKit's `/setup-project` needs a matching change.

**Approach (D22).** A repository the scripts create gets a full adoption record, written
by `new-repository` in the same run, and a `complete` progress file. From then on it is an
adopted repository in every respect: `checkAdoption` checks its id, binding, checks and
protection like any other, and `adopt:rebind` then `adopt:apply` recover a lost `Main`
(D20). The record says what was created, not what was found: no reductions, no pins, and
`initialise_main` false. `checks` holds the YAML's required checks, so `ChecksDropped`
guards them as it does for adopted repositories.

**Data model.**
- `RepositoryOptions` gains `owner: Owner`, defaulting to `defaultOwner` (The-Running-Dev).
- The new record:
  - `owner` and `name` as created;
  - `id` from GitHub after the creation apply;
  - `main_ruleset_id` from the state's `repositories` output;
  - `previous_ruleset_ids: []`, `pins: {}`, `reductions: []`, `initialise_main: false`;
  - `checks`: the `--required-check` values as `RequiredCheck`s.
- Progress `.adoption/progress/<owner>/<name>.json` at `complete`, with the state serial
  after the creation apply.
- No snapshot is written. `checkAdoption` already compares against an empty baseline when
  there is none. `adopt:rebind` takes one when none exists, so the `adopt:apply` that
  follows it has a baseline to compare against.
- `capabilities` gains `owners`, the owners `--owner` accepts, so a caller can tell an
  owner-aware checkout from an older one.

**Module boundaries.** No new module.
- `new-repository` owns the record write. It already holds the run lock and imports
  `assertNoAdoptionPending` from the adopt script; it now also imports `writeProgress`,
  exported for it, and `readAdoptions` / `writeAdoptions` from `scripts/lib/owners.ts`.
  `check-adoption` already imports from the adopt script the same way.
- The plan guard takes the owner and builds addresses with `moduleAddress`, for the
  repository, its ruleset and the release environment alike.
- `new-project` passes `owner` through and checks the visibility early.
- The root config, the repository module and `check-adoption` are unchanged.

**Control flow** (`new-repository`; `new-project` scaffolds first, then runs steps 2–9
under its own lock).
1. Parse `--owner`; refuse `--visibility private` with The-Running-Dev (`PlanForbidden`).
   `new-project` does this before it scaffolds anything.
2. Take the run lock; refuse while any adoption is pending (`AdoptionPending`).
3. Refuse a name that is known already, even with `--force`:
   - `Managed` when it is `preexisting`, has an adoption record under any owner, or has a
     YAML under the other owner;
   - `Excluded` when it is in the exclusion list.

   A YAML under the same owner still needs `--force`, as today.
4. Write `repositories/<owner>/<name>.yaml`, plan, and check the saved plan with
   `assertNonDestructivePlan` and the owner-aware `assertTargetScopedPlan`. Plan-only puts
   the YAML back and stops here.
5. Apply the creation plan (with `--path`, the ruleset is disabled).
6. Read the repository from GitHub under `<owner>`; its `full_name` must be
   `<owner>/<name>` (`IdentityMismatch`). Read its `Main` ruleset id from the state's
   output, whose `owner` must be `<owner>`.
7. Write progress `complete`, then append the record. The progress comes first: a progress
   file with no record is harmless, while a record with no progress file stops plain plans
   (`unrecorded`).
8. With `--path`: push `main` to the output's `http_clone_url`, then plan, guard and apply
   the activation.
9. Print the nuget policy for `<owner>` when publishing, and say that the YAML and
   `config/adoptions.json` go into one pull request.

The record and progress come before the push. The repository is in state from step 5, so
until step 7 a stop leaves it unlisted (`RecordMissing`, see Failure modes). After step 7
every plain plan manages it, and a stopped activation shows up in `checkAdoption` instead
of hiding.

**Distribution.**
- In this repository:
  - the README's *Create a repository* and *Create a project* tables gain `--owner`;
  - the adoption page drops its U7 caveat;
  - the recovery page gains the stopped-creation case.
- In AgentKit, outside this repository, `/setup-project`:
  - maps an owner to `--owner`, after checking that `--capabilities` lists it;
  - stages `config/adoptions.json` with the YAML;
  - reads the repository and its rulesets back under that owner.

**Failure modes.**

| Boundary | What fails | Detected by | System does | Left behind |
|---|---|---|---|---|
| Options | private under The-Running-Dev | step 1 | `PlanForbidden` before the lock and before any scaffold | nothing |
| Name | pre-existing, recorded, defined under the other owner, or excluded | step 3 | `Managed` or `Excluded` | nothing |
| Creation apply | partial or failed | tofu exit code | stop with the existing stage message; no record | YAML; whatever the apply made |
| Identity | GitHub or the output names another owner or repository | step 6 | `IdentityMismatch`; no record | YAML and state: `RecordMissing` until `adopt:record` writes the record, once state and GitHub agree (D24) |
| Record write | the run stops between step 5 and step 7 | `checkAdoption` | `RecordMissing`, and `Undefined` for the live repository | YAML and state; `adopt:record` writes the record (D24) |
| Push or activation | `main` not pushed, or the ruleset left disabled | existing stage message; `checkAdoption` | the record stays; `PlanNotEmpty` and `VerifyMismatch` until finished | record, YAML, state; a disabled `Main` |
| Pull request | the YAML and record never reach `main` | the checkout stays modified | `adopt:apply` refuses (`NotOnMain`); `/setup-project` opens the pull request | modified YAML and record on the state host |
| Rebind | a created repository has no snapshot | rebind | takes one from GitHub before it writes progress `applying` | a snapshot |

**Concurrency and ordering.**
- Writing the record adds no new writer. `new-repository` and `new-project` already hold
  the run lock and refuse while an adoption is pending, so no `adopt:prepare`,
  `adopt:apply` or `adopt:rebind` runs alongside the record write.
- Until its pull request merges, the record exists only in the state host's working copy:
  - `adopt:apply` refuses that checkout (`NotOnMain`);
  - a second `new-repository` may append a second record, and both go into that pull
    request.
- On any host other than the state host, the record has no progress file, so the
  repository drops out of the plan there, exactly as adopted repositories do (I15).

**Alternatives considered.**

| Decision | Chosen | Rejected | Why rejected |
|---|---|---|---|
| How a created repository is listed | a full adoption record plus progress `complete` (D22) | a third `created: [{owner, name, id}]` list | a second identity path in `checkAdoption`, and no `adopt:rebind` for a lost `Main` |
| | | grow `preexisting` | breaks "never grows" and I8's fixed set; carries no id |
| | | derive from state: a YAML in state and in no list counts as created | a hand-written YAML plus an apply would also come out clean (premise 3); no id is recorded |
| When the record is written | after the creation apply, before the push | after the whole run | a stopped activation would leave the repository unlisted instead of reported |
| | | before the apply | the id is unknown, and a record without progress hides the repository from the creation plan |
| Owner default | The-Running-Dev | required `--owner` | breaks `/setup-project` and every documented command |
| Private under The-Running-Dev | refused up front | created, with the ruleset failing | leaves a repository with no `Main` and a failed apply |
| Snapshot for a created repository | taken by `adopt:rebind` when missing | written by `new-repository` | a run that stops before its end leaves none anyway, and one taken at creation goes stale long before a rebind needs it |

**Open questions.** None for the owner. U8, a creation stopped between steps 5 and 7, is
designed in A creation stopped before its record (D24, D25).

## A creation stopped before its record (D24, D25)

Added 2026-12-15 for contract U8. Premises confirmed by the owner (D24), and the approach
chosen (D25).

**Premises (D24).**
1. The repair covers one case only: a YAML under `repositories/<owner>/` whose repository
   the state holds at `moduleAddress(owner, name)`, with no adoption record. A repository
   missing from the state is refused: one made by hand, or a YAML never applied, stays
   `Undefined` / `RecordMissing`, so D21's premise 3 holds. So is one whose `Main` ruleset
   the state does not hold: its creation apply did not finish (D26).
2. Identity is proved, not assumed:
   - GitHub's `full_name` is `<owner>/<name>`;
   - GitHub's id equals the `repo_id` the state holds;
   - the state's `repositories` output gives the name the same owner.

   Anything else is `IdentityMismatch`, and nothing is written. That includes the run that
   stopped because of `IdentityMismatch`.
3. It writes local files only: progress `complete`, then the record, in `new-repository`'s
   order. It never plans, applies, pushes or writes to GitHub. A `--path` run that also
   stopped before its push or activation is finished separately; once the record exists,
   `checkAdoption` reports it (`PlanNotEmpty`, `VerifyMismatch`) instead of hiding it.
4. The record's `checks` are the YAML's required checks, since the run's
   `--required-check` values are gone. Everything else is what `new-repository` writes:
   `previous_ruleset_ids: []`, `pins: {}`, `reductions: []`, `initialise_main: false`.
5. It holds the run lock on the state host and refuses while any adoption is pending. Its
   record reaches `main` in a pull request with the YAML, like any creation record.
6. Strict, not clever. It reconciles one named repository per run, and it refuses a
   pre-existing, excluded or already-recorded name, or a progress file in any phase but
   `complete`.

   A `complete` progress file is accepted and rewritten, because `new-repository` writes
   progress before the record: a run stopped between the two leaves exactly that, and
   refusing it would leave the gap U8 exists to close.

**Approach (D25).** A separate command, `adopt:record`, run as
`npm run adopt:record -- --owner <owner> --name <name>`. It reuses `new-repository`'s
identity read and record write. That code moves into one shared function, so a creation
and a repair cannot write different records. `new-repository`'s stop message for "the
adoption record was not written" names the command, with its owner and name filled in.

**Data model.**
- No new persisted file and no schema change. The record and progress are exactly those of
  D22, except that `checks` come from the YAML (premise 4).
- `RecordOptions`: `owner: Owner` and `name: string`, both required. A repair names its
  target; there is no default owner.
- In memory only:
  - the state's `repo_id` at `moduleAddress(owner, name)`'s `github_repository.this`, and
    the `ruleset_id` at its `github_repository_ruleset.main`, read with `tofu show -json`;
  - the `repositories` output entry for `name`;
  - GitHub's repository read under `<owner>/<name>`.

**Module boundaries.**
- A new command script, `adopt:record`, owns the repair: its refusals, its identity proof,
  and its run lock.
- The record write moves out of `new-repository` into one exported function,
  `writeCreatedRecord`, which writes progress `complete` and then appends the record in
  name order. `new-repository` and `adopt:record` both call it. It lives with the record
  repair, and `new-repository` imports it.
- Dependencies: `new-repository` → `adopt:record` → the adopt script (`writeProgress`,
  `assertNoAdoptionPending`) → the libraries (`owners`, `github`, `yaml`, `run-lock`). The
  adopt script imports neither, so the graph stays acyclic.
- `check-adoption`, the plan guard, the root config and the repository module are
  unchanged.

**Control flow** (`adopt:record`).
1. Parse `--owner` and `--name`; both are required. Check the name.
2. Take the run lock (state host, primary checkout); refuse while any adoption is pending
   (`AdoptionPending`).
3. Refuse from the files alone, before any OpenTofu or GitHub call. Names are compared
   case-insensitively, as `new-repository` compares them:
   - `Managed`: the name is pre-existing, already has an adoption record under any owner,
     or has a YAML under the other owner;
   - `Excluded`: the name is in the exclusion list;
   - `NotCreated`: there is no `repositories/<owner>/<name>.yaml`, or the progress file is
     in a phase other than `complete`.
4. Read the state: `tofu init`, then `tofu show -json` for the `repo_id` and the `Main`
   `ruleset_id` at `moduleAddress(owner, name)` (either missing: `NotCreated`), and
   `tofu output -json repositories` (an entry naming another owner, or none:
   `IdentityMismatch`).
5. Read the repository from GitHub under `<owner>/<name>`: `full_name` must match, and its
   id must equal the state's `repo_id` (`IdentityMismatch`).
6. Read the YAML's required checks.
7. `writeCreatedRecord`: progress `complete` with the current state serial, then the
   record, with `main_ruleset_id` from the state's ruleset.
8. Print what is left: commit the YAML and `config/adoptions.json` in one pull request,
   then run `check:adoption`, and finish a stopped push or activation if it reports one.

**Distribution.** It ships inside this repository, like the other `adopt:*` commands.
- `package.json` gains the `adopt:record` script.
- The README's adoption commands and the docs site's command list gain it.
- The recovery page's *A creation stopped before its record* section replaces its hand
  steps with the command, and keeps the push and activation step.
- Nothing changes in AgentKit: `/setup-project` reports `new-repository`'s stop message,
  which now names the command.

**Failure modes.**

| Boundary | What fails | Detected by | System does | Left behind |
|---|---|---|---|---|
| Name | pre-existing, excluded, recorded, or defined under the other owner | step 3 | `Managed` or `Excluded` | nothing |
| Not a stopped creation | no YAML; progress in another phase; no repository in the state | steps 3–4 | `NotCreated`; the operator follows `Undefined` / `RecordMissing` guidance instead | nothing |
| Unfinished apply | the state holds the repository but no `Main` ruleset | step 4 | `NotCreated`; the operator applies a saved plan that creates it, then re-runs (D26) | nothing |
| Identity | the output names another owner; `full_name` or id differs from the state | steps 4–5 | `IdentityMismatch`, reporting both values | nothing; reconciled by hand |
| GitHub | token, rate limit, other API failure | `github.ts` | `NoToken`, `RateLimited`, `ApiFailed`; re-run | nothing |
| OpenTofu | `init`, `show` or `output` fails | exit code | stop with OpenTofu's message; re-run | nothing |
| Record write | the run stops between progress and record | the next `check:adoption` | `RecordMissing` again; re-running `adopt:record` accepts the `complete` progress (premise 6) | progress `complete`, no record |
| Pull request | the record never reaches `main` | the checkout stays modified | `adopt:apply` refuses it (`NotOnMain`) as for any creation | modified record on the state host |

**Concurrency and ordering.**
- One writer. `adopt:record` holds the run lock and refuses while an adoption is pending,
  so no `new-repository`, `new-project` or `adopt:*` run writes alongside it.
- It only reads the state: `tofu show` and `tofu output` take no state lock, and no apply
  runs. A concurrent `tofu apply` outside the scripts is what the run lock and I11 already
  exclude.
- Progress before record, as in D22: a stop between them leaves a harmless `complete`
  progress file, which a re-run accepts.

**Alternatives considered.**

| Decision | Chosen | Rejected | Why rejected |
|---|---|---|---|
| Where the repair lives (D25) | a separate `adopt:record` command | `new-repository --resume` | resuming naturally continues to the push and activation (premise 3), and adds a third mode to `new-repository` and `new-project` |
| | | `check:adoption --fix` | makes a read-only check that runs in CI write files, and repairs every `RecordMissing` at once instead of one named repository |
| Identity proof | GitHub's id equal to the state's `repo_id` | GitHub's read alone, as `new-repository` does | right after its own apply `new-repository` knows the state is its own; a repair runs later, when a renamed or recreated repository could answer under the name |
| Checks | the YAML's required checks | refuse unless `--required-check` repeats them | the operator would have to remember what a stopped run was given; the YAML is what that run wrote from them |
| Owner | required `--owner` | default The-Running-Dev | a repair names its target; a default could reconcile the wrong owner's name |
| Progress `complete` with no record | accepted and rewritten | refused | it is exactly what a stop between progress and record leaves; refusing it keeps the gap open |
| Record write | one shared `writeCreatedRecord` | a copy in each command | two copies could drift into two record shapes |

**Open questions.** None for the owner.

## Open questions

1. *Settled (pass-1 F8 ruling):* description, homepage and topics are copied, for private
   repositories too.
2. *Settled (pass-1 F12 ruling):* every check is kept; the check observation reports
   producers, advisory only.
3. *Settled (pass-1 F14 ruling):* SubZeroDev.Presentation gets an initial `README.md`
   commit on `main`, then is adopted like the others.
4. *Settled (D21, D22):* `new-repository` and `new-project` take `--owner`, defaulting to
   The-Running-Dev; see Repositories created after adoption.
5. *Settled (pass-1 F16 ruling):* snapshots live in the git-ignored `.adoption/` folder of
   this checkout, backed up with the state.
6. *Settled (D11):* effective protection is kept, and the standard is a floor. The residual
   window is accepted.
7. *Settled (D12):* a merge to `main` approves an adoption; a transfer also needs the
   operator at a terminal, typing the source id.
8. *Settled (D13):* one declared state host, with takeover by the operator at a terminal.
## Actions artifact policy

The governance repository owns one versioned policy for both owners, with
identity-bound distribution and permitted overrides. The shared templates own
resolution, artifact uploads and disposable handoff cleanup. Additional
repositories and local overrides use the same schema. See the
[artifact policy contract](20-contract.md#actions-artifact-policy).
