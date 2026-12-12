output "repositories" {
  description = "Managed repositories, keyed by name."
  value = {
    for name, repository in module.repository : name => {
      html_url       = repository.html_url
      http_clone_url = repository.http_clone_url
      ruleset_id     = repository.ruleset_id
    }
  }

  # A plan that is not adopt:apply's own refuses while an adoption run is cut short: its
  # repository may already be in state, and a plain plan would not see it.
  precondition {
    condition     = length(var.adopt) > 0 || length(local.stopped) == 0
    error_message = "An adoption stopped while applying: ${join(", ", local.stopped)}. Run `npm run adopt:apply`."
  }

  precondition {
    condition     = length(local.unrecorded) == 0
    error_message = "No .adoption/progress file on the state host for: ${join(", ", local.unrecorded)}. Without it the plan would drop the repository and archive it. Restore the file from Dropbox version history, or re-run `npm run adopt:prepare` for one not yet applied."
  }

  # Every name adopt:apply passes has an adoption record and a definition.
  precondition {
    condition     = alltrue([for name in var.adopt : contains(keys(local.adoptions), name) && contains(keys(local.definitions), name)])
    error_message = "var.adopt names a repository without an adoption record and a definition in repositories/: ${join(", ", var.adopt)}."
  }
}
