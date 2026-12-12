# One provider per owner (I14). The token comes from GITHUB_TOKEN; scripts/new-repository.ts
# fills it from `gh auth token`. GITHUB_OWNER and GITHUB_ORGANIZATION would override the
# owner set here, so the scripts refuse to run with them, and the canaries in main.tf fail
# the plan.
provider "github" {
  owner = "The-Running-Dev"
}

provider "github" {
  alias = "absolutezerodev"
  owner = "AbsoluteZeroDev"
}
