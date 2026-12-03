# Plan-level test for the root's native OTLP wiring (#581).
#
# Runs the ROOT module with MOCKED providers: no live Azure, no credentials, no
# apply (static check 15). It pins:
#
#   - enable_native_otlp defaults to false (prod): no module, null URLs;
#   - on: one module, and its two ingestion URLs as root outputs;
#   - the module is handed the device-telemetry app's id and the Function App's
#     identity (asserted against the source: the ids are unknown under the mock);
#   - dev.tfvars turns it on.
#
# The module's own shape (streams, URLs, grants) is pinned by
# modules/native-otlp/tests/native_otlp.tftest.hcl.
#
# Run:  terraform -chdir=apps/infrastructure test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}
mock_provider "time" {}

# Placeholder ids only. The functions_auth_* values are here because
# modules/functions refuses, by precondition, to plan a Function App without
# Easy Auth; they are not what this test is about.
variables {
  environment                      = "dev"
  functions_auth_client_id         = "11111111-1111-1111-1111-111111111111"
  functions_auth_tenant_id         = "00000000-0000-0000-0000-000000000000"
  functions_auth_allowed_audiences = ["api://11111111-1111-1111-1111-111111111111"]
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(module.native_otlp) == 0
    error_message = "enable_native_otlp must default to false and create nothing"
  }

  assert {
    condition     = output.otlp_traces_endpoint == null && output.otlp_logs_endpoint == null
    error_message = "with the module off, both ingestion URL outputs must be null"
  }
}

run "on" {
  command = plan

  variables {
    enable_native_otlp                   = true
    device_telemetry_principal_object_id = "44444444-4444-4444-4444-444444444444"
  }

  assert {
    condition     = length(module.native_otlp) == 1
    error_message = "enable_native_otlp = true must create the module once"
  }
}

run "wiring" {
  command = plan

  assert {
    condition     = can(regex("(?m)^\\s*device_telemetry_principal_object_id\\s*=\\s*var\\.device_telemetry_principal_object_id\\s*$", regex("(?ms)^module \"native_otlp\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "module.native_otlp must be handed var.device_telemetry_principal_object_id"
  }

  assert {
    condition     = can(regex("(?m)^\\s*function_app_principal_id\\s*=\\s*module\\.azure_functions\\.identity_principal_id\\s*$", regex("(?ms)^module \"native_otlp\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "module.native_otlp must be handed the Function App's managed identity"
  }

  assert {
    condition     = can(regex("(?ms)^output \"otlp_traces_endpoint\" \\{[^}]*module\\.native_otlp\\[\\*\\]\\.otlp_traces_endpoint", file("${path.module}/outputs.tf"))) && can(regex("(?ms)^output \"otlp_logs_endpoint\" \\{[^}]*module\\.native_otlp\\[\\*\\]\\.otlp_logs_endpoint", file("${path.module}/outputs.tf")))
    error_message = "the root outputs must be the module's two ingestion URLs"
  }

  assert {
    condition     = can(regex("(?m)^enable_native_otlp\\s*=\\s*true\\s*$", file("${path.module}/environments/dev.tfvars")))
    error_message = "dev.tfvars must turn native OTLP ingestion on"
  }

  assert {
    condition     = !can(regex("(?m)^enable_native_otlp\\s*=\\s*true\\s*$", file("${path.module}/environments/prod.tfvars")))
    error_message = "prod.tfvars must not turn native OTLP ingestion on (dev only, #433)"
  }
}

# #595 — the API's /otlp endpoint is handed both ingestion URLs, each only
# while its module exists (asserted against the source: the URLs are unknown
# under the mock).
run "api_forward_urls" {
  command = plan

  assert {
    condition     = can(regex("(?m)^\\s*otlp_traces_endpoint\\s*=\\s*var\\.enable_native_otlp \\? module\\.native_otlp\\[0\\]\\.otlp_traces_endpoint : \"\"\\s*$", regex("(?ms)^module \"azure_functions\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "module.azure_functions must be handed the native-OTLP traces URL while the module is on"
  }

  assert {
    condition     = can(regex("(?m)^\\s*otlp_metrics_endpoint\\s*=\\s*var\\.device_metrics_enabled \\? module\\.device_metrics\\[0\\]\\.otlp_metrics_endpoint : \"\"\\s*$", regex("(?ms)^module \"azure_functions\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "module.azure_functions must be handed the device-metrics URL while the module is on"
  }
}
