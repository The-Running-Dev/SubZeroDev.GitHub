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

run "plain_plan_refuses_a_stopped_adoption" {
  command = plan

  expect_failures = [output.repositories]
}
