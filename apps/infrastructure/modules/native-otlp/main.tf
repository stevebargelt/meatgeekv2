# native-otlp module: edge OTLP telemetry to Azure Monitor's native OTLP ingestion.
# Off: the root's enable_native_otlp (default false) count-guards it, so it
# creates nothing. Proposed, and to be reworked by #433:
# docs/adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md.
#
# Data flow when on: edge OTLP -> collector Container App (otlphttp + azure_auth)
# -> DCE / <dcr-immutable-id> / Microsoft-OTLP-Traces / otlp/v1/traces -> DCR
# (Microsoft-OTel-Traces-* streams) -> Log Analytics -> App Insights traces.
# Sources: MS Learn native OTLP ingestion, the AzureMonitorCommunity OTLP_DCE_DCR
# template, the azureauthextension README (`scopes:` must be set explicitly).
# azure_auth as a RECEIVER authenticator has an auth bypass in 0.124.0–0.150.0
# (GHSA-pjv4-3c63-699f): keep the image above 0.150.0 (var.collector_image).
#
# FAIL-CLOSED: the collector has NO ingress block, so no public OTLP listener.
# Do not add one without the ingress decision in #433.

# User-assigned, so the DCR role below can be granted before the app exists.
resource "azurerm_user_assigned_identity" "collector" {
  name                = "${var.resource_prefix}-otel-collector-uai"
  resource_group_name = var.resource_group_name
  location            = var.location
  tags                = var.tags
}

# --- Data Collection Endpoint (DCE) ------------------------------------------
# The logs-ingestion host the exporter targets; azurerm expresses it fine.
resource "azurerm_monitor_data_collection_endpoint" "otlp" {
  name                = "${var.resource_prefix}-otlp-dce"
  resource_group_name = var.resource_group_name
  location            = var.location
  # No public network access toggle is exposed here beyond provider defaults;
  # the DCE is an Azure-side ingestion endpoint (outbound target), not an
  # edge-facing listener — the fail-closed edge boundary is enforced at the
  # collector receiver (loopback-only) + the MG-34 ingress design, not here.
  tags = var.tags
}

