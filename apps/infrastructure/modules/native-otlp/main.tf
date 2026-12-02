# native-otlp module: Azure Monitor's native OTLP ingestion for Device traces and
# logs (#581, docs/adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md).
# The root's enable_native_otlp count-guards it; dev turns it on.
#
# Data flow: the collector on each Pi (apps/collector) -> otlphttp + azure_auth,
# signed in as the meatgeek-v2-<env>-device-telemetry Entra app ->
#   DCE / <dcr-immutable-id> / Microsoft-OTLP-Traces / otlp/v1/traces
#   DCE / <dcr-immutable-id> / Microsoft-OTLP-Logs   / otlp/v1/logs
# -> DCR (Microsoft-OTel-Traces-* and Microsoft-OTel-Logs streams) -> Log Analytics.
# The API's /otlp endpoint (#433 ticket 12) forwards to the same URLs with the
# Function App's managed identity.
#
# Nothing here listens: there is no collector to run in Azure and no public OTLP
# endpoint of ours. Azure Monitor's ingestion authorizes each POST against the
# DCR, so the only way in is a token for a principal granted below.
# Sources: MS Learn "Ingest OTLP data into Azure Monitor with OTel Collector" and
# the AzureMonitorCommunity OTLP_DCE_DCR ARM template.

# --- Data Collection Endpoint (DCE) ------------------------------------------
# The logs-ingestion host both the traces and the logs URLs use.
resource "azurerm_monitor_data_collection_endpoint" "otlp" {
  name                = "${var.resource_prefix}-otlp-dce"
  resource_group_name = var.resource_group_name
  location            = var.location
  tags                = var.tags
}

# --- Data Collection Rule (DCR), native OTLP (azapi) -------------------------
# otelTraces / otelLogs over the built-in Microsoft-OTel-* streams, under both
# directDataSources and dataSources (#671), is a body azurerm cannot express (api-version 2024-03-11, as
# Microsoft's template). Metrics need an Azure Monitor workspace and come later
# (#433 ticket 5c).
locals {
  otel_trace_streams = ["Microsoft-OTel-Traces-Spans", "Microsoft-OTel-Traces-Events", "Microsoft-OTel-Traces-Resources"]
  otel_log_streams   = ["Microsoft-OTel-Logs"]
}

resource "azapi_resource" "otlp_dcr" {
  type      = "Microsoft.Insights/dataCollectionRules@2024-03-11"
  name      = "${var.resource_prefix}-otlp-dcr"
  location  = var.location
  parent_id = var.resource_group_id
  tags      = var.tags

  body = {
    properties = {
      dataCollectionEndpointId = azurerm_monitor_data_collection_endpoint.otlp.id

      # Ties spans and log records to the App Insights resource, so they show
      # in its views; consumed by enrichWithReference below.
      references = {
        applicationInsights = [
          {
            resourceId = var.application_insights_id
            name       = "applicationInsightsResource"
          }
        ]
      }

      # The Azure Monitor Agent sources, as in Microsoft's template. No agent is
      # associated, so they collect nothing. With otelTraces/otelLogs under
      # directDataSources alone, Azure rejected the rule with "Application
      # Insights reference 'applicationInsightsResource' is not used" (#671).
      # A rule whose reference only direct otelMetrics uses was accepted
      # (modules/device-metrics). No doc states the validator's rule; this
      # follows the template, which declares both.
      dataSources = {
        otelTraces = [
          {
            streams                        = local.otel_trace_streams
            enrichWithResourceAttributes   = ["*"]
            enrichWithReference            = "applicationInsightsResource"
            replaceResourceIdWithReference = true
            name                           = "otelTracesDataSource"
          }
        ]
        otelLogs = [
          {
            streams                        = local.otel_log_streams
            enrichWithResourceAttributes   = ["*"]
            enrichWithReference            = "applicationInsightsResource"
            replaceResourceIdWithReference = true
            name                           = "otelLogsDataSource"
          }
        ]
      }

      # What the collectors and the API post to.
      directDataSources = {
        otelTraces = [
          {
            streams                        = local.otel_trace_streams
            enrichWithResourceAttributes   = ["*"]
            enrichWithReference            = "applicationInsightsResource"
            replaceResourceIdWithReference = true
            name                           = "otelTracesDataSourceDirect"
          }
        ]
        otelLogs = [
          {
            streams                        = local.otel_log_streams
            enrichWithResourceAttributes   = ["*"]
            enrichWithReference            = "applicationInsightsResource"
            replaceResourceIdWithReference = true
            name                           = "otelLogsDataSourceDirect"
          }
        ]
      }

      destinations = {
        logAnalytics = [
          {
            workspaceResourceId = var.log_analytics_workspace_id
            name                = "myLAW"
          }
        ]
      }

      dataFlows = [
        {
          streams      = concat(local.otel_trace_streams, local.otel_log_streams)
          destinations = ["myLAW"]
        }
      ]
    }
  }

  # azapi surfaces response fields only when exported; the immutable id is in
  # both ingestion URLs.
  response_export_values = ["properties.immutableId"]
}

# --- Ingestion URLs ----------------------------------------------------------
# Microsoft-OTLP-Traces and Microsoft-OTLP-Logs are the fixed entry streams,
# not the DCR's internal ones.
locals {
  dcr_immutable_id = azapi_resource.otlp_dcr.output.properties.immutableId
  otlp_traces_endpoint = format(
    "%s/dataCollectionRules/%s/streams/Microsoft-OTLP-Traces/otlp/v1/traces",
    azurerm_monitor_data_collection_endpoint.otlp.logs_ingestion_endpoint,
    local.dcr_immutable_id,
  )
  otlp_logs_endpoint = format(
    "%s/dataCollectionRules/%s/streams/Microsoft-OTLP-Logs/otlp/v1/logs",
    azurerm_monitor_data_collection_endpoint.otlp.logs_ingestion_endpoint,
    local.dcr_immutable_id,
  )
}

# --- Who may ingest: Monitoring Metrics Publisher on the DCR -----------------
# Ingestion authorizes against the DCR, not App Insights. Both grants are on the
# DCR alone; principal_type is explicit on every role assignment (ADR 0017).

# Every Device's collector signs in as this one app (ADR 0022). Skipped while
# bootstrap has not printed its service principal object id.
resource "azurerm_role_assignment" "device_telemetry_dcr_publisher" {
  count = var.device_telemetry_principal_object_id == "" ? 0 : 1

  scope                = azapi_resource.otlp_dcr.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = var.device_telemetry_principal_object_id
  principal_type       = "ServicePrincipal"
}

# The Function App's managed identity, for the API's /otlp endpoint (#433
# decision 9), which forwards signed-in clients' telemetry here.
resource "azurerm_role_assignment" "function_app_dcr_publisher" {
  scope                = azapi_resource.otlp_dcr.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = var.function_app_principal_id
  principal_type       = "ServicePrincipal"
}
