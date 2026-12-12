mock_provider "github" {}

variables {
  state_passphrase = "tofu-test-passphrase"
}

run "plain_plan_ignores_the_pending_adoption" {
  command = plan

  assert {
    condition     = jsonencode(sort(keys(module.repository))) == jsonencode(["Example.Complete", "Example.Managed"])
    error_message = "A plain plan must manage the completed adoption and the managed repository, never the pending one."
  }
}

run "completed_adoption_keeps_its_protection" {
  command = plan

  assert {
    condition = (
      module.repository["Example.Complete"].enforcement == "active"
      && length(local.imports) == 0
    )
    error_message = "A completed adoption is managed like any repository, and a plain plan imports nothing."
  }
}
