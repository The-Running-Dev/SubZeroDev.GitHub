---
title: Adoption and transfer
description: Bringing existing repositories of both owners under management, moving private ones to AbsoluteZeroDev, and checking that adoption is complete.
---

# Adoption and transfer

Every `SubZeroDev.*` repository of The-Running-Dev and AbsoluteZeroDev is in one of three sets: managed from the start (`preexisting`), adopted, or excluded. Six commands move a repository between those states, and every one of them leaves a file under `config/` that a pull request reviews:

| Command | Where it runs | What it does |
|---|---|---|
| `npm run adopt:prepare` | a branch | reads a repository and writes its YAML and adoption record |
| `npm run adopt:apply` | the state host, on `main` | imports every prepared repository and verifies `Main` |
| `npm run adopt:rebind` | a branch | points a record at a recreated `Main` ruleset |
| `npm run transfer:prepare` | a branch | writes a repository's entry in the transfer list |
| `npm run transfer` | a terminal on the state host | moves a listed repository to AbsoluteZeroDev |
| `npm run check:adoption` | the state host | reports anything not managed as recorded |

Each needs `GITHUB_TOKEN` (`export GITHUB_TOKEN="$(gh auth token)"`); all but `transfer:prepare` also need `TF_VAR_state_passphrase`. The design is in `design/10-design.md`.

## The lists

- **`config/adoptions.json`** holds `preexisting`, the names of the The-Running-Dev repositories that were managed before adoption existed, and `adoptions`, one record per adopted repository. A record holds the repository's `owner`, `name` and GitHub `id`; its `Main` ruleset id (`main_ruleset_id`) and any it replaced (`previous_ruleset_ids`); the required `checks` it kept and the app each is pinned to (`pins`); the `reductions` its pull request accepted; and whether `adopt:apply` must give it a first commit (`initialise_main`).
- **`config/adoption-exclusions.json`** lists repositories that are never adopted, each with its `id` and a `baseline`: its settings, its rulesets, the rules GitHub applies to `main`, and its classic branch protection, as read when it was excluded. A part GitHub refuses to show on the current plan is recorded as `unavailable`. No command writes to an excluded repository.
- **`config/transfers.json`** lists the repositories approved to move to AbsoluteZeroDev, each with its `source_id`, `from`, `to`, the categories of loss it `accept`s and any `accepted_losses`.

Progress, snapshots, transfer records and the run lock live in `.adoption/` on the state host and are never committed.

## Adopt a repository

`scripts/adopt-repository.ts` adopts a repository in two steps, so that a reviewed pull request sits between reading GitHub and changing it. Do not run `tofu import` by hand. The design is in `design/10-design.md`.

**Prepare, on a branch.** Needs `GITHUB_TOKEN` with admin rights and `TF_VAR_state_passphrase`. For AbsoluteZeroDev the token's user must be an active admin of the organization:

```bash
npm run adopt:prepare -- --owner The-Running-Dev --name SubZeroDev.Thing
npm run adopt:prepare -- --owner AbsoluteZeroDev --name SubZeroDev.Infra
```

It refuses a repository it cannot adopt as it is: one already managed, under either owner, excluded in `config/adoption-exclusions.json`, without admin rights, or with a default branch other than `main`. For each name it writes:

- `repositories/<owner>/<name>.yaml`, with the checks and any protection stricter than the standard;
- the record in `config/adoptions.json`, with the repository id and its `Main` ruleset id;
- a snapshot under `.adoption/snapshots/`, never committed.

It then plans the adoption and refuses a plan that deletes, moves or reaches outside the adoption. It also refuses one that leaves `main` less protected than before. Options:

- `--reduce <field>=<value>:<reason>` accepts a named weakening, such as `--reduce required_approving_review_count=0:solo owner`.
- `--pin <check>=<app id>|any` settles a required check that two sources pin to different apps.
- `--refresh` rewrites the definition, record and snapshot of a repository already prepared but not yet applied.

**Apply, after the pull request merges.** Run `npm run adopt:apply` on the state host, from a clean checkout of `origin/main`. To act on one repository only, add `-- --owner <owner> --name <name>`: every other record is left as it is, and the run refuses with `AdoptionPending` while another repository's apply is stopped part way. For each pending record it:

1. checks that GitHub still matches the snapshot;
2. imports the repository and its `Main` ruleset, or creates the ruleset;
3. verifies that GitHub applies `Main` to `main`;
4. removes classic branch protection, and only after that.

