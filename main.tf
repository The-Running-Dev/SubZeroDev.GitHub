# One file per repository in repositories/<name>.yaml. Every key is optional;
# anything left out (or an empty file) takes the standard from modules/repository.
locals {
  definitions = {
    for file_name in fileset("${path.module}/repositories", "*.yaml") :
    trimsuffix(file_name, ".yaml") => (
      trimspace(file("${path.module}/repositories/${file_name}")) == ""
      ? null
      : yamldecode(file("${path.module}/repositories/${file_name}"))
    )
  }

  # Adoption records (config/adoptions.json) for this owner, and how far each adoption got
  # on the state host (.adoption/progress/<owner>/<name>.json, never committed). Without
  # the .adoption/ folder, as in CI or on another host, no record counts as in state.
  adoptions = {
    for record in jsondecode(file("${path.module}/config/adoptions.json")).adoptions :
    record.name => record if record.owner == var.owner
  }
  progress = {
    for file_name in fileset("${path.module}/.adoption/progress/${var.owner}", "*.json") :
    trimsuffix(file_name, ".json") => jsondecode(file("${path.module}/.adoption/progress/${var.owner}/${file_name}")).phase
  }
  in_state = [
    for name in keys(local.adoptions) : name
    if contains(["in_state", "verified", "complete"], lookup(local.progress, name, ""))
  ]
  # On the state host (the one with the state file) adopt:prepare wrote a progress file for
  # every record. Without one, an adopted repository would drop out of the plan and a plain
  # apply would archive it, so the plan refuses (outputs.tf).
  unrecorded = fileexists("${path.module}/terraform.tfstate") ? [
    for name in keys(local.adoptions) : name if !contains(keys(local.progress), name)
  ] : []
  # An adoption run that stopped after writing `applying` may already have changed state.
  stopped = [for name, phase in local.progress : name if phase == "applying" && contains(keys(local.adoptions), name)]

  # A repository with an adoption record is managed only once it is in state, or while
  # adopt:apply names it in var.adopt. A plain plan never sees a pending adoption.
  repositories = {
    for name, definition in local.definitions : name => definition
    if !contains(keys(local.adoptions), name) || contains(local.in_state, name) || contains(var.adopt, name)
  }

  # What adopt:apply imports for each name in var.adopt.
  imports = {
    for name in var.adopt : name => {
      repository = name
      ruleset    = try(local.adoptions[name].main_ruleset_id, null) == null ? null : "${name}:${local.adoptions[name].main_ruleset_id}"
    } if contains(keys(local.adoptions), name)
  }
}

module "repository" {
  source   = "./modules/repository"
  for_each = local.repositories

  name            = each.key
  description     = try(each.value.description, null)
  homepage_url    = try(each.value.homepage_url, null)
  visibility      = try(each.value.visibility, null)
  topics          = try(each.value.topics, null)
  auto_init       = try(each.value.auto_init, null)
  required_checks = try(each.value.required_checks, null)
  protection      = try(each.value.protection, null)
  publish         = try(each.value.publish, null)
  enforcement     = contains(var.bootstrap_repositories, each.key) ? "disabled" : "active"

  # The owner is a user account, so its own approval gates a release.
  release_reviewer = var.owner
}

# Only adopt:apply sets var.adopt, so only it imports. The repository is imported by name
# and an existing Main ruleset by the id its record holds; the adoption guard then checks
# that the plan imported the repository id the record holds.
import {
  for_each = local.imports
  to       = module.repository[each.key].github_repository.this
  id       = each.value.repository
}

import {
  for_each = { for name, ids in local.imports : name => ids.ruleset if ids.ruleset != null }
  to       = module.repository[each.key].github_repository_ruleset.main
  id       = each.value
}
