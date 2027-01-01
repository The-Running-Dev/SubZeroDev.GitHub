output "repositories" {
  description = "Managed repositories of both owners, keyed by name."
  value = merge(
    {
      for name, repository in module.repository : name => {
        owner          = "The-Running-Dev"
        html_url       = repository.html_url
        http_clone_url = repository.http_clone_url
        ruleset_id     = repository.ruleset_id
      }
    },
    {
      for name, repository in module.organization_repository : name => {
        owner          = "AbsoluteZeroDev"
        html_url       = repository.html_url
        http_clone_url = repository.http_clone_url
        ruleset_id     = repository.ruleset_id
      }
    },
  )

  # I7: one owner per name, so the merge above loses nothing.
  precondition {
    condition     = length(local.duplicates) == 0
    error_message = "A name is defined under both owners in repositories/: ${join(", ", local.duplicates)}. Keep it in its owner's folder only."
  }

  precondition {
    condition     = local.policy_defaults.SchemaVersion == 1 && local.policy_bindings.SchemaVersion == 1 && length(local.policy_invalid_bindings) == 0
    error_message = "Invalid artifact policy schema or repository bindings: ${join(", ", local.policy_invalid_bindings)}."
  }

  precondition {
    condition     = length(setsubtract(var.artifact_policy_imports, keys(local.policy_payloads))) == 0
    error_message = "Artifact policy imports must identify eligible repositories with a committed binding."
  }

  precondition {
    condition     = length(local.preexisting_adopted) == 0
    error_message = "config/adoptions.json lists a name as both preexisting and adopted: ${join(", ", local.preexisting_adopted)}."
  }

  # A plan that is not adopt:apply's own refuses while an adoption run is cut short: its
  # repository may already be in state, and a plain plan would not see it.
  precondition {
    condition     = length(var.adopt) > 0 || length(local.stopped) == 0
    error_message = "An adoption stopped while applying: ${join(", ", local.stopped)}. Finish each with `npm run adopt:apply -- --owner <owner> --name <name>`, authorized on its own."
  }

  precondition {
    condition     = length(local.unrecorded) == 0
    error_message = "No .adoption/progress file on the state host for: ${join(", ", local.unrecorded)}. Without it the plan would drop the repository and archive it. Restore the file from Dropbox version history, or re-run `npm run adopt:prepare` for one not yet applied."
  }

  # Every name adopt:apply passes has an adoption record and a definition in its owner's folder.
  precondition {
    condition = alltrue([
      for name in var.adopt : anytrue([
        for owner in local.owners : contains(keys(local.adoptions[owner]), name) && contains(keys(local.definitions[owner]), name)
      ])
    ])
    error_message = "var.adopt names a repository without an adoption record and a definition in repositories/<owner>/: ${join(", ", var.adopt)}."
  }
}
