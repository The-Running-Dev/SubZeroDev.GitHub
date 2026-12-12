# The standard every repository gets, checked against modules/repository directly.
mock_provider "github" {}

variables {
  name             = "Example.Repository"
  release_reviewer = "The-Running-Dev"
}

run "standard_repository_settings" {
  command = plan

  module {
    source = "./modules/repository"
  }

  assert {
    condition = alltrue([
      github_repository.this.has_issues,
      github_repository.this.has_projects,
      github_repository.this.has_wiki,
      github_repository.this.has_discussions,
    ])
    error_message = "Issues, projects, wiki and discussions must all be on."
  }

  assert {
    condition = alltrue([
      github_repository.this.allow_merge_commit,
      github_repository.this.allow_squash_merge,
      github_repository.this.allow_rebase_merge,
      github_repository.this.allow_auto_merge,
      github_repository.this.allow_update_branch,
      github_repository.this.delete_branch_on_merge,
    ])
    error_message = "Merge, squash and rebase, auto-merge, update-branch and delete-on-merge must all be on."
  }

  assert {
    condition = (
      github_repository.this.squash_merge_commit_title == "PR_TITLE" &&
      github_repository.this.squash_merge_commit_message == "COMMIT_MESSAGES" &&
      github_repository.this.merge_commit_title == "PR_TITLE" &&
      github_repository.this.merge_commit_message == "PR_BODY"
    )
    error_message = "Merge and squash commit messages must use the pull request title and body."
  }

  assert {
    condition     = github_repository.this.archive_on_destroy
    error_message = "Removing a repository must archive it, never delete it."
  }

  assert {
    condition = (
      github_repository.this.visibility == "public" &&
      github_repository.this.auto_init &&
      github_repository.this.description == "" &&
      length(github_repository.this.topics) == 0
    )
    error_message = "Defaults must be public, auto-initialized, no description and no topics."
  }
}

run "standard_main_ruleset" {
  command = plan

  module {
    source = "./modules/repository"
  }

  assert {
    condition = (
      github_repository_ruleset.main.name == "Main" &&
      github_repository_ruleset.main.target == "branch" &&
      github_repository_ruleset.main.enforcement == "active"
    )
    error_message = "The ruleset must be an active branch ruleset named Main."
  }

  assert {
    condition     = github_repository_ruleset.main.conditions[0].ref_name[0].include == tolist(["~DEFAULT_BRANCH"])
    error_message = "The Main ruleset must target the default branch."
  }

  assert {
    condition = (
      github_repository_ruleset.main.rules[0].deletion &&
      github_repository_ruleset.main.rules[0].non_fast_forward
    )
    error_message = "The default branch must not be deletable or force-pushable."
  }

  assert {
    condition = (
      toset(github_repository_ruleset.main.rules[0].pull_request[0].allowed_merge_methods) == toset(["merge", "squash", "rebase"]) &&
      github_repository_ruleset.main.rules[0].pull_request[0].dismiss_stale_reviews_on_push &&
      github_repository_ruleset.main.rules[0].pull_request[0].required_review_thread_resolution &&
      github_repository_ruleset.main.rules[0].pull_request[0].required_approving_review_count == 0
    )
    error_message = "Changes must arrive by pull request: all merge methods, stale reviews dismissed, threads resolved, no approvals required."
  }

  assert {
    condition     = length(github_repository_ruleset.main.rules[0].required_status_checks) == 0
    error_message = "No required status checks unless required_checks is set."
  }
}

run "required_checks_become_required_status_checks" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    required_checks = [
      { context = "build / Result", integration_id = 15368 },
      { context = "lint" },
    ]
  }

  assert {
    condition     = length(github_repository_ruleset.main.rules[0].required_status_checks[0].required_check) == 2
    error_message = "Each required_checks entry must become one required_check."
  }

  assert {
    condition = contains(
      [for check in github_repository_ruleset.main.rules[0].required_status_checks[0].required_check : "${check.context}@${coalesce(check.integration_id, 0)}"],
      "build / Result@15368"
    )
    error_message = "integration_id must be carried onto the required check."
  }
}

run "protection_keeps_stricter_values" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    required_checks = [{ context = "build / Result", integration_id = 15368 }]
    protection = {
      strict_required_checks          = true
      required_approving_review_count = 1
      allowed_merge_methods           = ["squash", "rebase"]
    }
  }

  assert {
    condition = (
      github_repository_ruleset.main.rules[0].required_status_checks[0].strict_required_status_checks_policy
      && github_repository_ruleset.main.rules[0].pull_request[0].required_approving_review_count == 1
      && toset(github_repository_ruleset.main.rules[0].pull_request[0].allowed_merge_methods) == toset(["squash", "rebase"])
    )
    error_message = "protection must carry strict checks, the review count and the merge methods onto the Main ruleset."
  }
}

run "invalid_merge_method_is_rejected" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    protection = { allowed_merge_methods = ["fast-forward"] }
  }

  expect_failures = [var.protection]
}

run "disabled_enforcement_is_passed_through" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    enforcement = "disabled"
  }

  assert {
    condition     = github_repository_ruleset.main.enforcement == "disabled"
    error_message = "enforcement = disabled must reach the ruleset."
  }
}

run "invalid_visibility_is_rejected" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    visibility = "internal"
  }

  expect_failures = [var.visibility]
}

run "invalid_enforcement_is_rejected" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    enforcement = "evaluate"
  }

  expect_failures = [var.enforcement]
}

run "no_release_environment_without_publish" {
  command = plan

  module {
    source = "./modules/repository"
  }

  assert {
    condition = (
      length(github_repository_environment.release) == 0 &&
      length(github_repository_environment_deployment_policy.release_branch) == 0 &&
      length(github_repository_environment_deployment_policy.release_tag) == 0
    )
    error_message = "A repository without publish must get no release environment."
  }
}

run "publish_creates_the_release_environment" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    publish          = true
    release_reviewer = "The-Running-Dev"
  }

  override_data {
    target = data.github_user.release_reviewer[0]
    values = { id = "4242" }
  }

  assert {
    condition = (
      github_repository_environment.release[0].environment == "release" &&
      github_repository_environment.release[0].repository == "Example.Repository"
    )
    error_message = "publish must create the release environment on this repository."
  }

  assert {
    condition = (
      !github_repository_environment.release[0].deployment_branch_policy[0].protected_branches &&
      github_repository_environment.release[0].deployment_branch_policy[0].custom_branch_policies
    )
    error_message = "The release environment must deploy only from its own branch and tag policies."
  }

  assert {
    condition = (
      github_repository_environment_deployment_policy.release_branch[0].branch_pattern == "main" &&
      github_repository_environment_deployment_policy.release_branch[0].environment == "release" &&
      github_repository_environment_deployment_policy.release_tag[0].tag_pattern == "v*" &&
      github_repository_environment_deployment_policy.release_tag[0].environment == "release"
    )
    error_message = "The release environment must deploy from main and from v* tags."
  }

  assert {
    condition     = github_repository_environment.release[0].reviewers[0].users == toset([4242])
    error_message = "On a public repository the release reviewer must approve each deployment."
  }
}

run "private_release_environment_has_no_reviewer" {
  command = plan

  module {
    source = "./modules/repository"
  }

  variables {
    publish          = true
    visibility       = "private"
    release_reviewer = "The-Running-Dev"
  }

  assert {
    condition = (
      length(github_repository_environment.release) == 1 &&
      length(github_repository_environment.release[0].reviewers) == 0
    )
    error_message = "A private repository gets the release environment without required reviewers."
  }
}
