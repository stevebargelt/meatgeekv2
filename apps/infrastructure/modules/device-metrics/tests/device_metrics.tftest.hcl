# device-metrics module on the rendered plan (#582, #433 ticket 5c):
#   1. One Azure Monitor workspace, one DCE, one DCR, all in the given region.
#   2. The DCR's only direct source is OTLP metrics on Custom-Metrics-Otel, and
#      its one flow sends that stream to the workspace and nowhere else.
#   3. Monitoring Metrics Publisher on that DCR for the Function App's identity,
#      and for the device-telemetry app exactly when its object id is set.
#   4. The endpoint URL is the DCE's metrics host, the DCR's immutable id and the
#      same stream.
#
# Ids Azure computes are unknown at plan, and CI's Terraform ~1.9 has no
# `override_during = plan`, so links between resources (the DCR's DCE and
# workspace, a grant's scope) and the URL's format are read from main.tf with
# file(); everything else is asserted on the plan.
#
# Runs the module as the config-under-test with MOCKED providers: no live Azure,
# no credentials, no apply.
#
# Run:  terraform -chdir=apps/infrastructure/modules/device-metrics test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}

variables {
  resource_prefix           = "meatgeek-v2-dev"
  resource_group_name       = "meatgeek-v2-dev-rg"
  resource_group_id         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg"
  location                  = "westus2"
  application_insights_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/meatgeek-v2-dev-appinsights"
  function_app_principal_id = "55555555-5555-5555-5555-555555555555"
}

run "builds_the_metrics_path" {
  command = plan

  assert {
    condition     = azurerm_monitor_workspace.metrics.name == "meatgeek-v2-dev-amw"
    error_message = "the Azure Monitor workspace must be named meatgeek-v2-dev-amw"
  }

  assert {
    condition     = azurerm_monitor_workspace.metrics.location == "westus2" && azurerm_monitor_data_collection_endpoint.metrics.location == "westus2" && azapi_resource.metrics_dcr.location == "westus2"
    error_message = "the workspace, DCE and DCR must all be in var.location"
  }

  assert {
    condition     = azapi_resource.metrics_dcr.type == "Microsoft.Insights/dataCollectionRules@2024-03-11" && azapi_resource.metrics_dcr.parent_id == var.resource_group_id
    error_message = "the DCR must be a 2024-03-11 dataCollectionRule in the resource group"
  }

  assert {
    condition     = keys(azapi_resource.metrics_dcr.body.properties.directDataSources) == ["otelMetrics"]
    error_message = "the DCR's only direct source must be otelMetrics"
  }

  assert {
    condition     = !contains(keys(azapi_resource.metrics_dcr.body.properties), "dataSources")
    error_message = "the DCR must have no Azure Monitor Agent dataSources: only a collector posts here"
  }

  assert {
    condition     = azapi_resource.metrics_dcr.body.properties.directDataSources.otelMetrics[0].streams == ["Custom-Metrics-Otel"]
    error_message = "the OTLP metrics source must read Custom-Metrics-Otel"
  }

  assert {
    condition     = keys(azapi_resource.metrics_dcr.body.properties.destinations) == ["monitoringAccounts"] && length(azapi_resource.metrics_dcr.body.properties.destinations.monitoringAccounts) == 1
    error_message = "the DCR's only destination must be one Azure Monitor workspace"
  }

  assert {
    condition     = length(azapi_resource.metrics_dcr.body.properties.dataFlows) == 1 && azapi_resource.metrics_dcr.body.properties.dataFlows[0].streams == ["Custom-Metrics-Otel"] && azapi_resource.metrics_dcr.body.properties.dataFlows[0].destinations == [azapi_resource.metrics_dcr.body.properties.destinations.monitoringAccounts[0].name]
    error_message = "the one data flow must send Custom-Metrics-Otel to the workspace destination"
  }

  assert {
    condition     = azapi_resource.metrics_dcr.body.properties.references.applicationInsights[0].resourceId == var.application_insights_id && azapi_resource.metrics_dcr.body.properties.directDataSources.otelMetrics[0].enrichWithReference == azapi_resource.metrics_dcr.body.properties.references.applicationInsights[0].name
    error_message = "the metrics source must be enriched from the API's App Insights reference"
  }

  assert {
    condition     = contains(azapi_resource.metrics_dcr.response_export_values, "properties.immutableId")
    error_message = "the DCR must export properties.immutableId: the endpoint URL needs it"
  }

  assert {
    condition     = can(regex("accountResourceId[[:space:]]*=[[:space:]]*azurerm_monitor_workspace\\.metrics\\.id", file("${path.module}/main.tf"))) && can(regex("dataCollectionEndpointId[[:space:]]*=[[:space:]]*azurerm_monitor_data_collection_endpoint\\.metrics\\.id", file("${path.module}/main.tf")))
    error_message = "the DCR must send to this module's workspace and bind to this module's DCE"
  }

  assert {
    condition     = can(regex("\"%s/datacollectionRules/%s/streams/%s/otlp/v1/metrics\",[[:space:]]*azurerm_monitor_data_collection_endpoint\\.metrics\\.metrics_ingestion_endpoint,[[:space:]]*azapi_resource\\.metrics_dcr\\.output\\.properties\\.immutableId,[[:space:]]*local\\.metrics_stream,", file("${path.module}/main.tf")))
    error_message = "the endpoint must be <DCE metrics_ingestion_endpoint>/datacollectionRules/<DCR immutable id>/streams/<the DCR's stream>/otlp/v1/metrics"
  }
}

run "function_app_identity_publishes" {
  command = plan

  assert {
    condition     = azurerm_role_assignment.function_app_metrics_publisher.principal_id == "55555555-5555-5555-5555-555555555555" && azurerm_role_assignment.function_app_metrics_publisher.role_definition_name == "Monitoring Metrics Publisher" && azurerm_role_assignment.function_app_metrics_publisher.principal_type == "ServicePrincipal"
    error_message = "the Function App's identity must hold Monitoring Metrics Publisher, as a ServicePrincipal"
  }

  assert {
    condition     = length(azurerm_role_assignment.device_telemetry_metrics_publisher) == 0
    error_message = "with no device-telemetry object id there must be no grant for it"
  }
}

run "device_telemetry_app_publishes_when_set" {
  command = plan

  variables {
    device_telemetry_principal_object_id = "44444444-4444-4444-4444-444444444444"
  }

  assert {
    condition     = length(azurerm_role_assignment.device_telemetry_metrics_publisher) == 1
    error_message = "a set device-telemetry object id must get exactly one grant"
  }

  assert {
    condition     = azurerm_role_assignment.device_telemetry_metrics_publisher[0].principal_id == "44444444-4444-4444-4444-444444444444" && azurerm_role_assignment.device_telemetry_metrics_publisher[0].role_definition_name == "Monitoring Metrics Publisher" && azurerm_role_assignment.device_telemetry_metrics_publisher[0].principal_type == "ServicePrincipal"
    error_message = "the device-telemetry app must hold Monitoring Metrics Publisher, as a ServicePrincipal"
  }
}

run "every_grant_is_on_the_dcr" {
  command = plan

  assert {
    condition     = length(regexall("scope[[:space:]]*=[[:space:]]*azapi_resource\\.metrics_dcr\\.id", file("${path.module}/main.tf"))) == 2 && length(regexall("(?m)^[[:space:]]*scope[[:space:]]*=", file("${path.module}/main.tf"))) == 2
    error_message = "both role assignments, and nothing else, must be scoped to the metrics DCR (ingestion authorizes against the DCR)"
  }
}
