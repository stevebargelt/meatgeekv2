# Plan-level test for Device metric ingestion (#582, #433 ticket 5c).
#
# Runs the ROOT module with MOCKED providers: no live Azure, no credentials, no
# apply (static check 15). It pins:
#
#   - device_metrics_enabled defaults to false (prod): no module, null outputs;
#   - dev.tfvars turns it on and sets the device-telemetry object id, prod.tfvars
#     does not;
#   - on: the root outputs carry the module's endpoints, and the module gets the
#     Function App's identity and the device-telemetry object id;
#   - #881: with the app-deploy principal, that identity reads the workspace
#     (Monitoring Data Reader on it alone), for the iOS Live Proof's metrics
#     check; off without the principal or the workspace.
#
# What the module builds (the DCR, its stream and destination, the grants) is
# pinned by modules/device-metrics/tests/device_metrics.tftest.hcl.
#
# Run:  terraform -chdir=apps/infrastructure test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "time" {}
mock_provider "azapi" {}

override_module {
  target = module.iot_hub
  outputs = {
    iot_hub_id                                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Devices/IotHubs/meatgeek-v2-dev-iothub"
    iot_hub_name                              = "meatgeek-v2-dev-iothub"
    hostname                                  = "meatgeek-v2-dev-iothub.azure-devices.net"
    identity_principal_id                     = "33333333-3333-3333-3333-333333333333"
    eventhub_namespace_id                     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.EventHub/namespaces/meatgeek-v2-dev-ehns"
    eventhub_namespace_fqdn                   = "meatgeek-v2-dev-ehns.servicebus.windows.net"
    temperature_broadcast_consumer_group_name = "api-broadcast"
    targets_consumer_group_name               = "api-targets"
  }
}

# Resource attributes computed by Azure are unknown at plan, and CI's Terraform
# ~1.9 has no `override_during = plan`, so the module's outputs are fixed here.
# How the module builds the endpoint is asserted in the module's own test.
override_module {
  target = module.device_metrics
  outputs = {
    otlp_metrics_endpoint            = "https://meatgeek-v2-dev-otlp-metrics-dce-abcd.westus2-1.metrics.ingest.monitor.azure.com/datacollectionRules/dcr-00000000000000000000000000000000/streams/Custom-Metrics-Otel/otlp/v1/metrics"
    monitor_workspace_query_endpoint = "https://meatgeek-v2-dev-amw-abcd.westus2.prometheus.monitor.azure.com"
    data_collection_rule_id          = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/dataCollectionRules/meatgeek-v2-dev-otlp-metrics-dcr"
    monitor_workspace_id             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Monitor/accounts/meatgeek-v2-dev-amw"
  }
}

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
    condition     = var.device_metrics_enabled == false
    error_message = "device_metrics_enabled must default to false, so prod creates no metrics ingestion"
  }

  assert {
    condition     = length(module.device_metrics) == 0
    error_message = "no device-metrics module may be created while device_metrics_enabled is false"
  }

  assert {
    condition     = output.device_metrics_otlp_endpoint == null && output.device_metrics_query_endpoint == null
    error_message = "the device metrics outputs must be null when the module is off"
  }
}

run "dev_tfvars_turns_it_on" {
  command = plan

  assert {
    condition     = can(regex("(?m)^device_metrics_enabled[[:space:]]*=[[:space:]]*true[[:space:]]*(#.*)?$", file("${path.module}/environments/dev.tfvars")))
    error_message = "environments/dev.tfvars must set device_metrics_enabled = true"
  }

  # Without the object id the module skips the device-telemetry app's grant, and
  # Devices could not write metrics in dev (#582: both identities, in dev).
  assert {
    condition     = can(regex("(?m)^device_telemetry_principal_object_id[[:space:]]*=[[:space:]]*\"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\"", file("${path.module}/environments/dev.tfvars")))
    error_message = "environments/dev.tfvars must set device_telemetry_principal_object_id to a GUID, so the device-telemetry app gets its metrics grant in dev"
  }

  assert {
    condition     = !can(regex("(?m)^device_metrics_enabled", file("${path.module}/environments/prod.tfvars")))
    error_message = "environments/prod.tfvars must leave device_metrics_enabled at its default (false)"
  }
}

