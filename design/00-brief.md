# Brief — SubZeroDev.GitHub: adopt the SubZeroDev repositories

> The problem, the non-goals and the definition of done are mine. A model may interrogate this
> file (`/brief`) or type it from my answers (`/interview`). It may not originate it from an idea.

## Problem
Bring the SubZeroDev.* repositories that OpenTofu does not manage yet under management, so each one gets the standard settings and `Main` ruleset defined in `modules/repository/main.tf`. This covers both owners: the The-Running-Dev account and the AbsoluteZeroDev organization.

- **The-Running-Dev:** the unmanaged SubZeroDev.* repositories are adopted. Its private ones are first transferred to AbsoluteZeroDev, where rulesets work.
- **AbsoluteZeroDev:** its SubZeroDev.* repositories are adopted too, with the same standard as The-Running-Dev.
- **An adopted repository gets the standard as a floor.** Its current settings and any `Main` ruleset it has are replaced by the standard, except where the standard would weaken its protection of `main`; decided 2026-12-12 as D8.
  - **Required status checks:** each repository's current checks, from its ruleset or classic protection, are written into its YAML so it stays gated.
  - **Stricter protection:** strict checks, a higher review count or fewer allowed merge methods are written into its YAML and kept.
  - **Reductions:** protection is lowered only where its adoption record lists the reduction and I approve it by merging the adoption pull request.
- **Classic branch protection goes.** Once the managed ruleset is active, classic protection on `main` is removed, so the ruleset is the only source of branch rules.

## What we do instead today (and what it costs)
4 of the 41 unarchived SubZeroDev.* repositories under The-Running-Dev are managed today (BibleStudy, GitHub, MemoryKit and WindowManager); none under AbsoluteZeroDev are. The rest were set up by hand, so their settings differ:

- **Rulesets:** 18 have their own `Main` ruleset, and the others have none.
- **Classic protection:** 8 also have classic protection on `main` (GameEngine, AgentKit, Journal, Platform, ServiceContract, PluginContract, Plugins.GitHub and PSGenerator).

## Who it is for
Me, plus agent sessions that run the scripts unattended, so every step has to run without prompts.

## Non-goals
- Adopting SubZeroDev.AgentKit.ExecutionProof-20261109. It stays unmanaged and unchanged.
- Keeping each repository's current settings, other than its required checks and protection stricter than the standard, when it is adopted: the standard replaces them.

## Definition of done
- Every repository listed under Environment has a `repositories/<name>.yaml`, and its resources are in state.
- Each adopted repository's required status checks, as its ruleset or classic protection had them before adoption, are in its YAML.
- No adopted repository's protection of `main` is weaker than before adoption, except reductions listed in its adoption record.
- `tofu plan` against the live repositories reports no changes.
- None of the adopted repositories has classic protection on `main`.
- SubZeroDev.FileManager, Settings, Notes and Presentation are under AbsoluteZeroDev.
- SubZeroDev.AgentKit.ExecutionProof-20261109 is unchanged.

## Narrowest useful version
One public The-Running-Dev repository that has a `Main` ruleset and classic protection, adopted end to end: definition with its required checks, import, apply of the standard, and removal of classic protection. The rest repeat that path.

## Environment
- **Owners:**
  - The-Running-Dev: a personal GitHub account on the Free plan. GitHub refuses rulesets and branch protection on its private repositories (HTTP 403, "Upgrade to GitHub Pro or make this repository public").
  - AbsoluteZeroDev: an organization on the Team plan with 1 seat. Its 11 repositories are SubZeroDev.PluginKit, Infra, Licensing, Dashboard, Licensing.Distribution, Media, HollowMoon, Cleaner, HotCorners, Architecture and Platform.Updater; 10 are private and 1 is public.
- **Repositories to adopt:**
  - The-Running-Dev, public (32): GameEngine, Automation, Workspace, AgentKit, Journal, com, Platform, ServiceContract, Adventures, PluginContract, Runners, DockerWatchDog, HotCorners.Releases, Media.Releases, Adventures.Content, GameOfLife, Plugins.GitHub, Uptime, Edge, Gitea, FileManager.Releases, Skills, SunTrap, WinGet, PSGenerator, HollowMoon.Releases, SkyNetHR, Platform.UI.LandingPage, GitService, Data.Json, Platform.UI.Portfolio and UpdaterProbe.Releases. Each name has the SubZeroDev. prefix.
  - The-Running-Dev, private, to transfer first (4): SubZeroDev.FileManager, Settings, Notes and Presentation. Presentation has no default branch.
  - AbsoluteZeroDev: the 11 repositories above.
- **Existing tooling:** OpenTofu with local, encrypted state; the `integrations/github` provider; one `repositories/<name>.yaml` per repository; and Node.js 22.18+ TypeScript scripts with the `gh` CLI. All of these are set by the repository today.
- **Current config:** it manages a single owner (`var.owner` in `providers.tf`), and the module always creates the `Main` ruleset.

## Lifespan
Maintained.

## Assumptions and open questions
- Assumed: the four private repositories are transferred as they are, keeping their names, and after the transfer they are managed under AbsoluteZeroDev.
- Assumed: the `.Releases` repositories are adopted like the others. Their `main` holds only a README, so the pull-request-only ruleset blocks nothing they do today.
- Open: transfers are hard to reverse and change each repository's URL. Clones keep working through GitHub's redirect, but Pages sites, webhooks, deploy keys and anything that names the old owner may need attention. This affects the order of the transfer step and what is checked after it.
