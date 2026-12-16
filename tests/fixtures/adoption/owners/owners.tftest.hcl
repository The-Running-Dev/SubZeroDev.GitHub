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

override_resource {
  target = module.organization_repository["Example.OrgManaged"].github_repository.this
  values = {
    html_url  = "https://github.com/AbsoluteZeroDev/Example.OrgManaged"
    full_name = "AbsoluteZeroDev/Example.OrgManaged"
    repo_id   = 200
  }
}

override_resource {
  target = module.repository["Example.Managed"].github_repository.this
  values = {
    full_name = "The-Running-Dev/Example.Managed"
    repo_id   = 100
  }
}

# S2.9: a file in repositories/AbsoluteZeroDev/ is managed by the organization's module call
# and provider; its adoption record imports there only while var.adopt names it.
run "organization_file_uses_the_organization_provider" {
  command = plan

  assert {
    condition = (
      module.organization_repository["Example.OrgManaged"].artifact_policy_value == local.policy_payloads["AbsoluteZeroDev/Example.OrgManaged"].value
      && module.repository["Example.Managed"].artifact_policy_value == local.policy_payloads["The-Running-Dev/Example.Managed"].value
      && jsonencode(jsondecode(module.organization_repository["Example.OrgManaged"].artifact_policy_value).Classes) == jsonencode(local.policy_defaults.Classes)
      && jsonencode(jsondecode(module.repository["Example.Managed"].artifact_policy_value).Classes) == jsonencode(local.policy_defaults.Classes)
    )
    error_message = "Both owner aliases must distribute the same central classes with their own repository identity."
  }

  assert {
    condition     = output.repositories["Example.OrgManaged"].owner == "AbsoluteZeroDev" && output.repositories["Example.Managed"].owner == "The-Running-Dev"
    error_message = "The output must name each repository's owner."
  }

  assert {
    condition     = !contains(keys(module.repository), "Example.OrgManaged") && contains(keys(module.organization_repository), "Example.OrgManaged")
    error_message = "repositories/AbsoluteZeroDev/Example.OrgManaged.yaml must be planned at module.organization_repository only."
  }
}

run "plain_plan_imports_nothing_under_the_organization" {
  command = plan

  assert {
    condition     = length(local.imports["AbsoluteZeroDev"]) == 0 && !contains(keys(module.organization_repository), "Example.OrgPending")
    error_message = "Without var.adopt the organization's pending record must be neither managed nor imported."
  }
}

# tofu test cannot plan an import under a mocked provider, so this run targets one
# unrelated instance: the import blocks are not walked, and the locals they read still are.
run "adopt_imports_at_the_organization_address" {
  command = plan

  variables {
    adopt = ["Example.OrgPending"]
  }

  plan_options {
    target = [module.repository["Example.Managed"]]
  }

  assert {
    condition = (
      jsonencode(local.imports["AbsoluteZeroDev"]) == jsonencode({ "Example.OrgPending" = { repository = "Example.OrgPending", ruleset = "Example.OrgPending:9" } })
      && length(local.imports["The-Running-Dev"]) == 0
      && contains(keys(local.repositories["AbsoluteZeroDev"]), "Example.OrgPending")
      && !contains(keys(local.repositories["The-Running-Dev"]), "Example.OrgPending")
      && !contains(keys(local.policy_payloads), "AbsoluteZeroDev/Example.OrgPending")
    )
    error_message = "var.adopt must import the organization's record at module.organization_repository, with its ruleset id, and nothing under The-Running-Dev."
  }
}
