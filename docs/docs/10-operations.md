---
title: Day-to-day operations
description: Changing, importing, archiving and checking managed repositories with plain tofu commands.
---

# Day-to-day operations

Anything other than creating a repository is a plain OpenTofu workflow. Each section below assumes that both credentials are set:

```bash
export TF_VAR_state_passphrase='<your passphrase>'
export GITHUB_TOKEN="$(gh auth token)"
```

Make configuration changes on a branch and merge them through a pull request, like any other change to this repository. Apply after the pull request merges, so `main` always matches what is on GitHub.

## Change a repository

Edit `repositories/<owner>/<name>.yaml`; the keys are described in [Repository definitions](04-repository-definitions.md). Then save a plan, read it, and apply exactly that plan:

```bash
tofu plan -out=change.tfplan
tofu apply change.tfplan
```

The saved plan is encrypted with the same passphrase as the state.

## Change the standard

Edit `modules/repository/main.tf`. The next apply brings every repository of both owners into line with it. See [The repository standard](03-repository-standard.md#changing-the-standard).

## Check for drift

```bash
tofu plan
```

A plan with no changes means GitHub matches the definitions. Any change it shows was made outside this configuration, for example by hand in the GitHub UI. The next apply reverts it, unless the definition is updated to keep it.

## Bring an existing repository under management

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

**Apply, after the pull request merges.** Run `npm run adopt:apply` on the state host, from a clean checkout of `origin/main`. For each pending record it:

1. checks that GitHub still matches the snapshot;
2. imports the repository and its `Main` ruleset, or creates the ruleset;
3. verifies that GitHub applies `Main` to `main`;
4. removes classic branch protection, and only after that.

A repository with no commits gets a first commit on `main`. When `Main` does not verify, classic protection stays and the command fails. A stopped run picks up where it stopped. Until then a plain `tofu plan` refuses to run, and `new-repository.ts` and `new-project.ts` refuse with `AdoptionPending` until every adoption is complete.

**Rebind.** When someone recreates an adopted repository's `Main` ruleset, `npm run adopt:rebind -- --owner <owner> --name <name>` points the record at the new ruleset on a branch, and the next `adopt:apply` imports it.

**State host.** Only the host named in `.adoption/host.json` runs the adopt commands, `new-repository.ts` and `new-project.ts`, one at a time under `.adoption/run.lock`. After losing that host, run `npm run adopt:takeover -- --from <old host>` at a terminal on the new one (`--from none` the first time). It moves the old lock and host file to `.adoption/quarantine/`. If a run reports `StateRolledBack`, or a plan names a record with no `.adoption/progress` file, restore `terraform.tfstate` or that file from Dropbox version history before going on.

## Move a repository to AbsoluteZeroDev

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

## Archive a repository

Delete its definition and apply:

```bash
git rm repositories/The-Running-Dev/SubZeroDev.Old.yaml
tofu plan -out=archive.tfplan
tofu apply archive.tfplan
```

The plan shows both resources being destroyed. Because of `archive_on_destroy`, the repository is archived on GitHub, not deleted. The ruleset is removed. The repository is then read-only and no longer managed here.

## Stop managing a repository without archiving it

Remove it from the state first, then delete its definition. For an AbsoluteZeroDev repository the address is `module.organization_repository["<name>"]`:

```bash
tofu state rm 'module.repository["SubZeroDev.Thing"]'
git rm repositories/The-Running-Dev/SubZeroDev.Thing.yaml
```

The repository and its ruleset stay on GitHub exactly as they are.

## Finish a stopped publish

If `new-repository.ts --path` stopped after pushing `main` but before activating the ruleset, a normal plan and apply finishes the job. Without the bootstrap variable, the plan updates the ruleset's enforcement to `active`. See [Plan guards](08-plan-guards.md#when-it-stops).