run "on_wires_the_module" {
  command = plan

  variables {
    device_metrics_enabled               = true
    device_telemetry_principal_object_id = "44444444-4444-4444-4444-444444444444"
  }

  assert {
    condition     = length(module.device_metrics) == 1
    error_message = "device_metrics_enabled = true must create the device-metrics module once"
  }

  assert {
    condition     = output.device_metrics_otlp_endpoint == "https://meatgeek-v2-dev-otlp-metrics-dce-abcd.westus2-1.metrics.ingest.monitor.azure.com/datacollectionRules/dcr-00000000000000000000000000000000/streams/Custom-Metrics-Otel/otlp/v1/metrics"
    error_message = "device_metrics_otlp_endpoint must be <DCE metrics host>/datacollectionRules/<DCR immutable id>/streams/Custom-Metrics-Otel/otlp/v1/metrics"
  }

  assert {
    condition     = output.device_metrics_query_endpoint == "https://meatgeek-v2-dev-amw-abcd.westus2.prometheus.monitor.azure.com"
    error_message = "device_metrics_query_endpoint must be the module's workspace query endpoint"
  }

  # Which principals the module grants is visible only inside the module, so
  # the wiring is read from the source; the module test asserts the grants.
  assert {
    condition     = can(regex("module \"device_metrics\" \\{[^}]*function_app_principal_id[[:space:]]*=[[:space:]]*module\\.azure_functions\\.identity_principal_id", file("${path.module}/main.tf")))
    error_message = "main.tf must pass module.azure_functions.identity_principal_id as the device-metrics module's function_app_principal_id"
  }

  assert {
    condition     = can(regex("module \"device_metrics\" \\{[^}]*device_telemetry_principal_object_id[[:space:]]*=[[:space:]]*var\\.device_telemetry_principal_object_id", file("${path.module}/main.tf")))
    error_message = "main.tf must pass var.device_telemetry_principal_object_id to the device-metrics module"
  }

  # #599: the iOS app's alerts read the clients' metrics in this workspace.
  assert {
    condition     = can(regex("module \"monitoring\" \\{[^}]*client_metrics_enabled[[:space:]]*=[[:space:]]*var\\.device_metrics_enabled[^}]*client_metrics_workspace_id[[:space:]]*=[[:space:]]*one\\(module\\.device_metrics\\[\\*\\]\\.monitor_workspace_id\\)", file("${path.module}/main.tf")))
    error_message = "main.tf must turn the monitoring module's client metrics alerts on with device metrics, scoped to the module's workspace"
  }
}

run "app_deploy_reads_the_workspace" {
  command = plan

  variables {
    device_metrics_enabled         = true
    app_deploy_principal_object_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition     = length(azurerm_role_assignment.app_deploy_metrics_reader) == 1
    error_message = "with device metrics and the app-deploy principal, exactly one Monitoring Data Reader grant"
  }

  assert {
    condition     = azurerm_role_assignment.app_deploy_metrics_reader[0].role_definition_name == "Monitoring Data Reader"
    error_message = "the app-deploy identity's workspace grant must be Monitoring Data Reader (read only)"
  }

  assert {
    condition     = azurerm_role_assignment.app_deploy_metrics_reader[0].scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Monitor/accounts/meatgeek-v2-dev-amw"
    error_message = "the Monitoring Data Reader grant must be scoped to the Azure Monitor workspace alone"
  }

  assert {
    condition     = azurerm_role_assignment.app_deploy_metrics_reader[0].principal_id == var.app_deploy_principal_object_id && azurerm_role_assignment.app_deploy_metrics_reader[0].principal_type == "ServicePrincipal"
    error_message = "the Monitoring Data Reader grant must go to the app-deploy principal, as a ServicePrincipal"
  }
}

run "app_deploy_reader_off_without_the_principal" {
  command = plan

  variables {
    device_metrics_enabled         = true
    app_deploy_principal_object_id = ""
  }

  assert {
    condition     = length(azurerm_role_assignment.app_deploy_metrics_reader) == 0
    error_message = "no Monitoring Data Reader grant without the app-deploy principal"
  }
}

run "app_deploy_reader_off_without_the_workspace" {
  command = plan

  variables {
    device_metrics_enabled         = false
    app_deploy_principal_object_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition     = length(azurerm_role_assignment.app_deploy_metrics_reader) == 0
    error_message = "no Monitoring Data Reader grant while device metrics (the workspace) are off"
  }
}
