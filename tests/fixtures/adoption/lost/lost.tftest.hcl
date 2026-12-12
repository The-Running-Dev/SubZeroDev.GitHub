mock_provider "github" {}

variables {
  state_passphrase = "tofu-test-passphrase"
}

run "plan_refuses_a_record_without_progress_on_the_state_host" {
  command = plan

  expect_failures = [output.repositories]
}