A repository with no commits gets a first commit on `main`. When `Main` does not verify, classic protection stays and the command fails. A stopped run picks up where it stopped. Until then a plain `tofu plan` refuses to run, and `new-repository.ts` and `new-project.ts` refuse with `AdoptionPending` until every adoption is complete.

**Rebind.** When someone deletes or recreates an adopted repository's `Main` ruleset, `npm run adopt:rebind -- --owner <owner> --name <name>` on a branch drops the deleted ruleset from the state and points the record at the new one, or at none. After the merge, the next `adopt:apply` imports the new ruleset or creates one.

Only the state host runs these commands; see [Recovery](15-recovery.md) when it is lost.

## Transfer a repository

`scripts/transfer-repository.ts` moves a private repository from The-Running-Dev to the organization, where rulesets work on private repositories. Only the source id identifies the repository, and nothing is sent until the operator confirms at a terminal. The design is in `design/10-design.md`.

**Prepare, on a branch.** Read-only on GitHub. Needs `GITHUB_TOKEN` with the `read:packages` scope (`gh auth refresh -s read:packages`):

```bash
npm run transfer:prepare -- --from The-Running-Dev --to AbsoluteZeroDev --name SubZeroDev.Thing
```

It writes each repository's entry in `config/transfers.json`: its `source_id`, `from`, `to` and an empty `accept` list. An entry keeps what it already accepts. Merge the file through a pull request: `transfer` reads approval only from `origin/main`.

**Transfer, at a terminal on the state host.** Needs `TF_VAR_state_passphrase` too:

```bash
npm run transfer -- --name SubZeroDev.Thing
```

For each name it:

1. refuses one not on the merged list (`NotApproved`, `NotListed`), one already managed (`Managed`), or one whose source now has another id (`IdentityMismatch`);
2. proves the name is free under the destination: a 404, an active admin token, a full listing without the name, and repository counts that match the listing (`TargetNameTaken`, `VacancyUnproven`);
3. records a snapshot in `.adoption/transfers/<name>.json`: collaborators, invitations, open issues and pull requests, environments, secret and variable names, deploy keys, webhooks, Pages, packages and OIDC workflows;
4. refuses a repository that would lose outside collaborators, non-member assignees, packages or OIDC trust, unless its entry's `accept` lists that category (`TransferRisk`);
5. asks the operator to type the source id, sends the request, and waits for the repository to arrive;
6. compares the moved repository with the snapshot. Anything missing or changed stops it at phase `loss` (`TransferLoss`) until it is restored, or listed word for word in the entry's `accepted_losses` through a merged pull request.

A stopped run picks up where it stopped and never sends a second request while one is pending. Then adopt the repository under AbsoluteZeroDev as above.

## Check that adoption is complete

```bash
npm run check:adoption
```

It only reads: it holds the run lock, runs `tofu plan` with nothing to adopt, and reads GitHub. It prints a JSON report and exits 0 when the report has no findings. Otherwise it exits `AdoptionDrift` and names the finding kinds:

| Finding | Meaning |
|---|---|
| `PlanNotEmpty` | the plan changes resources or outputs |
| `CanaryFailed` | an owner's provider resolves its canary repository to the wrong owner |
| `Undefined` | an unarchived `SubZeroDev.*` repository is in no list |
| `Uncategorised` | a name is in more than one of `preexisting`, `adoptions` and the exclusions |
| `PreexistingIncomplete` | a `preexisting` repository has no YAML or is not in the state |
| `RecordIncomplete` | an adoption record has no YAML, no state, or progress that is not `complete` |
| `RecordMissing` | a YAML outside `preexisting` has no adoption record |
| `IdentityMismatch` | a repository's GitHub id differs from the recorded one |
| `BindingLost` | the live `Main` ruleset is not the one in the state, or the record names another |
| `ClassicProtectionLeft` | an adopted repository still has classic protection on `main` |
| `VerifyMismatch` | `Main` no longer matches the definition, or the repository is gone |
| `ChecksDropped` | a check the adoption kept is no longer in the YAML |
| `ExcludedChanged` | an excluded repository differs from its baseline; each field is named with both values |

The report also lists, for each repository with required checks, whether its recent pull requests ran them. A repository that no list covers shows up as `Undefined`: adopt it or exclude it. A repository created by `new-repository.ts` or `new-project.ts`, under either owner, gets a full adoption record with progress `complete` when it is created, so the check covers it like an adopted one. A creation that stopped before its record is described in [Recovery](15-recovery.md#a-creation-stopped-before-its-record). [Recovery](15-recovery.md) covers `BindingLost` and the state host.
