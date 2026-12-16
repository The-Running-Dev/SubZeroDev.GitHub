# SubZeroDev.GitHub

Every managed GitHub repository under `The-Running-Dev` and the `AbsoluteZeroDev` organization gets the same settings and the same `Main` ruleset, defined once in OpenTofu. A new project is one command; nothing is set by hand in the GitHub UI.

## Documentation

Each part has its own page on the [documentation site](https://the-running-dev.github.io/SubZeroDev.GitHub/):

- [Getting started](https://the-running-dev.github.io/SubZeroDev.GitHub/getting-started): tools, the state passphrase and the GitHub token.
- [The repository standard](https://the-running-dev.github.io/SubZeroDev.GitHub/repository-standard) and [repository definitions](https://the-running-dev.github.io/SubZeroDev.GitHub/repository-definitions): what every repository gets, and the keys of `repositories/<owner>/<name>.yaml`.
- [Create a project](https://the-running-dev.github.io/SubZeroDev.GitHub/new-project), [create a repository](https://the-running-dev.github.io/SubZeroDev.GitHub/new-repository) and [add a project language](https://the-running-dev.github.io/SubZeroDev.GitHub/add-project-language): the three scripts, option by option.
- [Plan guards](https://the-running-dev.github.io/SubZeroDev.GitHub/plan-guards): what is checked before every apply.
- [OpenTofu configuration](https://the-running-dev.github.io/SubZeroDev.GitHub/opentofu-configuration) and [day-to-day operations](https://the-running-dev.github.io/SubZeroDev.GitHub/operations): changing, importing and archiving repositories.
- [Generated projects](https://the-running-dev.github.io/SubZeroDev.GitHub/generated-projects): the files a new project starts with.
- [Adoption and transfer](https://the-running-dev.github.io/SubZeroDev.GitHub/adoption-and-transfer) and [recovery](https://the-running-dev.github.io/SubZeroDev.GitHub/recovery): bringing existing repositories of both owners under management, moving private ones to AbsoluteZeroDev, checking that adoption is complete, and what to do when the state host is lost.
- [Testing and CI](https://the-running-dev.github.io/SubZeroDev.GitHub/testing-and-ci) and [script internals](https://the-running-dev.github.io/SubZeroDev.GitHub/script-internals): for changing this repository.
- [Actions artifact policy](https://the-running-dev.github.io/SubZeroDev.GitHub/artifact-policy): centrally governed retention and reviewed repository plans.

## What every repository gets

`modules/repository/main.tf` is the standard. In short:

- Merge, squash and rebase merges all allowed. Auto-merge on, branches deleted on merge, update-branch button on.
- Issues, projects, wiki and discussions on.
- A `Main` ruleset on the default branch: no deletion, no force-push, changes only through a pull request with every review thread resolved and stale reviews dismissed on push.
- Optional required status checks per repository.
- Removing a repository from this config archives it on GitHub. Nothing is ever deleted.

## Prerequisites

The scripts run on Windows, macOS and Linux.

- Node.js 22.18+ (TypeScript runs directly; there is no build step). Run `npm ci` once.
- Git.
- OpenTofu: https://opentofu.org/docs/intro/install/ (`winget install OpenTofu.Tofu`, `brew install opentofu`, ...)
- GitHub CLI, signed in: `gh auth login`
- A state passphrase of at least 16 characters, kept somewhere safe. State and plans are encrypted with it, and they cannot be read without it.

```bash
export TF_VAR_state_passphrase='<your passphrase>'
```

## Create a project

One command scaffolds the project, commits it on `main`, creates the repository and pushes it:

```bash
node scripts/new-project.ts --name SubZeroDev.Thing --language node --description 'Does a thing' --topics node,tooling
```

The project goes next to this repository (`../SubZeroDev.Thing`) unless `--path` says otherwise. It gets `src/`, `tests/`, `docs/architecture.md`, a first ADR, `.gitignore`, `.gitattributes`, `.env.example`, `README.md`, `CLAUDE.md` and `AGENTS.md` (`--client claude-code` or `--client codex` for one of them), plus the language starter from `scripts/starters/<language>.ts`. Every language has one: a small application that prints a greeting, with a test and a lint setup.

- `--skip-validation` skips running the build and test commands. A failure there is reported, not fatal.
- `--local-only` stops after the commit. Publish later with `new-repository.ts --path`.
- `--plan-only` scaffolds and commits, then shows the GitHub plan without applying it.
- `--owner` is `The-Running-Dev` (the default) or `AbsoluteZeroDev`, the account that owns the repository.
- `--visibility`, `--topics` and `--required-check` are passed to `new-repository.ts`. A private repository needs `--owner AbsoluteZeroDev`: under The-Running-Dev it is refused with `PlanForbidden` before anything is written, because the Free plan cannot enforce its `Main` ruleset. `--local-only` skips this check, since nothing reaches GitHub.

The Node starter requires Node.js 22.13+ on the 22.x line, or Node.js 24+. After `npm install`, run
`npm run build`, `npm test`, `npm run lint`, then `npm start`. TypeScript source
builds to `dist/`; startup runs that compiled output. Tests use Node's test runner with tsx and lint
uses ESLint 10 with a TypeScript flat config. `npm run dev` watches the source with tsx.

The other starters follow the same shape:

- `csharp`: a .NET 10 solution (`.slnx`) with a console app in `src/` and an xUnit v3 test project in `tests/`, warnings as errors, and `dotnet format` as the lint.
- `rust`: a Cargo binary crate on edition 2024, with a library function, an integration test, and Clippy with warnings denied.
- `java`: a Maven project for Java 21 with JUnit, Checkstyle in Google style, and a runnable `target/app.jar`.
- `go`: a Go module with a `main` package, a test, and `go vet` as the lint.

### Without a language

`--language` is optional. Leave it out while the implementation language is still undecided:

```bash
node scripts/new-project.ts --name SubZeroDev.Thing --local-only
```

The project gets the same common files, committed on `main`, but no starter and no validation. `README.md`, `CLAUDE.md` and `AGENTS.md` say the language is not selected yet instead of listing install, build, test, lint and run commands. Publishing works the same way.

When the language is chosen, add it:

```bash
node scripts/add-project-language.ts --path ../SubZeroDev.Thing --language node
```

It writes the starter files that do not exist yet, appends the language's `.gitignore` lines, and replaces the undecided commands section of each instruction file. Everything is checked first: if a starter file already exists with other content, or a commands section was edited, it writes nothing and lists each conflict. It never commits, and running it again changes nothing.

## Create a repository

For a repository with no scaffold, or a project that already exists locally:

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --description 'Does a thing' --topics typescript,tooling
```

To publish a project that already exists locally, pass its folder. The repository is created empty, the local `main` is pushed, then the ruleset is switched on:

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --path ../SubZeroDev.Thing
```

Required status checks take `context` or `context@integration_id` (15368 is GitHub Actions):

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --required-check 'build / Result@15368'
```

The repository is created under The-Running-Dev, in `repositories/The-Running-Dev/<name>.yaml`, unless `--owner AbsoluteZeroDev` puts it under the organization, in `repositories/AbsoluteZeroDev/<name>.yaml`. `--visibility private` needs `--owner AbsoluteZeroDev`. A name has one owner: a name already defined, recorded or excluded under either owner is refused. Add `--plan-only` to see the plan without applying anything.

```bash
node scripts/new-repository.ts --name SubZeroDev.Thing --owner AbsoluteZeroDev --visibility private
```

The script records each repository it creates in `config/adoptions.json`, with its GitHub id and `Main` ruleset id, so `check:adoption` covers it like an adopted one. If a run stops after its apply and before the record, write the record with `npm run adopt:record`, which changes nothing on GitHub or in the state ([recovery](https://the-running-dev.github.io/SubZeroDev.GitHub/recovery)):

```bash
npm run adopt:record -- --owner The-Running-Dev --name SubZeroDev.Thing
```

Every saved plan is checked immediately before apply: creation must create only the
named repository and its `Main` ruleset; after pushing `main`, activation may only
update that ruleset's enforcement from `disabled` to `active`, with every other
attribute unchanged and known. Unrelated no-ops are allowed. Imports, moves, other
creates or updates, deletions and replacements are refused, even with `--force`, which
only overwrites an existing definition. A preview does not authorize a later plan.
`--target-scoped` is still accepted and changes nothing; `--capabilities` prints
`{"targetScoped":true,"owners":["The-Running-Dev","AbsoluteZeroDev"]}` so callers can check
for the guard and the owners before relying on them.

The script runs only on the state host, one run at a time, and refuses with
`AdoptionPending` while an adoption is prepared but not applied.

If publishing stops, its error reports the completed apply/push stages and
the retained definition path. A failed apply can be partial; verify remote state
before retrying. The script does not roll back a created repository or a push.

## Change a repository

Each repository is `repositories/<owner>/<name>.yaml`, under `The-Running-Dev/` or `AbsoluteZeroDev/`. Every key is optional:

```yaml
description: 'Does a thing'
homepage_url: 'https://example.com'
visibility: public          # or private
topics:
  - typescript
required_checks:
  - context: 'build / Result'
    integration_id: 15368
auto_init: true             # false when an existing history will be pushed
```

Edit the file, then:

```bash
export GITHUB_TOKEN="$(gh auth token)"
tofu plan -out=change.tfplan
tofu apply change.tfplan
```

## Change the standard

Edit `modules/repository/main.tf`. The next `tofu apply` brings every repository of both owners into line.

## Bring an existing repository under management

Adopt it in two steps, never with a hand-run `tofu import`. On a branch, `adopt:prepare` reads the repository from GitHub and writes its YAML and adoption record:

```bash
npm run adopt:prepare -- --owner The-Running-Dev --name SubZeroDev.Thing
npm run adopt:prepare -- --owner AbsoluteZeroDev --name SubZeroDev.Infra
```

After that pull request merges, `npm run adopt:apply` on the state host imports the repository and its `Main` ruleset, verifies `Main`, and only then removes classic branch protection. A plain `tofu apply` never adopts. [Adoption and transfer](https://the-running-dev.github.io/SubZeroDev.GitHub/adoption-and-transfer) covers reductions, pins and `adopt:rebind`; [recovery](https://the-running-dev.github.io/SubZeroDev.GitHub/recovery) covers `adopt:takeover`.

A private repository of The-Running-Dev moves to AbsoluteZeroDev first, where rulesets work on private repositories. `transfer:prepare` writes its entry in `config/transfers.json` on a branch; after that merges, `npm run transfer -- --name <name>` at a terminal checks the name is free, snapshots what the move could lose, asks for the repository id, sends the request and compares the result. [Adoption and transfer](https://the-running-dev.github.io/SubZeroDev.GitHub/adoption-and-transfer) covers the refusals and `accept`.

`npm run check:adoption` on the state host reports any `SubZeroDev.*` repository of either owner that is not managed or excluded as recorded, and exits non-zero when it finds one.

## Test

```bash
npm run typecheck
npm run lint
npm test
```

The scripts run against a stand-in for `tofu` and a local bare repository, so nothing touches GitHub or the real state. The OpenTofu checks run separately and skip when OpenTofu is not installed: `tofu fmt`, `validate` and `tofu test` (the github provider is mocked), plus a check that the YAML the scripts write decodes as intended:

```bash
npm run test:tofu
```

Run the real Node toolchain smoke test separately (requires Git, Node.js 22.18+ and npm
registry access, but no GitHub credentials or OpenTofu):

```bash
npm run smoke
```

It scaffolds with `--local-only` into a temporary workspace, installs dependencies,
builds, tests and lints, then starts the compiled application with the source
directory removed. It also verifies that a failing assertion and a TypeScript
lint violation are rejected. The workspace is
deleted even if a check fails.

The other starters have their own smoke test, which needs the language's toolchain instead of npm:

```bash
npm run smoke:starter -- csharp
```

It scaffolds the project the same way, runs its install, build, test and lint commands, checks that a failing test and a lint violation are rejected, runs the application, and checks that the build output is ignored by `.gitignore`. CI runs the tests and the Node smoke test on Ubuntu, Windows and macOS with Node 22 and 24, and the starter smoke test for `csharp`, `rust`, `java` and `go` on all three.
