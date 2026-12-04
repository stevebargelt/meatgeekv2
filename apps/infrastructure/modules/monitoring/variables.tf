# Monitoring Module Variables

variable "resource_prefix" {
  description = "Prefix for resource names"
  type        = string
}

variable "resource_group_name" {
  description = "Name of the resource group"
  type        = string
}

variable "resource_group_id" {
  description = "Resource id of the workload resource group. Used as the SCOPE of the MG-23 out-of-band-persistence Activity Log alerts — an alert scope is a resource id, not a name, and scoping them to the RG (not the subscription) keeps the detective controls inside the same boundary the CI apply identity is confined to."
  type        = string
}

variable "location" {
  description = "Azure region"
  type        = string
}

variable "log_analytics_workspace_id" {
  description = "Log Analytics Workspace ID"
  type        = string
}

variable "log_analytics_workspace_name" {
  description = "Log Analytics Workspace name (named in the descriptions of the ingestion-cap-reached and ingestion-near-cap log search alerts)"
  type        = string
}

variable "application_insights_id" {
  description = "Application Insights ID"
  type        = string
}

variable "iot_hub_id" {
  description = "IoT Hub ID"
  type        = string
}

variable "cosmos_db_id" {
  description = "CosmosDB account ID"
  type        = string
}

variable "function_app_id" {
  description = "Function App ID"
  type        = string
}

variable "signalr_id" {
  description = "SignalR Service ID"
  type        = string
}

variable "subscription_id" {
  description = "Azure Subscription ID (GUID only; the secondary subscription-scope budget prepends /subscriptions/)"
  type        = string
}

variable "admin_email" {
  description = "Admin email for alerts"
  type        = string
  default     = "admin@example.com"
}

variable "budget_limit" {
  description = "Monthly resource-group budget limit in USD (primary)"
  type        = number
  default     = 100
}

variable "secondary_budget_limit" {
  description = "Monthly subscription-scope secondary budget limit in USD (warning before Azure credit exhausted)"
  type        = number
  default     = 150
}

variable "manage_subscription_budget" {
  description = "Create the SUBSCRIPTION-scoped secondary budget. Default false (MG-23): a subscription-scoped resource cannot be applied by an identity scoped only to the workload resource group, so it is not in the CI-applied graph. Subscription-scoped spend control is an operator/bootstrap concern. See the root variables.tf block comment."
  type        = bool
  default     = false
}

variable "ingestion_cap_gb" {
  description = "Daily ingestion cap (GB/day) configured on the Log Analytics workspace; feeds the ingestion-near-cap log search alert threshold and both ingestion-cap log search alert descriptions"
  type        = number
  default     = 2
}

variable "ingestion_warning_percent" {
  description = "Percent of ingestion_cap_gb at which the ingestion-near-cap log alert warns (billable ingestion over a trailing 24 hours)"
  type        = number
  default     = 80

  validation {
    condition     = var.ingestion_warning_percent >= 1 && var.ingestion_warning_percent <= 99
    error_message = "ingestion_warning_percent must be between 1 and 99."
  }
}

variable "tags" {
  description = "Tags to apply to resources"
  type        = map(string)
  default     = {}
}

# Browser RUM (#433 decision 10, #599): the web app's Application Insights
# resource, where its sign_in_success and reading_to_screen_ms land. A bool
# beside the id because a count must be known at plan, and a web-rum resource
# created in the same apply has no id until it is applied.
variable "browser_rum_enabled" {
  description = "When true, the Sign-in success alert is created and the Reading to screen alert reads the web app's reading_to_screen_ms from browser_rum_application_insights_id. When false, there is no Sign-in success alert and Reading to screen reads the API's meatgeek.reading.push_lag_ms."
  type        = bool
  default     = false
}

variable "browser_rum_application_insights_id" {
  description = "Resource id of the browser-only Application Insights resource (<prefix>-web-rum). Required when browser_rum_enabled is true."
  type        = string
  default     = null

  validation {
    condition     = !var.browser_rum_enabled || var.browser_rum_application_insights_id != null
    error_message = "browser_rum_application_insights_id is required when browser_rum_enabled is true."
  }
}

variable "client_metrics_enabled" {
  description = "When true, creates the ios_rum Prometheus rule group on client_metrics_workspace_id: Sign-in success and Reading to screen from the iOS app's sign_in_success and reading_to_screen_ms (#599), which the API forwards to the Azure Monitor workspace. When false, the iOS app's measurements are not alerted on."
  type        = bool
  default     = false
}

variable "client_metrics_workspace_id" {
  description = "Resource id of the Azure Monitor workspace (<prefix>-amw) that holds the clients' OTLP metrics. Required when client_metrics_enabled is true."
  type        = string
  default     = null

  validation {
    condition     = !var.client_metrics_enabled || var.client_metrics_workspace_id != null
    error_message = "client_metrics_workspace_id is required when client_metrics_enabled is true."
  }
}
