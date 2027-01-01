---
title: Create a repository
description: Reference for scripts/new-repository.ts, which writes a definition, plans and applies it, and can publish an existing folder.
---

# Create a repository

`scripts/new-repository.ts` adds one repository to the configuration, under The-Running-Dev or, with `--owner AbsoluteZeroDev`, under the organization. It writes `repositories/<owner>/<name>.yaml`, plans the whole configuration, checks the plan, and applies it. [`new-project.ts`](05-new-project.md) calls it to publish a new scaffold; use it on its own for a repository without a scaffold, or for a project that already exists locally.

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --description 'Does a thing' --topics typescript,tooling
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--name` | Required | Repository name. Letters, digits, `.`, `_` and `-` only. |
| `--owner` | `The-Running-Dev` | `The-Running-Dev` or `AbsoluteZeroDev`, case-insensitive. Any other value is refused with `InvalidOption`. |
| `--description` | Empty | Repository description. |
| `--visibility` | `public` | `public` or `private`. Private needs `--owner AbsoluteZeroDev`. |
| `--topics` | None | Topics, lowercased. Repeat the option or separate values with commas. |
| `--required-check` | None | `context` or `context@integration_id`. Repeatable. |
| `--path` | None | An existing local repository whose `main` branch becomes the initial history. |
| `--publish` | Off | Add the `release` environment, and print the publishing steps to do by hand. See [Publish to nuget.org](#publish-to-nugetorg) and [Publish to npm](#publish-to-npm). |
| `--plan-only` | Off | Show the plan and stop. Nothing is applied, and the definition is put back as it was. |
| `--force` | Off | Overwrite an existing definition. It cannot bypass the plan guards. |
| `--target-scoped` | Off | Accepted for callers that pass it. Every plan is target-scoped; see [Plan guards](08-plan-guards.md). |
| `--capabilities` | Off | Print `{"targetScoped":true,"owners":["The-Running-Dev","AbsoluteZeroDev"],"npmPublish":true,"adoptFolder":true,"adoptBranch":true,"adoptApplyTarget":true}` and exit, without doing anything else. |

## Before it plans

A private repository under The-Running-Dev is refused first, with `PlanForbidden`, before the lock and before any file is written: the Free plan cannot enforce its `Main` ruleset. Then the script refuses to start unless:

- it runs in the primary checkout of the state host, the machine named in `.adoption/host.json`;
- no other run holds `.adoption/run.lock`, which it then holds until it ends;
- every adoption in `config/adoptions.json` is complete;
- `TF_VAR_state_passphrase` is set and at least 16 characters long;
- a token is available, from `GITHUB_TOKEN` or else `gh auth token`;
- the name is not a pre-existing repository and has no adoption record, under either owner (`Managed`);
- the name is not in `config/adoption-exclusions.json` (`Excluded`);
- the name is not defined under the other owner (`Managed`, even with `--force`);
- `repositories/<owner>/<name>.yaml` does not exist yet, or `--force` is given;
- with `--path`, the folder exists, has a local `main` branch, and has no `origin` remote.

The token is added to the environment of `tofu` only.

## Create an empty repository

Names are compared with `config/adoptions.json` and the exclusions case-insensitively, as GitHub compares them; a definition under the other owner is found by its exact file name. Without `--path`, the script:

1. writes the definition;
2. runs `tofu init`;
3. saves a plan to `new-repository.tfplan` and reads it back with `tofu show -json`;
4. refuses the plan unless its only changes are this repository's creates; see [Plan guards](08-plan-guards.md);
5. applies that saved plan, so what is applied is exactly what was checked;
6. deletes the plan file, whether or not the apply succeeded;
7. reads the repository back from the `repositories` output and from GitHub under `<owner>`, refusing with `IdentityMismatch` if either names another owner;
8. writes its progress as `complete` under `.adoption/progress/<owner>/`, then its adoption record in `config/adoptions.json`.

The plan guard checks addresses under the owner's module: `module.repository["<name>"]` for The-Running-Dev, `module.organization_repository["<name>"]` for AbsoluteZeroDev. A change under the other module is refused.

GitHub creates the repository with an initial commit (`auto_init` defaults to `true`), and the `Main` ruleset is active from the start.

## Publish an existing folder

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --path ../SubZeroDev.Thing
```

The `Main` ruleset requires a pull request for every change to the default branch, so a history cannot be pushed straight into a protected repository. With `--path` the script works around this in two applies:

1. **Create.** It writes the definition with `auto_init: false` and sets `TF_VAR_bootstrap_repositories` to `["<name>"]`, so the plan creates the repository empty and the ruleset `disabled`. It then plans, checks and applies.
2. **Push.** It records the repository as above, then reads the clone URL from the `repositories` output, adds it as `origin` in the folder, and runs `git push -u origin main`.
3. **Activate.** It plans again without the bootstrap variable, so the only change is the ruleset's enforcement going from `disabled` to `active`, then checks and applies that.

