---
title: Actions artifact policy
description: Central artifact policy, the managed Actions variable and reviewed GitHub retention plans.
---

# Actions artifact policy

`config/artifact-policy.defaults.json` is the authoritative schema-1 policy.
`config/artifact-policy.repositories.json` binds a distribution to an approved
full repository name and numeric ID. Its `ClassOverrides` can set
`RetentionDays`, `MinimumDays` and `MaximumDays` field by field. The initial
binding list is empty. The binding is added only after the repository identity
and activation sequence are reviewed. It does not configure a required check.

The repository module publishes a compact JSON object in
`SUBZERODEV_ARTIFACT_POLICY`. It includes `SchemaVersion`, the effective
`Classes` and `Repository: { FullName, Id }`. Policy fingerprints are SHA-256
of UTF-8 compact JSON with object keys sorted recursively. The local
`.github/artifact-policy.json` contract is optional. It may specify retention
inside the centrally approved interval. Upload modes, cleanup authority and
required failure behavior are fixed by class.

```json
{
  "SchemaVersion": 1,
  "Classes": {
    "Diagnostics": { "RetentionDays": 2 }
  }
}
```

| Class | Default mode | Days |
| --- | --- | ---: |
| OptionalBuild | Explicit opt-in | 1 |
| IntermediateHandoff | Required when a dependent consumer needs it | 1 |
| Diagnostics | Failure only | 3 |
| TestResults | Explicit purpose | 7 |
| AcceptanceEvidence | Preserve | 30 |
| ReleaseAcceptanceEvidence | Preserve | 90 |
| SignedReleaseStaging | Required recovery | 90 |
| DeploymentEvidence | Preserve | 30 |
| DockerBuildRecord | Explicit opt-in | 1 |

GitHub Releases and registries have their own lifecycle. Workflow migration
and the blocking gate follow after the shared templates are available.

## Inspect and plan

Run on the state host with the existing encrypted state, its passphrase, and
an administrator token with access to the target repository. Use a clean
checkout of the reviewed default branch for plans. Keep the saved plans and
their JSON review documents out of Git.

```powershell
npm run artifact-policy -- lint
npm run artifact-policy -- inventory
npm run artifact-policy -- inventory --repo AbsoluteZeroDev/SubZeroDev.FileManager
npm run artifact-policy -- retention-plan --repo AbsoluteZeroDev/SubZeroDev.FileManager --file retention-review.json
npm run artifact-policy -- variable-plan --repo AbsoluteZeroDev/SubZeroDev.FileManager --file variable-review.json
```

Inventory includes each definition, matching state, live baseline or a refusal.
It exits with code 1 when a target is missing its binding, has drift or could
not be verified. The retention plan preserves an existing lower value by
default. If that value cannot cover the approved classes, the plan reports
`blocked`. Use `--days` to propose a reviewed target within the organization,
repository and policy limits. GitHub's retention applies to checks, workflow
runs, commit statuses and logs as well as artifacts.

The OpenTofu plan targets the one reserved variable and both provider
canaries. A variable outside state can only be imported when its raw value
already equals the proposed canonical value. An unrelated variable, state
drift, a pending adoption or an unapproved binding stops the operation.

## Apply an approved plan

Record the current and proposed values, repository identity, expected
permissions, approval, and rollback before applying. Back up the encrypted
state as described in [Recovery](./15-recovery.md). Use the SHA-256 printed
when the plan was created.

```powershell
npm run artifact-policy -- retention-apply --repo AbsoluteZeroDev/SubZeroDev.FileManager --file retention-review.json --sha256 <approved-sha256>
npm run artifact-policy -- variable-apply --repo AbsoluteZeroDev/SubZeroDev.FileManager --file variable-review.json --sha256 <approved-sha256>
```

The commands compare the plan with the reviewed branch and the live facts and
read back the result. A failed or uncertain write calls for a fresh inventory
and state check before another apply. Keep other administrators from writing
the same settings during the operation. The GitHub variable and retention
APIs do not offer compare-and-set in this workflow.

To roll back a policy value, review a change restoring the previous compatible
policy, then plan and apply that value. A variable already used by an enforced
policy needs a compatible replacement throughout rollback. A retention
rollback is another scoped plan. Restoring a previous limit outside the
policy bounds requires separate approval before using the repository settings
API. Changing the setting back does not recreate records which have expired.

`The-Running-Dev/GitHub-ActionTemplates` (ID 1049812876) is the explicit
legacy inventory entry. Its adoption uses the existing prepare, approval and
apply workflow. Keep its references available during the side-by-side move
to `The-Running-Dev/SubZeroDev.GitHub.ActionTemplates`.
