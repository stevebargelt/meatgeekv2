# Monitoring Module Outputs

output "action_group_id" {
  description = "ID of the action group"
  value       = azurerm_monitor_action_group.main.id
}

output "budget_id" {
  description = "ID of the primary resource-group budget alert"
  value       = azurerm_consumption_budget_resource_group.main.id
}

output "secondary_budget_id" {
  # MG-23: credit_budget is count-guarded (default OFF — a subscription-scoped
  # resource is outside the resource-group boundary the CI apply identity is
  # confined to), so this output is null unless manage_subscription_budget is true.
  description = "ID of the secondary subscription-scope (credit) budget, or null when manage_subscription_budget is false (MG-23 default)"
  value       = one(azurerm_consumption_budget_subscription.credit_budget[*].id)
}

output "diagnostic_setting_ids" {
  description = "Map of diagnostic setting IDs by target resource shorthand"
  value = {
    iot_hub      = azurerm_monitor_diagnostic_setting.iot_hub.id
    cosmos_db    = azurerm_monitor_diagnostic_setting.cosmos_db.id
    function_app = azurerm_monitor_diagnostic_setting.function_app.id
    signalr      = azurerm_monitor_diagnostic_setting.signalr.id
  }
}

output "alert_ids" {
  description = "Map of metric-alert IDs by alert shorthand"
  value = {
    function_failure_rate           = azurerm_monitor_metric_alert.function_failure_rate.id
    cosmos_429_rate                 = azurerm_monitor_metric_alert.cosmos_429_rate.id
    signalr_connection_failure_rate = azurerm_monitor_metric_alert.signalr_connection_failure_rate.id
  }
}

output "log_alert_ids" {
  description = "Map of log search (scheduled query) alert IDs by alert shorthand"
  value = merge({
    ingestion_cap_reached        = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.id
    ingestion_near_cap           = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.id
    device_silent_during_cook    = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.id
    api_success                  = azurerm_monitor_scheduled_query_rules_alert_v2.api_success.id
    lock_screen_activity_updates = azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.id
    reading_to_screen            = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.id
    }, var.browser_rum_enabled ? {
    sign_in_success = azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].id
  } : {})
}

output "workbook_id" {
  description = "ID of the observability workbook stub (content lands in #6)"
  value       = azurerm_application_insights_workbook.main.id
}

output "prometheus_rule_group_ids" {
  description = "Map of Prometheus rule group IDs (on the Azure Monitor workspace) by shorthand"
  value       = var.client_metrics_enabled ? { ios_rum = azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].id } : {}
}
