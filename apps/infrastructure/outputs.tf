# MeatGeek V2 Infrastructure Outputs
#
# No credential, connection string or key is exported: every consumer reaches
# services by identity through the non-secret endpoints and names below. The one
# exception is browser_rum_connection_string, at the end (docs/adr/0005).

output "resource_group_name" {
  description = "Name of the main resource group"
  value       = azurerm_resource_group.main.name
}

output "resource_group_location" {
  description = "Location of the main resource group"
  value       = azurerm_resource_group.main.location
}

# IoT Hub Outputs (non-secret)
output "iot_hub_name" {
  description = "Name of the IoT Hub"
  value       = module.iot_hub.iot_hub_name
}

output "iot_hub_hostname" {
  description = "Hostname of the IoT Hub"
  value       = module.iot_hub.hostname
}

output "eventhub_namespace_fqdn" {
  description = "Fully-qualified Event Hubs namespace hostname (non-secret) for identity-based telemetry access"
  value       = module.iot_hub.eventhub_namespace_fqdn
}

# CosmosDB Outputs (non-secret)
output "cosmos_db_endpoint" {
  description = "CosmosDB endpoint URL (non-secret; access is identity-based)"
  value       = module.cosmos_db.endpoint
}

# Names (not credentials) the post-apply gates resolve from desired state with
# `terraform output`, never a literal: the shared-throughput collector reads the
# account and database back with `az cosmosdb sql ...`.
output "cosmos_account_name" {
  description = "Name of the V2-owned CosmosDB account (non-secret; used by the MG-53 post-create assertion to address the live account)"
  value       = module.cosmos_db.cosmos_account_name
}

output "destination_database_name" {
  description = "Name of the MG-53 shared-throughput destination database (non-secret; the live post-create assertion asserts THIS database carries the single database-level offer)"
  value       = module.cosmos_db.destination_database_name
}

# The RU/s the live post-create assertion expects on that offer
# (--expected-throughput): what Terraform declares, never a literal (#844).
output "destination_database_throughput" {
  description = "Manual RU/s of the shared database-level offer on the destination database (non-secret)"
  value       = module.cosmos_db.destination_database_throughput
}

# HAR-74 cook chart read-model containers (non-secret names). Published so the
# apply run's plan output shows both, and so a later API issue can read them back.
output "temperature_rollups_container_name" {
  description = "Name of the Cosmos container holding per-device, per-hour temperature rollups for the cook chart (non-secret)"
  value       = module.cosmos_db.destination_container_names.temperature_rollups
}

output "leases_container_name" {
  description = "Name of the Cosmos lease container for the Functions change-feed trigger (non-secret)"
  value       = module.cosmos_db.destination_container_names.leases
}

output "function_app_name" {
  description = "Name of the Azure Function App"
  value       = module.azure_functions.function_app_name
}

output "function_app_url" {
  description = "URL of the Azure Function App"
  value       = module.azure_functions.function_app_url
}

output "function_app_hostname" {
  description = "Hostname of the Azure Function App"
  value       = module.azure_functions.hostname
}

# The audience a caller requests a token for (the API App ID URI). Non-secret.
# .github/workflows/app-deploy-dev.yml reads it to mint the acceptance run's
# app-only token as "<audience>/.default". Empty when no audience is configured.
output "functions_auth_audience" {
  description = "API App ID URI the Function App's Easy Auth accepts as token audience (first entry of functions_auth_allowed_audiences; non-secret)"
  value       = try(var.functions_auth_allowed_audiences[0], "")
}

# SignalR Outputs (non-secret)
output "signalr_service_uri" {
  description = "SignalR Service URI (non-secret; access is identity-based)"
  value       = module.signalr.service_uri
}

output "signalr_hostname" {
  description = "SignalR Service hostname"
  value       = module.signalr.hostname
}

# Storage Outputs (from Functions module — name only, non-secret)
output "storage_account_name" {
  description = "Name of the Functions storage account"
  value       = module.azure_functions.storage_account_name
}

# Monitoring Outputs (non-secret)
output "log_analytics_workspace_id" {
  description = "Log Analytics Workspace ID"
  value       = azurerm_log_analytics_workspace.main.id
}

