# One file per repository in repositories/<owner>/<name>.yaml; the folder is the owner
# (I7). Every key is optional; anything left out (or an empty file) takes the standard
# from modules/repository.
locals {
  owners = ["The-Running-Dev", "AbsoluteZeroDev"]

  definitions = {
    for owner in local.owners : owner => {
      for file_name in fileset("${path.module}/repositories/${owner}", "*.yaml") :
      trimsuffix(file_name, ".yaml") => (
        trimspace(file("${path.module}/repositories/${owner}/${file_name}")) == ""
        ? null
        : yamldecode(file("${path.module}/repositories/${owner}/${file_name}"))
      )
    }
  }

  # Adoption records (config/adoptions.json) per owner, and how far each adoption got on
  # the state host (.adoption/progress/<owner>/<name>.json, never committed). Without the
  # .adoption/ folder, as in CI or on another host, no record counts as in state.
  adoption_file = jsondecode(file("${path.module}/config/adoptions.json"))
  adoptions = {
    for owner in local.owners : owner => {
      for record in local.adoption_file.adoptions : record.name => record if record.owner == owner
    }
  }
  progress = {
    for owner in local.owners : owner => {
      for file_name in fileset("${path.module}/.adoption/progress/${owner}", "*.json") :
      trimsuffix(file_name, ".json") => jsondecode(file("${path.module}/.adoption/progress/${owner}/${file_name}")).phase
    }
  }
  in_state = {
    for owner in local.owners : owner => [
      for name in keys(local.adoptions[owner]) : name
      if contains(["in_state", "verified", "complete"], lookup(local.progress[owner], name, ""))
    ]
  }
  # On the state host (the one with the state file) adopt:prepare wrote a progress file for
  # every record. Without one, an adopted repository would drop out of the plan and a plain
  # apply would archive it, so the plan refuses (outputs.tf).
  unrecorded = fileexists("${path.module}/terraform.tfstate") ? flatten([
    for owner in local.owners : [
      for name in keys(local.adoptions[owner]) : "${owner}/${name}" if !contains(keys(local.progress[owner]), name)
    ]
  ]) : []
  # An adoption run that stopped after writing `applying` may already have changed state.
  stopped = flatten([
    for owner in local.owners : [
      for name, phase in local.progress[owner] : "${owner}/${name}" if phase == "applying" && contains(keys(local.adoptions[owner]), name)
    ]
  ])

  # A repository with an adoption record is managed only once it is in state, or while
  # adopt:apply names it in var.adopt. A plain plan never sees a pending adoption.
  repositories = {
    for owner in local.owners : owner => {
      for name, definition in local.definitions[owner] : name => definition
      if !contains(keys(local.adoptions[owner]), name) || contains(local.in_state[owner], name) || contains(var.adopt, name)
    }
  }

  # What adopt:apply imports for each name in var.adopt, under the owner of its record.
  imports = {
    for owner in local.owners : owner => {
      for name in var.adopt : name => {
        repository = name
        ruleset    = try(local.adoptions[owner][name].main_ruleset_id, null) == null ? null : "${name}:${local.adoptions[owner][name].main_ruleset_id}"
      } if contains(keys(local.adoptions[owner]), name)
    }
  }

  # I7: a name belongs to one owner; config/adoptions.json adopts no pre-existing name.
  duplicates          = setintersection(keys(local.definitions["The-Running-Dev"]), keys(local.definitions["AbsoluteZeroDev"]))
  preexisting_adopted = setintersection(local.adoption_file.preexisting, [for record in local.adoption_file.adoptions : record.name])

  # I14: each provider reads one repository by name and must get exactly it. A provider
  # that resolves another owner (GITHUB_OWNER, GITHUB_ORGANIZATION) finds nothing, or a
  # redirect, and the plan fails before apply. A canary's name must return 404 under the
  # other owner (tests/canary.test.ts), so no redirect can satisfy it.
  canaries = {
    "The-Running-Dev" = { name = "SubZeroDev.GitHub", id = 1423272773 }
    "AbsoluteZeroDev" = { name = "SubZeroDev.PluginKit", id = 1491387760 }
  }
}

