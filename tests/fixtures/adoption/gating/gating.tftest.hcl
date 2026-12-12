# Both providers are mocked; each canary reads the repository main.tf expects.
mock_provider "github" {
  mock_data "github_repository" {
    defaults = {
      full_name = "The-Running-Dev/SubZeroDev.GitHub"
      repo_id   = 1423272773
    }
  }
}

mock_provider "github" {
  alias = "absolutezerodev"

  mock_data "github_repository" {
    defaults = {
      full_name = "AbsoluteZeroDev/SubZeroDev.PluginKit"
      repo_id   = 1491387760
    }
  }
}

variables {
  state_passphrase = "tofu-test-passphrase"
}

run "plain_plan_ignores_the_pending_adoptions" {
  command = plan

  assert {
    condition     = jsonencode(sort(keys(module.repository))) == jsonencode(["Example.Complete", "Example.Managed"])
    error_message = "A plain plan must manage the completed adoption and the managed repository, never the pending one."
  }

  assert {
    condition     = jsonencode(keys(module.organization_repository)) == jsonencode(["Example.OrgManaged"])
    error_message = "A plain plan must leave the organization's pending adoption out."
  }
}

run "completed_adoption_keeps_its_protection" {
  command = plan

  assert {
    condition = (
      module.repository["Example.Complete"].enforcement == "active"
      && length(local.imports["The-Running-Dev"]) == 0
      && length(local.imports["AbsoluteZeroDev"]) == 0
    )
    error_message = "A completed adoption is managed like any repository, and a plain plan imports nothing."
  }
}
