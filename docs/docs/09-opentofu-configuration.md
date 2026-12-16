---
title: OpenTofu configuration
description: The root module, its variables and outputs, the provider, and state and plan encryption.
---

# OpenTofu configuration

The configuration is small. The root module turns each definition file into one instance of `modules/repository`, under the provider of the owner whose folder holds the file.

```text
.
├── versions.tf            OpenTofu and provider versions, state and plan encryption
├── providers.tf           One github provider per owner
├── variables.tf           state_passphrase, bootstrap_repositories, adopt
├── main.tf                One module instance per repositories/<owner>/*.yaml, and the canaries
├── outputs.tf             The repositories output and the refusals
├── config/adoptions.json  Adoption records
├── repositories/          One folder per owner, one definition per repository
└── modules/repository/    The standard: github_repository and the Main ruleset
```

## Versions

| Requirement | Value |
| --- | --- |
| OpenTofu | `>= 1.8` |
| `integrations/github` provider | `~> 6.13` |

`package-lock.json` pins the Node.js tooling. The provider version is resolved by `tofu init` within that range.

## Root module

`main.tf` reads `repositories/The-Running-Dev/` and `repositories/AbsoluteZeroDev/`. For each owner it builds a map from `fileset("repositories/<owner>", "*.yaml")`, keyed by the file name without `.yaml`. A file that is empty, or only whitespace, maps to `null`, and every key then takes its default. Otherwise the file is read with `yamldecode`. A name may sit in one owner's folder only; a name in both fails the plan.

A definition with a record in `config/adoptions.json` is left out of a plain plan until `adopt:apply` has imported it; see [Adoption and transfer](14-adoption-and-transfer.md#adopt-a-repository).

```hcl
module "repository" {
  source   = "./modules/repository"
  for_each = local.repositories

  name            = each.key
  description     = try(each.value.description, null)
  # … homepage_url, visibility, topics, auto_init, required_checks
  enforcement     = contains(var.bootstrap_repositories, each.key) ? "disabled" : "active"
}

module "organization_repository" {
  source    = "./modules/repository"
  for_each  = local.repositories["AbsoluteZeroDev"]
  providers = { github = github.absolutezerodev }
  # … the same arguments
}
```

`module.repository` holds The-Running-Dev's repositories and `module.organization_repository` holds AbsoluteZeroDev's. Resource addresses follow the file name, for example `module.repository["SubZeroDev.Thing"].github_repository.this`. Renaming a definition file is therefore a remove plus an add, which archives the old repository and creates a new one. To rename a repository, use a `moved` block or `tofu state mv` instead.

## Variables

| Variable | Type | Default | Purpose |
| --- | --- | --- | --- |
| `state_passphrase` | string | None | Passphrase for state and plan encryption. Set `TF_VAR_state_passphrase`. Must be at least 16 characters. |
| `bootstrap_repositories` | list of strings | `[]` | Repositories whose ruleset is temporarily `disabled` so an existing history can be pushed. |
| `adopt` | list of strings | `[]` | Repositories `adopt:apply` imports in this run. |

`bootstrap_repositories` is meant to be set only by `new-repository.ts --path`, through the environment of a single run. Leave it empty otherwise.

## Outputs

`repositories` is a map keyed by repository name, covering both owners:

| Field | Example |
| --- | --- |
| `owner` | `The-Running-Dev` or `AbsoluteZeroDev` |
| `html_url` | `https://github.com/The-Running-Dev/SubZeroDev.Thing` |
| `http_clone_url` | `https://github.com/The-Running-Dev/SubZeroDev.Thing.git` |
| `ruleset_id` | The numeric id of the `Main` ruleset. |

```bash
tofu output -json repositories
```

`new-repository.ts` reads `http_clone_url` from this output to add the `origin` remote. The `ruleset_id` is what an import of the ruleset needs; see [Adoption and transfer](14-adoption-and-transfer.md#adopt-a-repository).

## Provider

```hcl
provider "github" {
  owner = "The-Running-Dev"
}

provider "github" {
  alias = "absolutezerodev"
  owner = "AbsoluteZeroDev"
}
```

Both providers read their token from `GITHUB_TOKEN`. No token is stored in the configuration or the state. `GITHUB_OWNER` or `GITHUB_ORGANIZATION` in the environment would override these owners, so the scripts refuse to run with either set.

Each provider also reads one canary repository in `main.tf`: `SubZeroDev.GitHub` for The-Running-Dev and `SubZeroDev.PluginKit` for AbsoluteZeroDev. A postcondition checks the full name and id, so a provider that resolves the wrong owner fails the plan before anything is applied. Each canary's name returns 404 under the other owner, and `tests/canary.test.ts` checks it.

## State and plan encryption

`versions.tf` configures client-side encryption for both the state and saved plans:

- **Key provider.** `pbkdf2` derives the key from `var.state_passphrase`.
- **Method.** `aes_gcm`.
- **Enforced.** OpenTofu refuses to read or write an unencrypted state or plan.

The backend is the default local one, so the state is `terraform.tfstate` in the repository root. Git ignores it, together with `.terraform/`, `*.tfstate.*` and `*.tfplan`. Keep a backup of the state and the passphrase together; either one alone is useless.
## Artifact policy variables

Both owner aliases pass each approved repository's policy into the existing
repository module. The binding includes the full name and numeric repository
ID. The repository resource must match both before OpenTofu can manage the
reserved Actions variable. Pending adoptions wait until their progress is
complete. Use the [artifact policy commands](./16-artifact-policy.md) for a
scoped plan and read-back.