The bootstrap variable lives only in the environment of these `tofu` commands. A later plan you run yourself sees the ruleset as `active`.

## Required status checks

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --required-check 'build / Result@15368'
```

The part before `@` is the check's name as GitHub reports it. The part after `@` is the numeric id of the app that must report it; 15368 is GitHub Actions. Leave out `@id` to accept the check from any app.

## Publish to nuget.org

`--publish` writes `publish: true` into the definition, so the apply also creates the `release` environment with its `main` and `v*` deployment policies; see [Release environment](03-repository-standard.md#release-environment). After the apply, the script prints the trusted publishing policy to add at https://www.nuget.org/account/trustedpublishing, signed in as `therunningdev`:

```text
Repository owner: <owner>
Repository:       <name>
Workflow file:    dotnet.yml
Environment:      release
```

The repository owner is the one the repository was created under. nuget.org has no API for these policies, so this one step stays manual. Nothing is printed with `--plan-only`.

These are the conventions for every new repository: the caller workflow is `.github/workflows/dotnet.yml`, which calls the shared `The-Running-Dev/GitHub-ActionTemplates/.github/workflows/dotnet.yml@v2`; the environment is `release`; and the package owner is the `therunningdev` profile. A nuget.org policy names the caller workflow, not the shared one, so a repository that names its caller differently needs a policy with that name. Existing repositories keep their own policies. The C# starter of `new-project.ts --publish` writes a caller that matches; see [Generated projects](11-generated-projects.md#c).

## Publish to npm

When the folder at `--path` has a `package.json` whose name starts with `@absolutezerodev/`, `--publish` prints the npm steps instead of the nuget.org policy:

1. Publish the first version to npmjs.com by hand. A trusted publisher can be added only to a package that exists.
2. Add its trusted publisher: the repository, workflow file `release.yml`, environment `release`.
3. When the owner is not AbsoluteZeroDev, add a classic token with `write:packages` as the `GITHUB_PACKAGES_TOKEN` repository secret. The npmjs.com publish never receives it.
4. To release, set a new version, add its `CHANGELOG.md` section, merge, and push the tag `v<version>`.

The Node starter of `new-project.ts --publish` writes the matching `release.yml`; see [Generated projects](11-generated-projects.md).

## Preview with --plan-only

`--plan-only` writes the definition, plans, runs the same checks, and stops. Afterwards the definition is removed again, or restored if `--force` overwrote an existing one. With `--path` only the Create plan is shown, because the Activate plan depends on the repository existing.

## Errors

A refusal prints one line on stderr and exits with code 1.

| Message | Cause |
| --- | --- |
| `Set TF_VAR_state_passphrase (16+ characters) before running.` | The passphrase is missing or too short. |
| ``GITHUB_TOKEN is not set and `gh auth token` failed.`` | No token is available. Run `gh auth login`. |
| `<definition> already exists. Edit it and run tofu apply, or re-run with --force to overwrite.` | The repository is already managed. |
| `PlanForbidden: a private repository under The-Running-Dev …` | `--visibility private` without `--owner AbsoluteZeroDev`. |
| `InvalidOption: --owner must be one of The-Running-Dev, AbsoluteZeroDev; got '<value>'.` | `--owner` names neither owner. |
| `Managed: <name> is defined under <other> in repositories/<other>/<name>.yaml; a name has one owner.` | The name is managed under the other owner. |
| `Managed: <name> is a pre-existing repository …` or `Managed: <name> has an adoption record …` | The name is already listed in `config/adoptions.json`. |
| `Excluded: <name> (id <n>) is in config/adoption-exclusions.json; …` | The name is excluded from every script. |
| `IdentityMismatch: …` | After the apply, the output or GitHub names another owner, or the token is not the one the run started with. Nothing is recorded; see [Recovery](15-recovery.md#a-creation-stopped-before-its-record). |
| `AdoptionPending: adoptions not complete: <owner/name,…>; finish each with adopt:apply --owner <owner> --name <name>, authorized on its own.` | An adoption is prepared but not applied. |
| `RunLocked: <command> (pid <n>) holds …` | Another run holds `.adoption/run.lock`. |
| `NotPrimaryCheckout: …`, `WrongHost: …` or `StateRolledBack: …` | The script runs outside the state host's primary checkout, or the state is older than the last run left it. See [Recovery](15-recovery.md). |
| `<path> has no local main branch to push.` | The folder has no `main`. |
| `<path> already has an origin remote; …` | The folder is already connected to a remote. |
| `Target-scoped <phase> plan refuses change at <address>.` | The plan changes something other than this repository. |
| `tofu <command> failed with exit code <n>.` | OpenTofu failed; its own output is shown above the message. |

A failure after an apply has started is not rolled back. Check the repository on GitHub, and the state with `tofu plan`, before trying again.
