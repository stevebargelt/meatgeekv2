# device-metrics module: OTLP metrics ingestion into Azure Monitor (#433
# decision 4, ticket 5c, #582).
#
#   collector (otlphttp + azure_auth)
#     -> https://<DCE metrics host>/datacollectionRules/<DCR immutable id>/streams/Custom-Metrics-Otel/otlp/v1/metrics
#     -> DCR (directDataSources.otelMetrics) -> Azure Monitor workspace (PromQL)
#
# Metrics land in an Azure Monitor workspace, not Log Analytics: that is the only
# destination Azure Monitor's OTLP ingestion has for metrics. Traces and logs go
# through modules/native-otlp's DCR to Log Analytics; a collector sets one URL
# per signal, so two DCRs cost nothing on the Device side.
#
# Writers authenticate with Entra and need Monitoring Metrics Publisher on the
# DCR (not the workspace). Microsoft wants delta temporality: a collector that
# receives cumulative metrics adds the cumulativetodelta processor.
#
# Shapes follow Microsoft's manual template (api-version 2024-03-11):
# https://learn.microsoft.com/en-us/azure/azure-monitor/containers/opentelemetry-protocol-ingestion
# and AzureMonitorCommunity's OTLP_DCE_DCR_ARM_Template.

# The workspace that stores the metrics. Azure creates a managed resource group
# (MA_<name>_<location>_managed) and a default DCE and DCR for it; this module
# does not use those, because they take Prometheus remote-write, not OTLP.
# Microsoft.Monitor must be registered on the subscription (ADR 0017).
resource "azurerm_monitor_workspace" "metrics" {
  name                = "${var.resource_prefix}-amw"
  resource_group_name = var.resource_group_name
  location            = var.location
  tags                = var.tags
}

# The endpoint the collector posts to: its metrics_ingestion_endpoint is the
# host of the metrics URL (logs and traces use a different host).
resource "azurerm_monitor_data_collection_endpoint" "metrics" {
  name                          = "${var.resource_prefix}-otlp-metrics-dce"
  resource_group_name           = var.resource_group_name
  location                      = var.location
  public_network_access_enabled = true
  tags                          = var.tags
}

# The stream name must start with Custom-Metrics- and must match the stream in
# the URL exactly (case-sensitive).
locals {
  metrics_stream = "Custom-Metrics-Otel"
}

resource "azapi_resource" "metrics_dcr" {
  type      = "Microsoft.Insights/dataCollectionRules@2024-03-11"
  name      = "${var.resource_prefix}-otlp-metrics-dcr"
  location  = var.location
  parent_id = var.resource_group_id
  tags      = var.tags

  body = {
    properties = {
      dataCollectionEndpointId = azurerm_monitor_data_collection_endpoint.metrics.id

      references = {
        applicationInsights = [
          {
            resourceId = var.application_insights_id
            name       = "applicationInsightsResource"
          }
        ]
      }

      # Direct sources only: OTLP posted by a collector. No dataSources (Azure
      # Monitor Agent), which runs on Azure and Arc machines, not on a Pi.
      directDataSources = {
        otelMetrics = [
          {
            streams                      = [local.metrics_stream]
            enrichWithResourceAttributes = ["*"]
            enrichWithReference          = "applicationInsightsResource"
            name                         = "otelMetricsDataSourceDirect"
          }
        ]
      }

      destinations = {
        monitoringAccounts = [
          {
            accountResourceId = azurerm_monitor_workspace.metrics.id
            name              = "deviceMetricsAmw"
          }
        ]
      }

      dataFlows = [
        {
          streams      = [local.metrics_stream]
          destinations = ["deviceMetricsAmw"]
        }
      ]
    }
  }

  # azapi returns only the response fields it is asked for.
  response_export_values = ["properties.immutableId"]
}

locals {
  otlp_metrics_endpoint = format(
    "%s/datacollectionRules/%s/streams/%s/otlp/v1/metrics",
    azurerm_monitor_data_collection_endpoint.metrics.metrics_ingestion_endpoint,
    azapi_resource.metrics_dcr.output.properties.immutableId,
    local.metrics_stream,
  )
}

# Monitoring Metrics Publisher on this DCR alone, for each writer. principal_type
# is explicit on every role assignment (ADR 0017).

# Every Device's collector signs in as the one device-telemetry app (#433
# decision 5). No grant until bootstrap's object id is in the tfvars.
resource "azurerm_role_assignment" "device_telemetry_metrics_publisher" {
  count                = var.device_telemetry_principal_object_id != "" ? 1 : 0
  scope                = azapi_resource.metrics_dcr.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = var.device_telemetry_principal_object_id
  principal_type       = "ServicePrincipal"
}

# The Function App's managed identity, for the API's planned /otlp endpoint
# (#433 decision 9, ticket 12; not built yet), which will forward signed-in
# clients' metrics.
resource "azurerm_role_assignment" "function_app_metrics_publisher" {
  scope                = azapi_resource.metrics_dcr.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = var.function_app_principal_id
  principal_type       = "ServicePrincipal"
}