data "github_repository" "canary_the_running_dev" {
  name = local.canaries["The-Running-Dev"].name

  lifecycle {
    postcondition {
      condition     = self.full_name == "The-Running-Dev/${local.canaries["The-Running-Dev"].name}" && self.repo_id == local.canaries["The-Running-Dev"].id
      error_message = "CanaryFailed: the The-Running-Dev provider resolved ${local.canaries["The-Running-Dev"].name} to '${coalesce(self.full_name, "<none>")}' (id ${self.repo_id == null ? "none" : self.repo_id}), not The-Running-Dev/${local.canaries["The-Running-Dev"].name} (id ${local.canaries["The-Running-Dev"].id}). Unset GITHUB_OWNER and GITHUB_ORGANIZATION."
    }
  }
}

data "github_repository" "canary_absolutezerodev" {
  provider = github.absolutezerodev
  name     = local.canaries["AbsoluteZeroDev"].name

  lifecycle {
    postcondition {
      condition     = self.full_name == "AbsoluteZeroDev/${local.canaries["AbsoluteZeroDev"].name}" && self.repo_id == local.canaries["AbsoluteZeroDev"].id
      error_message = "CanaryFailed: the AbsoluteZeroDev provider resolved ${local.canaries["AbsoluteZeroDev"].name} to '${coalesce(self.full_name, "<none>")}' (id ${self.repo_id == null ? "none" : self.repo_id}), not AbsoluteZeroDev/${local.canaries["AbsoluteZeroDev"].name} (id ${local.canaries["AbsoluteZeroDev"].id}). Unset GITHUB_OWNER and GITHUB_ORGANIZATION."
    }
  }
}

# A rename changes the address; this keeps the same repository instead of archiving it.
moved {
  from = module.repository["SubZeroDev.Mcp"]
  to   = module.repository["SubZeroDev.MCP"]
}

# The-Running-Dev's repositories keep the addresses they had before a second owner (I8).
module "repository" {
  source   = "./modules/repository"
  for_each = local.repositories["The-Running-Dev"]

  name            = each.key
  description     = try(each.value.description, null)
  homepage_url    = try(each.value.homepage_url, null)
  visibility      = try(each.value.visibility, null)
  topics          = try(each.value.topics, null)
  auto_init       = try(each.value.auto_init, null)
  required_checks = try(each.value.required_checks, null)
  protection      = try(each.value.protection, null)
  publish         = try(each.value.publish, null)
  artifact_policy = try(local.policy_payloads["The-Running-Dev/${each.key}"], null)
  enforcement     = contains(var.bootstrap_repositories, each.key) ? "disabled" : "active"

  # The owner is a user account, so its own approval gates a release.
  release_reviewer = "The-Running-Dev"
}

module "organization_repository" {
  source   = "./modules/repository"
  for_each = local.repositories["AbsoluteZeroDev"]

  providers = {
    github = github.absolutezerodev
  }

  name            = each.key
  description     = try(each.value.description, null)
  homepage_url    = try(each.value.homepage_url, null)
  visibility      = try(each.value.visibility, null)
  topics          = try(each.value.topics, null)
  auto_init       = try(each.value.auto_init, null)
  required_checks = try(each.value.required_checks, null)
  protection      = try(each.value.protection, null)
  publish         = try(each.value.publish, null)
  artifact_policy = try(local.policy_payloads["AbsoluteZeroDev/${each.key}"], null)
  enforcement     = contains(var.bootstrap_repositories, each.key) ? "disabled" : "active"

  # An organization has no user login to approve a release; the owner's own approval gates it.
  release_reviewer = "The-Running-Dev"
}

# Only adopt:apply sets var.adopt, so only it imports. The repository is imported by name
# and an existing Main ruleset by the id its record holds; the adoption guard then checks
# that the plan imported the repository id the record holds.
import {
  for_each = local.imports["The-Running-Dev"]
  to       = module.repository[each.key].github_repository.this
  id       = each.value.repository
}

import {
  for_each = { for name, ids in local.imports["The-Running-Dev"] : name => ids.ruleset if ids.ruleset != null }
  to       = module.repository[each.key].github_repository_ruleset.main
  id       = each.value
}

import {
  for_each = local.imports["AbsoluteZeroDev"]
  to       = module.organization_repository[each.key].github_repository.this
  id       = each.value.repository
}

import {
  for_each = { for name, ids in local.imports["AbsoluteZeroDev"] : name => ids.ruleset if ids.ruleset != null }
  to       = module.organization_repository[each.key].github_repository_ruleset.main
  id       = each.value
}
