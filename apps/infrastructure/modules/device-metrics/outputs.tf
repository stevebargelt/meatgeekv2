# device-metrics module outputs. None is secret: a writer still needs an Entra
# token and Monitoring Metrics Publisher on the DCR.

output "otlp_metrics_endpoint" {
  description = "The collector's otlphttp metrics_endpoint: <DCE metrics host>/datacollectionRules/<DCR immutable id>/streams/Custom-Metrics-Otel/otlp/v1/metrics."
  value       = local.otlp_metrics_endpoint
}

output "monitor_workspace_query_endpoint" {
  description = "The Azure Monitor workspace's PromQL query endpoint, for reading the metrics back."
  value       = azurerm_monitor_workspace.metrics.query_endpoint
}

output "data_collection_rule_id" {
  description = "Resource id of the metrics DCR, the scope of Monitoring Metrics Publisher."
  value       = azapi_resource.metrics_dcr.id
}

output "monitor_workspace_id" {
  description = "Resource id of the Azure Monitor workspace, the scope of the clients' Prometheus alert rules."
  value       = azurerm_monitor_workspace.metrics.id
}
