# Run with `tofu test` (npm run test:tofu does). Both providers are mocked, so nothing here
# talks to GitHub or needs a token; each canary reads the repository main.tf expects.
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

run "every_yaml_file_becomes_a_repository" {
  command = plan

  assert {
    condition     = contains(keys(local.repositories["The-Running-Dev"]), "SubZeroDev.GitHub")
    error_message = "repositories/The-Running-Dev/SubZeroDev.GitHub.yaml was not picked up."
  }

  assert {
    condition = alltrue([
      for definition in flatten([for owner in local.owners : values(local.definitions[owner])]) :
      definition == null ? true : length(setsubtract(keys(definition), ["description", "homepage_url", "visibility", "topics", "required_checks", "auto_init", "publish", "protection"])) == 0
    ])
    error_message = "repositories/<owner>/*.yaml may only use description, homepage_url, visibility, topics, required_checks, auto_init, publish and protection; any other key is silently ignored."
  }

  assert {
    condition = (
      length(module.repository) == length(local.repositories["The-Running-Dev"])
      && length(module.organization_repository) == length(local.repositories["AbsoluteZeroDev"])
    )
    error_message = "Every repositories/<owner>/*.yaml file must produce one instance of that owner's module call."
  }
}

run "managed_repository_ruleset_is_active" {
  command = plan

  assert {
    condition     = module.repository["SubZeroDev.GitHub"].enforcement == "active"
    error_message = "A repository outside bootstrap_repositories must have an active ruleset."
  }
}

run "bootstrap_disables_the_ruleset" {
  command = plan

  variables {
    bootstrap_repositories = ["SubZeroDev.GitHub"]
  }

  assert {
    condition     = module.repository["SubZeroDev.GitHub"].enforcement == "disabled"
    error_message = "A repository in bootstrap_repositories must have its ruleset disabled."
  }
}

run "short_passphrase_is_rejected" {
  command = plan

  variables {
    state_passphrase = "too-short"
  }

  expect_failures = [var.state_passphrase]
}
run "publish_reaches_the_module" {
  command = plan

  assert {
    condition = alltrue([
      for name, definition in local.repositories["The-Running-Dev"] :
      module.repository[name].release_environment == (try(definition.publish, false) == true ? "release" : null)
    ])
    error_message = "publish: true in repositories/<owner>/<name>.yaml must create that repository's release environment."
  }
}

# S2.11: a provider that resolves a canary to another owner's repository, or to a repository
# with another id, fails the plan before anything else is read.
run "organization_canary_under_the_wrong_owner_fails" {
  command = plan

  override_data {
    target = data.github_repository.canary_absolutezerodev
    values = {
      full_name = "The-Running-Dev/SubZeroDev.PluginKit"
      repo_id   = 1491387760
    }
  }

  expect_failures = [data.github_repository.canary_absolutezerodev]
}

run "personal_canary_with_another_id_fails" {
  command = plan

  override_data {
    target = data.github_repository.canary_the_running_dev
    values = {
      full_name = "The-Running-Dev/SubZeroDev.GitHub"
      repo_id   = 1
    }
  }

  expect_failures = [data.github_repository.canary_the_running_dev]
}
