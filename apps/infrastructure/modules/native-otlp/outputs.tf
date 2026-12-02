# native-otlp module outputs: ingestion coordinates only, nothing secret.

output "dce_logs_ingestion_endpoint" {
  description = "DCE logs-ingestion host both ingestion URLs are built on."
  value       = azurerm_monitor_data_collection_endpoint.otlp.logs_ingestion_endpoint
}

output "dcr_immutable_id" {
  description = "Native-OTLP DCR immutable id, part of both ingestion URLs."
  value       = local.dcr_immutable_id
}

output "dcr_id" {
  description = "Native-OTLP DCR resource id: the scope of the Monitoring Metrics Publisher grants."
  value       = azapi_resource.otlp_dcr.id
}

output "otlp_traces_endpoint" {
  description = "Traces ingestion URL (otlphttp traces_endpoint): https://<dce-host>/dataCollectionRules/<immutable-id>/streams/Microsoft-OTLP-Traces/otlp/v1/traces"
  value       = local.otlp_traces_endpoint
}

output "otlp_logs_endpoint" {
  description = "Logs ingestion URL (otlphttp logs_endpoint): https://<dce-host>/dataCollectionRules/<immutable-id>/streams/Microsoft-OTLP-Logs/otlp/v1/logs"
  value       = local.otlp_logs_endpoint
}