# Development URLs (all non-secret endpoints)
output "development_urls" {
  description = "URLs for development and testing"
  value = {
    api_base_url    = "https://${module.azure_functions.hostname}/api"
    signalr_url     = module.signalr.service_uri
    cosmos_endpoint = module.cosmos_db.endpoint
    app_insights    = "https://portal.azure.com/#@/resource${azurerm_application_insights.main.id}"
  }
}

# The standing simulated Device's id (an id, not a key); empty when unset. The
# acceptance job reads it with iot_hub_name to create the Device and fetch its key.
output "simulated_device_id" {
  description = "IoT Hub device id of the standing simulated device (empty when unset)"
  value       = var.simulated_device_id
}

# IoT Hub Device Provisioning Service (HAR-131). All three are identifiers, not
# credentials. Empty when var.dps_enabled is false.
output "dps_name" {
  description = "Name of the IoT Hub Device Provisioning Service (empty when dps_enabled is false)"
  value       = var.dps_enabled ? module.dps[0].dps_name : ""
}

output "dps_id_scope" {
  description = "ID scope of the DPS, which devices present when they provision (non-secret; empty when dps_enabled is false)"
  value       = var.dps_enabled ? module.dps[0].dps_id_scope : ""
}

output "dps_global_endpoint" {
  description = "Device provisioning host name devices connect to, global.azure-devices-provisioning.net (empty when dps_enabled is false)"
  value       = var.dps_enabled ? module.dps[0].dps_global_endpoint : ""
}

# APNs Key Vault (#241, non-secret). The name is what the owner passes to
# `az keyvault key import --vault-name`; null where there is no vault (prod).
output "apns_key_vault_name" {
  description = "Name of the Key Vault that holds the APNs signing key (null when apns_key_vault_enabled is false)"
  value       = var.apns_key_vault_enabled ? module.apns_key_vault[0].vault_name : null
}

output "apns_key_name" {
  description = "Name the APNs signing key is imported under in that vault (null when apns_key_vault_enabled is false)"
  value       = var.apns_key_vault_enabled ? module.apns_key_vault[0].key_name : null
}

# Device trace and log ingestion (#581): the URLs a collector's otlphttp
# exporter posts to, signed in as the device-telemetry app. Not secret: a POST
# needs a token for a principal holding Monitoring Metrics Publisher on the DCR.
# Null when enable_native_otlp is false.
output "otlp_traces_endpoint" {
  description = "Native OTLP traces ingestion URL (otlphttp traces_endpoint; null when enable_native_otlp is false)"
  value       = one(module.native_otlp[*].otlp_traces_endpoint)
}

output "otlp_logs_endpoint" {
  description = "Native OTLP logs ingestion URL (otlphttp logs_endpoint; null when enable_native_otlp is false)"
  value       = one(module.native_otlp[*].otlp_logs_endpoint)
}

# Device metrics (#582, non-secret: writing needs an Entra token and Monitoring
# Metrics Publisher on the DCR). The URL a Device's collector sets as its
# otlphttp metrics_endpoint, and where to query the metrics back with PromQL.
# Null when device_metrics_enabled is false.
output "device_metrics_otlp_endpoint" {
  description = "OTLP/HTTP metrics URL for a Device's collector: DCE metrics host, DCR immutable id, stream Custom-Metrics-Otel (null when device_metrics_enabled is false)"
  value       = one(module.device_metrics[*].otlp_metrics_endpoint)
}

output "device_metrics_query_endpoint" {
  description = "PromQL query endpoint of the Azure Monitor workspace that stores Device metrics (null when device_metrics_enabled is false)"
  value       = one(module.device_metrics[*].monitor_workspace_query_endpoint)
}

# Browser RUM (#592, docs/adr/0005). The web build's Application Insights
# connection string, for its Vercel environment (the web SDK that reads it is
# #433's next web ticket). It ships in the web bundle, so it is public by design: its key can only add
# telemetry to the browser RUM resource. The only connection string this stack
# outputs; tf-plan-secret-inspection.sh accepts it under this name only, and
# only carrying that resource's key. Marked sensitive because the provider
# marks the attribute so; read it with `terraform output -raw`. Null when
# browser_rum_enabled is false.
output "browser_rum_connection_string" {
  description = "Connection string of the browser-only Application Insights resource, for the web build (public by design; null when browser_rum_enabled is false)"
  value       = one(azurerm_application_insights.browser_rum[*].connection_string)
  sensitive   = true
}
