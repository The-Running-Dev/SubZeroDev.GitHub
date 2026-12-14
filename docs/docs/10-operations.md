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

`npm run check:adoption` checks more than the plan: every `SubZeroDev.*` repository of both owners is managed or excluded, each `Main` ruleset is still the one in the state, and each excluded repository is as it was. See [Check that adoption is complete](14-adoption-and-transfer.md#check-that-adoption-is-complete).

## Bring an existing repository under management

Adopt it with the commands in [Adoption and transfer](14-adoption-and-transfer.md), never with a hand-run `tofu import`. Three things hold for every adoption:

- **Apply after the pull request.** `adopt:prepare` runs on a branch and its pull request is reviewed like any other. After it merges, run `npm run adopt:apply` on the state host. Nothing is imported until then.
- **Transfers need the operator.** `npm run transfer` asks the operator to type the repository id, so it runs only at a terminal, never from CI or a script.
- **Plain `tofu apply` never adopts.** A plain plan leaves out every definition whose adoption record is not complete, and it has no `import` blocks of its own. Only `adopt:apply` passes `var.adopt`.

After any adoption, transfer or rebind, `npm run check:adoption` on the state host confirms that everything is still managed as recorded; see [Check that adoption is complete](14-adoption-and-transfer.md#check-that-adoption-is-complete).

## Move a repository to AbsoluteZeroDev

A private repository of The-Running-Dev moves to the organization, where rulesets work on private repositories, with `transfer:prepare` and `transfer`. See [Transfer a repository](14-adoption-and-transfer.md#transfer-a-repository).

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
