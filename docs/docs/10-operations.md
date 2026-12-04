---
title: Day-to-day operations
description: Changing, importing, archiving and checking managed repositories with plain tofu commands.
---

# Day-to-day operations

Anything other than creating a repository is a plain OpenTofu workflow. Each section below assumes that the credentials are set:

```bash
export TF_VAR_state_passphrase='<your passphrase>'
export PG_CONN_STR='<state database connection string>'
export GITHUB_TOKEN="$(gh auth token)"
```

Make configuration changes on a branch and merge them through a pull request, like any other change to this repository. Apply after the pull request merges, so `main` always matches what is on GitHub.

## Change a repository

Edit `repositories/<name>.yaml`; the keys are described in [Repository definitions](04-repository-definitions.md). Then save a plan, read it, and apply exactly that plan:

```bash
tofu plan -out=change.tfplan
tofu apply change.tfplan
```

The saved plan is encrypted with the same passphrase as the state.

## Change the standard

Edit `modules/repository/main.tf`. The next apply brings every repository in `repositories/` into line with it. See [The repository standard](03-repository-standard.md#changing-the-standard).

## Check for drift

```bash
tofu plan
```

A plan with no changes means GitHub matches the definitions. Any change it shows was made outside this configuration, for example by hand in the GitHub UI. The next apply reverts it, unless the definition is updated to keep it.

The [drift check](12-testing-and-ci.md#drift-detection) on the VPS runs the same plan every Monday and tells a push monitor what it found.

## Run the drift check on the VPS

`deploy/drift/compose.yaml` is one Docker Compose stack with two services: `db`, a PostgreSQL database that holds the state, and `drift`, which checks it. Create three things first:

- a database password made of letters and digits, because it also goes into a connection string;
- a [fine-grained token](https://github.com/settings/personal-access-tokens/new?name=SubZeroDev+drift+check&description=Read-only+token+for+the+weekly+drift+plan&target_name=The-Running-Dev&expires_in=366&administration=read). The link fills in everything except repository access: choose **All repositories**;
- a push monitor. In Uptime Kuma, add a monitor of type **Push** with a heartbeat interval of 691200 seconds (eight days, so a missed Monday shows), attach a notification, and copy its push URL. The `drift` container must be able to reach that URL. It is on the stack's own network, so use an address that works from outside the monitor's Docker networks.

Then deploy the stack from this Git repository, for example in Portainer as a stack from `https://github.com/The-Running-Dev/SubZeroDev.GitHub` with the compose path `deploy/drift/compose.yaml`, and these variables:

| Variable | Holds |
| --- | --- |
| `DRIFT_DB_PASSWORD` | The database password. |
| `TF_STATE_PASSPHRASE` | The state passphrase, the same one the state is already encrypted with. |
| `DRIFT_GITHUB_TOKEN` | The fine-grained token. |
| `DRIFT_PUSH_URL` | The push URL. Without it the result is only in the container log. |
| `DRIFT_DB_PORT` | Optional: the loopback port the database listens on, 5433 by default. |

Compose reads a `$` in a stack variable as the start of another variable, and so changes the value. If the passphrase holds one, enter it between single quotes, such as `'pa$word-and-the-rest'`; a passphrase that holds both `$` and a single quote needs every `$` written as `$$`, without the surrounding quotes. To check what arrived, run `echo ${#TF_VAR_state_passphrase}` in the `drift` container's console: it prints the length, which must match your passphrase's.

The `drift` service checks as soon as it starts, then every Monday at 05:41 UTC. Until the state is [moved into the database](#move-the-state-to-postgresql), a check reports every repository as drift, so expect the monitor to be down.

To change something later:

- **The token**, which expires after at most a year, the passphrase variable or the push URL: change the variable and redeploy the stack.
- **The database password**: PostgreSQL reads `DRIFT_DB_PASSWORD` only when it first creates the volume. Change it inside the database first, with `\password` in `psql -U tofu` in the `db` container, then change the variable and redeploy.
- **The check itself**: redeploy the stack to run the current script. The OpenTofu configuration and the definitions need no redeployment, because each check clones `main`.

The state lives only in the stack's `state` volume on that one host. Do not remove the volume with the stack, and include a dump in the host's backups, such as the output of `pg_dump -U tofu tofu` run in the `db` container. Whoever can administer Docker on the host can read the passphrase and the token.

## Move the state to PostgreSQL

Before the `pg` backend, the state was the local `terraform.tfstate`. `scripts/setup-drift.ts` moves it into the stack's database. [Deploy the stack](#run-the-drift-check-on-the-vps), open the [SSH tunnel](02-getting-started.md#state-database), set `TF_VAR_state_passphrase`, then enter the connection string without leaving it in the shell history and run the script. In PowerShell 7:

```powershell
$env:PG_CONN_STR = Read-Host -MaskInput 'PG_CONN_STR'
node scripts/setup-drift.ts
```

The script:

1. Looks at what the database holds, from a throwaway folder. It refuses when both the database and a folder not yet using it hold state, when neither has any, or when an earlier `terraform.tfstate.pre-pg` differs.
2. Moves `terraform.tfstate` into the database, keeping a copy in `terraform.tfstate.pre-pg`. It copies only into a database that holds no resources.
3. Runs `tofu plan`, and stops if GitHub differs from the definitions.

The state stays encrypted with the same passphrase. Running the script again is safe: it leaves a populated database alone. Afterwards, restart the `drift` service so that it checks at once; the monitor should turn up.

From then on, every `tofu` command, and every script that publishes a repository, needs the tunnel open and `PG_CONN_STR` set. Keep `terraform.tfstate.pre-pg` and `terraform.tfstate.backup` somewhere safe for a while, then delete them from the repository folder.

## Bring an existing repository under management

Add its definition, then import both of its resources before applying:

```bash
tofu import 'module.repository["SubZeroDev.Thing"].github_repository.this' SubZeroDev.Thing
tofu import 'module.repository["SubZeroDev.Thing"].github_repository_ruleset.main' SubZeroDev.Thing:<ruleset id>
```

The ruleset id is in the ruleset's URL on GitHub (Settings, then Rules, then Rulesets). A repository without a `Main` ruleset needs only the first import; the apply then creates the ruleset.

Set `auto_init: false` in the definition of an imported repository that already has history. After importing, `tofu plan` shows every way the repository differs from the standard. Applying it brings the repository into line.

## Archive a repository

Delete its definition and apply:

```bash
git rm repositories/SubZeroDev.Old.yaml
tofu plan -out=archive.tfplan
tofu apply archive.tfplan
```

The plan shows both resources being destroyed. Because of `archive_on_destroy`, the repository is archived on GitHub, not deleted. The ruleset is removed. The repository is then read-only and no longer managed here.

## Stop managing a repository without archiving it

Remove it from the state first, then delete its definition:

```bash
tofu state rm 'module.repository["SubZeroDev.Thing"]'
git rm repositories/SubZeroDev.Thing.yaml
```

The repository and its ruleset stay on GitHub exactly as they are.

## Finish a stopped publish

If `new-repository.ts --path` stopped after pushing `main` but before activating the ruleset, a normal plan and apply finishes the job. Without the bootstrap variable, the plan updates the ruleset's enforcement to `active`. See [Plan guards](08-plan-guards.md#when-it-stops).
