locals {
  policy_defaults = jsondecode(file("${path.module}/config/artifact-policy.defaults.json"))
  policy_bindings = jsondecode(file("${path.module}/config/artifact-policy.repositories.json"))
  policy_exclusions = fileexists("${path.module}/config/adoption-exclusions.json") ? [
    for entry in jsondecode(file("${path.module}/config/adoption-exclusions.json")).repositories :
    lower("${entry.owner}/${entry.name}")
  ] : []
  policy_definitions = merge([
    for owner in local.owners : {
      for name in keys(local.definitions[owner]) : "${owner}/${name}" => {
        eligible  = !contains(keys(local.adoptions[owner]), name) || lookup(local.progress[owner], name, "") == "complete"
        record_id = try(local.adoptions[owner][name].id, null)
      }
    }
  ]...)
  policy_invalid_bindings = [
    for full_name, binding in local.policy_bindings.Repositories : full_name
    if !contains(keys(local.policy_definitions), full_name) || contains(local.policy_exclusions, lower(full_name)) ||
    try(coalesce(local.policy_definitions[full_name].record_id, binding.RepositoryId) != binding.RepositoryId, false)
  ]
  policy_payloads = {
    for full_name, binding in local.policy_bindings.Repositories : full_name => {
      repository_id = binding.RepositoryId
      full_name     = full_name
      value = jsonencode({
        SchemaVersion = local.policy_defaults.SchemaVersion
        Repository    = { FullName = full_name, Id = binding.RepositoryId }
        Classes = {
          for name, defaults in local.policy_defaults.Classes :
          name => merge(defaults, try(binding.ClassOverrides[name], {}))
        }
      })
    }
    if try(local.policy_definitions[full_name].eligible, false) && !contains(local.policy_invalid_bindings, full_name)
  }
}

# Import an already identical variable only through an explicitly reviewed state
# plan. An ordinary plan never imports an existing variable.
variable "artifact_policy_imports" {
  type    = set(string)
  default = []
}

import {
  for_each = {
    for name in keys(local.repositories["The-Running-Dev"]) : name => "${name}:SUBZERODEV_ARTIFACT_POLICY"
    if contains(var.artifact_policy_imports, "The-Running-Dev/${name}")
  }
  to = module.repository[each.key].github_actions_variable.artifact_policy[0]
  id = each.value
}

import {
  for_each = {
    for name in keys(local.repositories["AbsoluteZeroDev"]) : name => "${name}:SUBZERODEV_ARTIFACT_POLICY"
    if contains(var.artifact_policy_imports, "AbsoluteZeroDev/${name}")
  }
  to = module.organization_repository[each.key].github_actions_variable.artifact_policy[0]
  id = each.value
}