# --- Data Collection Rule (DCR) — NATIVE OTLP (azapi) ------------------------
# References App Insights and declares directDataSources.otelTraces over the
# built-in Microsoft-OTel-Traces-* streams, a body azurerm cannot express
# (api-version 2024-03-11, as Microsoft's template). Not yet proven with a live span.
resource "azapi_resource" "otlp_dcr" {
  type      = "Microsoft.Insights/dataCollectionRules@2024-03-11"
  name      = "${var.resource_prefix}-otlp-dcr"
  location  = var.location
  parent_id = var.resource_group_id
  tags      = var.tags

  body = {
    properties = {
      # Bind the DCR to the DCE so ingestion routes through the endpoint above.
      dataCollectionEndpointId = azurerm_monitor_data_collection_endpoint.otlp.id

      # App Insights reference used to enrich + resolve the destination resource
      # for OTLP traces (per the MS ARM template). Named `applicationInsightsResource`
      # and consumed by the otelTraces data source's enrichWithReference below.
      references = {
        applicationInsights = [
          {
            resourceId = var.application_insights_id
            name       = "applicationInsightsResource"
          }
        ]
      }

      # Native-OTLP direct data source over the BUILT-IN OTel trace streams.
      # enrichWithReference/replaceResourceIdWithReference tie spans to the App
      # Insights resource above. Verbatim shape from the MS OTLP_DCE_DCR template.
      directDataSources = {
        otelTraces = [
          {
            streams                        = ["Microsoft-OTel-Traces-Spans", "Microsoft-OTel-Traces-Events", "Microsoft-OTel-Traces-Resources"]
            enrichWithResourceAttributes   = ["*"]
            enrichWithReference            = "applicationInsightsResource"
            replaceResourceIdWithReference = true
            name                           = "otelTracesDataSourceDirect"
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

      # Traces only: there is no otelLogs data source, and a Microsoft-OTel-Logs
      # flow without one can fail DCR validation.
      dataFlows = [
        {
          streams      = ["Microsoft-OTel-Traces-Spans", "Microsoft-OTel-Traces-Events", "Microsoft-OTel-Traces-Resources"]
          destinations = ["myLAW"]
        }
      ]
    }
  }

  # Export the server-computed immutable id so we can build the traces_endpoint
  # URL and expose it as a module output. (azapi surfaces response fields only
  # when explicitly exported.)
  response_export_values = ["properties.immutableId"]

  # The DCE must exist before the DCR binds to it.
  depends_on = [azurerm_monitor_data_collection_endpoint.otlp]
}

# --- Native-OTLP ingestion coordinates ---------------------------------------
#   https://<logs-dce-ingestion-host>/dataCollectionRules/<dcr-immutable-id>/streams/Microsoft-OTLP-Traces/otlp/v1/traces
# Microsoft-OTLP-Traces is the fixed entry stream (not the DCR's internal streams).
locals {
  dcr_immutable_id = azapi_resource.otlp_dcr.output.properties.immutableId
  otlp_traces_endpoint = format(
    "%s/dataCollectionRules/%s/streams/Microsoft-OTLP-Traces/otlp/v1/traces",
    azurerm_monitor_data_collection_endpoint.otlp.logs_ingestion_endpoint,
    local.dcr_immutable_id,
  )
}

# --- RBAC: Monitoring Metrics Publisher SCOPED TO THE DCR --------------------
# DCR ingestion authorizes against the DCR, not App Insights: do not copy the
# Function App's App Insights scope here.
resource "azurerm_role_assignment" "collector_dcr_publisher" {
  scope                = azapi_resource.otlp_dcr.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = azurerm_user_assigned_identity.collector.principal_id
  # principal_type is explicit on every role assignment (ADR 0017).
  principal_type = "ServicePrincipal"
}

# --- Collector Container App -------------------------------------------------
# Pinned contrib collector; config from collector-config.yaml, coordinates by env.
# No ingress block (see the header).
resource "azurerm_container_app" "collector" {
  name                         = "${var.resource_prefix}-otel-collector"
  container_app_environment_id = var.container_app_environment_id
  resource_group_name          = var.resource_group_name
  revision_mode                = "Single"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.collector.id]
  }

  # collector-config.yaml delivered as a Secret-backed file (no secrets in it:
  # Azure values are ${env:...}), read with file() from the repo. Secret names
  # cannot contain dots, so it lands as `collector-config` and --config points at it.
  secret {
    name  = "collector-config"
    value = file("${path.module}/../../otel-collector/collector-config.yaml")
  }

  template {
    # Persistent spool volume backing the collector's file_storage sending_queue
    # (/var/lib/otelcol/file_storage). Azure File share associated to the managed
    # environment under MG-24; storage_name empty until then (module is off).
    volume {
      name         = "otel-file-storage"
      storage_type = "AzureFile"
      storage_name = var.collector_storage_name
    }

    # Secret-backed volume that materializes the collector-config secret as a file
    # (filename == secret name == `collector-config`) under the mount path.
    volume {
      name         = "otel-config"
      storage_type = "Secret"
    }

    container {
      name   = "otel-collector"
      image  = var.collector_image
      cpu    = 0.5
      memory = "1Gi"

      # Point otelcol-contrib at the delivered config file (overrides the image's
      # default CMD of `--config /etc/otelcol-contrib/config.yaml`). The Secret
      # volume mounts `collector-config` (no extension) into this dir.
      args = ["--config", "/etc/otelcol/config/collector-config"]

      # Mount the persistent spool at the path collector-config.yaml expects.
      volume_mounts {
        name = "otel-file-storage"
        path = "/var/lib/otelcol/file_storage"
      }

      # Mount the delivered collector config (Secret volume) at the --config dir.
      volume_mounts {
        name = "otel-config"
        path = "/etc/otelcol/config"
      }

      # Every Azure-specific value is Terraform-emitted (never hand-copied),
      # matching the ${env:...} substitutions in collector-config.yaml.
      env {
        name  = "AZURE_OTLP_UAI_CLIENT_ID"
        value = azurerm_user_assigned_identity.collector.client_id
      }
      # The single ingestion URL from the locals; the stream is fixed inside it.
      env {
        name  = "AZURE_MONITOR_OTLP_TRACES_ENDPOINT"
        value = local.otlp_traces_endpoint
      }
    }
  }

  tags = var.tags

  # These preconditions evaluate only when the module is on: an empty required
  # input fails the plan instead of producing a broken Container App.
  lifecycle {
    precondition {
      condition     = trimspace(var.container_app_environment_id) != ""
      error_message = "enable_native_otlp is true but container_app_environment_id is empty. The Container Apps managed environment (MG-24) must exist and its id be supplied before the flag can activate."
    }
    precondition {
      condition     = trimspace(var.collector_storage_name) != ""
      error_message = "enable_native_otlp is true but collector_storage_name is empty. The Azure File storage association backing the collector's persistent spool (MG-24) must exist and its name be supplied before the flag can activate."
    }
  }

  # The identity + DCR must exist (and the role be granted) before the app runs.
  depends_on = [
    azurerm_role_assignment.collector_dcr_publisher,
    azurerm_user_assigned_identity.collector,
  ]
}
