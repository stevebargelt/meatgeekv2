# Plan-level test for the native-otlp module (#581).
#
# Runs the module with MOCKED providers: no live Azure, no credentials, no apply
# (static check 15). It pins:
#
#   - the DCR: trace and log streams, both into the Log Analytics workspace, and
#     nothing else (no metric stream yet, #433 ticket 5c), declared under both
#     directDataSources and dataSources, as Azure accepts it (#671);
#   - the ingestion URLs built from the DCE host and the DCR's immutable id;
#   - who may ingest: Monitoring Metrics Publisher on the DCR, and only the DCR,
#     for the device-telemetry app (when its id is set) and the Function App;
#   - that the module runs nothing: no Container App, no identity of its own.
#
# Run:  terraform -chdir=apps/infrastructure/modules/native-otlp test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}

variables {
  resource_prefix            = "meatgeek-v2-dev"
  resource_group_name        = "meatgeek-v2-dev-rg"
  resource_group_id          = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg"
  location                   = "westus2"
  application_insights_id    = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/meatgeek-v2-dev-appinsights"
  log_analytics_workspace_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.OperationalInsights/workspaces/meatgeek-v2-dev-law"
  function_app_principal_id  = "55555555-5555-5555-5555-555555555555"
  tags = {
    Project = "MeatGeek V2"
  }
}

run "dcr_streams" {
  command = plan

  assert {
    condition     = azapi_resource.otlp_dcr.type == "Microsoft.Insights/dataCollectionRules@2024-03-11"
    error_message = "the DCR must use api-version 2024-03-11, as Microsoft's native OTLP template"
  }

  assert {
    condition     = azapi_resource.otlp_dcr.name == "meatgeek-v2-dev-otlp-dcr" && azapi_resource.otlp_dcr.parent_id == var.resource_group_id
    error_message = "the DCR must be <resource_prefix>-otlp-dcr in the resource group"
  }

  assert {
    condition     = join(",", sort(keys(azapi_resource.otlp_dcr.body.properties.directDataSources))) == "otelLogs,otelTraces"
    error_message = "the DCR must have exactly two directDataSources: otelTraces and otelLogs"
  }

  assert {
    condition     = join(",", azapi_resource.otlp_dcr.body.properties.directDataSources.otelTraces[0].streams) == "Microsoft-OTel-Traces-Spans,Microsoft-OTel-Traces-Events,Microsoft-OTel-Traces-Resources"
    error_message = "the trace data source must carry the three built-in Microsoft-OTel-Traces-* streams"
  }

  assert {
    condition     = join(",", azapi_resource.otlp_dcr.body.properties.directDataSources.otelLogs[0].streams) == "Microsoft-OTel-Logs"
    error_message = "the log data source must carry the built-in Microsoft-OTel-Logs stream"
  }

  assert {
    condition = alltrue([
      for s in concat(azapi_resource.otlp_dcr.body.properties.directDataSources.otelTraces, azapi_resource.otlp_dcr.body.properties.directDataSources.otelLogs) :
      s.enrichWithReference == "applicationInsightsResource" && s.replaceResourceIdWithReference == true
    ])
    error_message = "both data sources must enrich with the App Insights reference"
  }

  # Azure rejects a rule whose App Insights reference only directDataSources
  # otelTraces/otelLogs use ("Application Insights reference ... is not used",
  # #671). Microsoft's template also declares the same sources under
  # dataSources, which Azure counts; this pins that shape.
  assert {
    condition = (
      join(",", sort(keys(azapi_resource.otlp_dcr.body.properties.dataSources))) == "otelLogs,otelTraces" &&
      alltrue([
        for kind in ["otelTraces", "otelLogs"] :
        length(azapi_resource.otlp_dcr.body.properties.dataSources[kind]) == 1 &&
        # The whole entry, name aside, equals its direct twin, so neither
        # streams nor enrichment can drift between the two.
        jsonencode(merge(azapi_resource.otlp_dcr.body.properties.dataSources[kind][0], { name = "" })) == jsonencode(merge(azapi_resource.otlp_dcr.body.properties.directDataSources[kind][0], { name = "" })) &&
        azapi_resource.otlp_dcr.body.properties.dataSources[kind][0].enrichWithReference == "applicationInsightsResource" &&
        azapi_resource.otlp_dcr.body.properties.dataSources[kind][0].replaceResourceIdWithReference == true
      ])
    )
    error_message = "dataSources must repeat otelTraces and otelLogs exactly as their directDataSources twins (name aside), enriched with the App Insights reference, or Azure rejects the reference as unused (#671)"
  }

  assert {
    condition     = azapi_resource.otlp_dcr.body.properties.references.applicationInsights[0].resourceId == var.application_insights_id && azapi_resource.otlp_dcr.body.properties.references.applicationInsights[0].name == "applicationInsightsResource"
    error_message = "the DCR must reference the App Insights resource as applicationInsightsResource"
  }

  assert {
    condition     = length(azapi_resource.otlp_dcr.body.properties.destinations.logAnalytics) == 1 && azapi_resource.otlp_dcr.body.properties.destinations.logAnalytics[0].workspaceResourceId == var.log_analytics_workspace_id
    error_message = "the DCR's one destination must be the Log Analytics workspace"
  }

  assert {
    condition     = join(",", keys(azapi_resource.otlp_dcr.body.properties.destinations)) == "logAnalytics"
    error_message = "the DCR must have no destination but Log Analytics (metrics are a later ticket)"
  }

  assert {
    condition = (
      length(azapi_resource.otlp_dcr.body.properties.dataFlows) == 1 &&
      join(",", sort(azapi_resource.otlp_dcr.body.properties.dataFlows[0].streams)) == "Microsoft-OTel-Logs,Microsoft-OTel-Traces-Events,Microsoft-OTel-Traces-Resources,Microsoft-OTel-Traces-Spans" &&
      join(",", azapi_resource.otlp_dcr.body.properties.dataFlows[0].destinations) == azapi_resource.otlp_dcr.body.properties.destinations.logAnalytics[0].name
    )
    error_message = "one data flow must send every trace and log stream to the workspace"
  }

  # The DCE id, the URLs and the grants' scope are unknown at plan under the
  # mock, and CI's Terraform ~1.9 has no `override_during = plan`, so those are
  # asserted against the source.
  assert {
    condition     = can(regex("(?m)^\\s*dataCollectionEndpointId\\s*=\\s*azurerm_monitor_data_collection_endpoint\\.otlp\\.id\\s*$", file("${path.module}/main.tf")))
    error_message = "the DCR must be bound to the module's DCE"
  }
}

