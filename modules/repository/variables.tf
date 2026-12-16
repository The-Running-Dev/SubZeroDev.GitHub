variable "name" {
  type = string
}

variable "description" {
  type     = string
  default  = ""
  nullable = false
}

variable "homepage_url" {
  type    = string
  default = null
}

variable "visibility" {
  type     = string
  default  = "public"
  nullable = false

  validation {
    condition     = contains(["public", "private"], var.visibility)
    error_message = "visibility must be public or private."
  }
}

variable "topics" {
  type     = list(string)
  default  = []
  nullable = false
}

variable "auto_init" {
  description = "Create the repository with an initial commit. False when an existing local history will be pushed."
  type        = bool
  default     = true
  nullable    = false
}

variable "required_checks" {
  description = "Status checks the default branch requires. integration_id pins the check to one app (15368 is GitHub Actions)."
  type = list(object({
    context        = string
    integration_id = optional(number)
  }))
  default  = []
  nullable = false
}

variable "protection" {
  description = "Values stricter than the standard that an adopted repository keeps: strict required checks, an approving review count, fewer merge methods."
  type = object({
    strict_required_checks          = optional(bool, false)
    required_approving_review_count = optional(number, 0)
    allowed_merge_methods           = optional(list(string), ["merge", "squash", "rebase"])
  })
  default  = {}
  nullable = false

  validation {
    condition = (
      length(var.protection.allowed_merge_methods) > 0
      && length(setsubtract(var.protection.allowed_merge_methods, ["merge", "squash", "rebase"])) == 0
      && var.protection.required_approving_review_count >= 0
      && var.protection.required_approving_review_count <= 10
    )
    error_message = "protection.allowed_merge_methods must be a non-empty subset of merge, squash and rebase, and required_approving_review_count must be 0 to 10."
  }
}

variable "enforcement" {
  type     = string
  default  = "active"
  nullable = false

  validation {
    condition     = contains(["active", "disabled"], var.enforcement)
    error_message = "enforcement must be active or disabled."
  }
}

variable "publish" {
  description = "Create the release environment a publishing workflow deploys from: main and v* tags only, with a required reviewer on a public repository."
  type        = bool
  default     = false
  nullable    = false
}

variable "release_reviewer" {
  description = "GitHub user login whose approval the release environment requires. Only used with publish on a public repository."
  type        = string
  nullable    = false
}
variable "artifact_policy" {
  description = "Approved Actions variable payload and the repository identity it is bound to."
  type = object({
    repository_id = number
    full_name     = string
    value         = string
  })
  default = null
}
