output "html_url" {
  value = github_repository.this.html_url
}

output "http_clone_url" {
  value = github_repository.this.http_clone_url
}

output "ruleset_id" {
  value = github_repository_ruleset.main.ruleset_id
}

output "enforcement" {
  value = github_repository_ruleset.main.enforcement
}

output "release_environment" {
  value = var.publish ? github_repository_environment.release[0].environment : null
}

output "artifact_policy_value" {
  value = one(github_actions_variable.artifact_policy[*].value)
}
