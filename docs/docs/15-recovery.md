---
title: Recovery
description: What to do when the state host is lost, the state is rolled back, a run stops, or a Main ruleset is recreated.
---

# Recovery

Adoption keeps its working files on one machine, the state host, so each problem below is fixed there. Each command refuses with a named code; the sections are grouped by that code.

## The state host is lost: `WrongHost`

Only the host named in `.adoption/host.json` runs the adopt and transfer commands, `check:adoption`, `new-repository.ts` and `new-project.ts`, one at a time under `.adoption/run.lock`. A command on any other machine exits `WrongHost`.

When the state host is gone for good, make the new machine the state host. At a terminal on it, in the primary checkout of this repository:

```bash
npm run adopt:takeover -- --from <old host>
```

Use `--from none` the first time, when there is no host file yet. The command:

1. refuses without an interactive terminal (`ConfirmationRequired`);
2. refuses while a Dropbox conflicted copy of the state or of `.adoption/` exists (`ConflictedCopy`);
3. refuses while a run on this machine holds the lock (`RunLocked`);
4. refuses when `.adoption/host.json` names a host other than `--from` (`ConfirmationRequired`);
5. shows the state's serial and lineage, the recorded host and the lock, and asks the operator to type the old host's name; anything else changes nothing (`ConfirmationRequired`);
6. moves the old lock and host file to `.adoption/quarantine/` and records this machine, with the state's current serial and lineage, in `.adoption/host.json`.

It changes nothing on GitHub and nothing in the state.

## Another run holds the lock: `RunLocked`

Wait for that run to finish and re-run. A lock left by a process that has died on this machine is replaced on the next run. A lock held by another machine means that machine is the state host, or was: take over as above only if it is really gone.

## The state went back in time: `StateRolledBack`

Every run records the state's serial and lineage in `.adoption/host.json`. A state older than that record, or from another lineage, usually means Dropbox restored an old copy. Restore `terraform.tfstate` from Dropbox version history to the latest version and re-run. Only when the current state is the right one, accept it with `adopt:takeover` from this host. Do the same for a progress file under `.adoption/progress/` when a plan names a record that has none.

## A run stopped

`adopt:apply` and `transfer` pick up where they stopped. An adoption whose progress is `applying` blocks a plain `tofu plan`, `new-repository.ts` and `new-project.ts` with `AdoptionPending` until `adopt:apply` finishes it. A transfer never sends a second request while one is pending; a `TransferTimeout` is resolved by running `transfer` again.

## A creation stopped before its record

`new-repository.ts` and `new-project.ts` write a repository's progress and adoption record only after its apply. A run that stopped between the two, or refused with `IdentityMismatch` after the apply, leaves `repositories/<owner>/<name>.yaml` and the repository in the state, but no record. `check:adoption` then reports `RecordMissing` for the YAML, and `Undefined` for the repository on GitHub.

Running the script again refuses, because the YAML exists. On a branch, on the state host, with `GITHUB_TOKEN` and `TF_VAR_state_passphrase` set, write the record:

```bash
npm run adopt:record -- --owner <owner> --name <name>
```

`<owner>` is the folder that holds the YAML. The command reads the state and GitHub, then writes `.adoption/progress/<owner>/<name>.json` as `complete` and the record in `config/adoptions.json`, with the checks in the YAML. It never plans, applies, pushes or changes GitHub. It refuses, writing nothing:

- `Managed`: the name is pre-existing, already has a record, or is defined under the other owner;
- `Excluded`: the name is in `config/adoption-exclusions.json`;
- `NotCreated`: there is no YAML under that owner, the progress is from an adoption, or the state does not hold the repository or its `Main` ruleset;
- `IdentityMismatch`: the state, the `repositories` output and GitHub do not agree on the owner, the name and the id;
- `AdoptionPending`: an adoption is prepared but not applied.

If the apply stopped before the `Main` ruleset, the state holds the repository without it. Save a plan with `tofu plan -out=<file>`, check that it only creates that ruleset, and apply the file; then run `adopt:record`. With `--path`, make that plan with `TF_VAR_bootstrap_repositories='["<name>"]'` set, so `Main` starts disabled and `main` can be pushed.

Commit the YAML and `config/adoptions.json` in one pull request, then run `npm run check:adoption`: `RecordMissing` and `Undefined` are gone. With `--path`, if the run stopped before them, push `main` and activate the ruleset with a plain `tofu plan` and an apply of that saved plan.

## The `Main` ruleset was deleted or recreated: `BindingLost`

`check:adoption` reports `BindingLost` when an adopted repository's live `Main` ruleset is not the one in the state.

In both cases, on a branch, on the state host, run:

```bash
npm run adopt:rebind -- --owner <owner> --name <name>
```

The state still names the old ruleset, because a plan does not write the state. Rebind removes that one address with `tofu state rm`, and only after GitHub answers 404 for its id. The record keeps its `checks` and lists the old id in `previous_ruleset_ids`.

- **Deleted.** The record's `main_ruleset_id` becomes `null`. After the pull request merges, `npm run adopt:apply` creates a new `Main` ruleset with the recorded checks and verifies it.
- **Recreated by hand with a new id.** The record points at the new id. After the pull request merges, `npm run adopt:apply` imports that ruleset and verifies it.

`adopt:apply` alone reports the repository `AlreadyAdopted` and changes nothing.

A plain `tofu plan` never imports in either case.

## An excluded repository changed: `ExcludedChanged`

The check names each field that differs from the baseline in `config/adoption-exclusions.json`, with both values. If the change was intended, update the baseline through a pull request; otherwise undo it on GitHub.