run "ingestion_urls" {
  command = plan

  assert {
    condition     = can(regex("(?ms)^\\s*otlp_traces_endpoint = format\\(\\s*\"%s/dataCollectionRules/%s/streams/Microsoft-OTLP-Traces/otlp/v1/traces\",\\s*azurerm_monitor_data_collection_endpoint\\.otlp\\.logs_ingestion_endpoint,\\s*local\\.dcr_immutable_id,", file("${path.module}/main.tf")))
    error_message = "the traces URL must be <dce-logs-host>/dataCollectionRules/<immutable-id>/streams/Microsoft-OTLP-Traces/otlp/v1/traces"
  }

  assert {
    condition     = can(regex("(?ms)^\\s*otlp_logs_endpoint = format\\(\\s*\"%s/dataCollectionRules/%s/streams/Microsoft-OTLP-Logs/otlp/v1/logs\",\\s*azurerm_monitor_data_collection_endpoint\\.otlp\\.logs_ingestion_endpoint,\\s*local\\.dcr_immutable_id,", file("${path.module}/main.tf")))
    error_message = "the logs URL must be <dce-logs-host>/dataCollectionRules/<immutable-id>/streams/Microsoft-OTLP-Logs/otlp/v1/logs"
  }

  assert {
    condition     = can(regex("(?m)^\\s*dcr_immutable_id = azapi_resource\\.otlp_dcr\\.output\\.properties\\.immutableId\\s*$", file("${path.module}/main.tf"))) && contains(azapi_resource.otlp_dcr.response_export_values, "properties.immutableId")
    error_message = "the immutable id in both URLs must be the DCR's, exported from the azapi response"
  }
}

run "device_telemetry_grant_skipped_without_its_id" {
  command = plan

  assert {
    condition     = length(azurerm_role_assignment.device_telemetry_dcr_publisher) == 0
    error_message = "with no device-telemetry principal id, there must be no grant for it"
  }

  assert {
    condition     = azurerm_role_assignment.function_app_dcr_publisher.principal_id == var.function_app_principal_id
    error_message = "the Function App's grant must not depend on the device-telemetry id"
  }
}

run "who_may_ingest" {
  command = plan

  variables {
    device_telemetry_principal_object_id = "44444444-4444-4444-4444-444444444444"
  }

  assert {
    condition     = length(azurerm_role_assignment.device_telemetry_dcr_publisher) == 1 && azurerm_role_assignment.device_telemetry_dcr_publisher[0].principal_id == "44444444-4444-4444-4444-444444444444"
    error_message = "the device-telemetry app must be granted when its id is set"
  }

  assert {
    condition = alltrue([
      for ra in [azurerm_role_assignment.device_telemetry_dcr_publisher[0], azurerm_role_assignment.function_app_dcr_publisher] :
      ra.role_definition_name == "Monitoring Metrics Publisher" && ra.principal_type == "ServicePrincipal"
    ])
    error_message = "both grants must be Monitoring Metrics Publisher for a ServicePrincipal"
  }

  assert {
    condition     = length(regexall("(?m)^\\s*scope\\s*=\\s*azapi_resource\\.otlp_dcr\\.id\\s*$", file("${path.module}/main.tf"))) == 2 && length(regexall("(?m)^resource \"azurerm_role_assignment\"", file("${path.module}/main.tf"))) == 2
    error_message = "the module's two grants, and only those, must be scoped to the DCR"
  }

  assert {
    condition     = length(regexall("(?m)^resource \"azurerm_(container_app|user_assigned_identity)\"", file("${path.module}/main.tf"))) == 0
    error_message = "the module must run nothing: no Container App, no identity of its own (ADR 0022)"
  }
}

run "rejects_a_non_guid_device_telemetry_id" {
  command = plan

  variables {
    device_telemetry_principal_object_id = "meatgeek-v2-dev-device-telemetry"
  }

  expect_failures = [var.device_telemetry_principal_object_id]
}
