resource "github_repository" "this" {
  name         = var.name
  description  = var.description
  homepage_url = var.homepage_url
  visibility   = var.visibility
  topics       = var.topics
  auto_init    = var.auto_init

  has_issues      = true
  has_projects    = true
  has_wiki        = true
  has_discussions = true

  allow_merge_commit     = true
  allow_squash_merge     = true
  allow_rebase_merge     = true
  allow_auto_merge       = true
  allow_update_branch    = true
  delete_branch_on_merge = true

  squash_merge_commit_title   = "PR_TITLE"
  squash_merge_commit_message = "COMMIT_MESSAGES"
  merge_commit_title          = "PR_TITLE"
  merge_commit_message        = "PR_BODY"

  web_commit_signoff_required = false

  # Removing a repository's YAML archives it on GitHub; nothing is ever deleted.
  archive_on_destroy = true
}

resource "github_actions_variable" "artifact_policy" {
  count         = var.artifact_policy == null ? 0 : 1
  repository    = github_repository.this.name
  variable_name = "SUBZERODEV_ARTIFACT_POLICY"
  value         = var.artifact_policy.value

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = github_repository.this.repo_id == var.artifact_policy.repository_id && github_repository.this.full_name == var.artifact_policy.full_name
      error_message = "The artifact policy binding must match the repository's full name and numeric ID."
    }

    precondition {
      condition     = length(var.artifact_policy.value) <= 49152
      error_message = "The artifact policy exceeds GitHub's 48 KiB variable size limit."
    }
  }
}

resource "github_repository_ruleset" "main" {
  name        = "Main"
  repository  = github_repository.this.name
  target      = "branch"
  enforcement = var.enforcement

  conditions {
    ref_name {
      include = ["~DEFAULT_BRANCH"]
      exclude = []
    }
  }

  rules {
    deletion         = true
    non_fast_forward = true

    pull_request {
      allowed_merge_methods             = var.protection.allowed_merge_methods
      dismiss_stale_reviews_on_push     = true
      require_code_owner_review         = false
      require_last_push_approval        = false
      required_approving_review_count   = var.protection.required_approving_review_count
      required_review_thread_resolution = true
    }

    dynamic "required_status_checks" {
      for_each = length(var.required_checks) > 0 ? [1] : []

      content {
        strict_required_status_checks_policy = var.protection.strict_required_checks
        do_not_enforce_on_create             = false

        dynamic "required_check" {
          for_each = var.required_checks

          content {
            context        = required_check.value.context
            integration_id = required_check.value.integration_id
          }
        }
      }
    }
  }
}

# publish: the "release" environment a publishing workflow runs its publish job in. It deploys
# only from main and from v* tags, and on a public repository waits for the reviewer's approval.
# nuget.org trusted publishing names this environment in its policy; the policy itself is added
# on nuget.org, which has no API for it. Required reviewers need a public repository on the
# Free, Pro and Team plans, so a private repository gets the environment without them.
data "github_user" "release_reviewer" {
  count    = var.publish && var.visibility == "public" ? 1 : 0
  username = var.release_reviewer
}

resource "github_repository_environment" "release" {
  count       = var.publish ? 1 : 0
  repository  = github_repository.this.name
  environment = "release"

  dynamic "reviewers" {
    for_each = data.github_user.release_reviewer

    content {
      users = [tonumber(reviewers.value.id)]
    }
  }

  deployment_branch_policy {
    protected_branches     = false
    custom_branch_policies = true
  }
}

resource "github_repository_environment_deployment_policy" "release_branch" {
  count          = var.publish ? 1 : 0
  repository     = github_repository.this.name
  environment    = github_repository_environment.release[0].environment
  branch_pattern = "main"
}

resource "github_repository_environment_deployment_policy" "release_tag" {
  count       = var.publish ? 1 : 0
  repository  = github_repository.this.name
  environment = github_repository_environment.release[0].environment
  tag_pattern = "v*"
}
