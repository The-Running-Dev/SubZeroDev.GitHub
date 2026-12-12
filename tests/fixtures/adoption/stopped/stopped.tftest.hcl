mock_provider "github" {}

variables {
  state_passphrase = "tofu-test-passphrase"
}

run "plain_plan_refuses_a_stopped_adoption" {
  command = plan

  expect_failures = [output.repositories]
}
