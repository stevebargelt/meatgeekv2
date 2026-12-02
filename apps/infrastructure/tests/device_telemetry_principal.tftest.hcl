# Plan-level test for var.device_telemetry_principal_object_id (#580).
#
# Bootstrap creates the meatgeek-v2-dev-device-telemetry Entra app and prints its
# service principal object id; Terraform reads it from this variable, never from
# Graph (CI's apply identity has none, ADR 0017). The variable is empty or a bare
# GUID: anything else (a quoted pair, a display name) fails the plan.
#
# Runs the ROOT module with MOCKED providers: no live Azure, no credentials, no
# apply (static check 15).
#
# Run:  terraform -chdir=apps/infrastructure test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}
mock_provider "time" {}

# Placeholder ids only, never the real dev coordinates. The functions_auth_*
# values are here because modules/functions refuses, by precondition, to plan a
# Function App without Easy Auth; they are not what this test is about.
variables {
  environment                      = "dev"
  functions_auth_client_id         = "11111111-1111-1111-1111-111111111111"
  functions_auth_tenant_id         = "00000000-0000-0000-0000-000000000000"
  functions_auth_allowed_audiences = ["api://11111111-1111-1111-1111-111111111111"]
}

run "empty_by_default" {
  command = plan

  assert {
    condition     = var.device_telemetry_principal_object_id == ""
    error_message = "device_telemetry_principal_object_id must default to empty"
  }
}

run "accepts_a_guid" {
  command = plan

  variables {
    device_telemetry_principal_object_id = "44444444-4444-4444-4444-444444444444"
  }

  assert {
    condition     = var.device_telemetry_principal_object_id == "44444444-4444-4444-4444-444444444444"
    error_message = "a bare GUID must be accepted unchanged"
  }
}

run "rejects_a_non_guid" {
  command = plan

  variables {
    device_telemetry_principal_object_id = "meatgeek-v2-dev-device-telemetry"
  }

  expect_failures = [var.device_telemetry_principal_object_id]
}
