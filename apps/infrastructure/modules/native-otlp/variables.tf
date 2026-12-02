# native-otlp module variables. The module exists only when the root's
# enable_native_otlp is true (count-guarded in ../../main.tf).

variable "resource_prefix" {
  description = "Prefix for resource names (e.g. meatgeek-v2-dev)"
  type        = string
}

variable "resource_group_name" {
  description = "Name of the resource group the DCE and DCR live in"
  type        = string
}

# azapi addresses parents by full resource id, so the DCR needs the id, not the name.
variable "resource_group_id" {
  description = "Resource id of the resource group (parent_id for the azapi native-OTLP DCR)."
  type        = string
}

variable "location" {
  description = "Azure region"
  type        = string
}

variable "application_insights_id" {
  description = "Resource id of the workspace-based Application Insights component the DCR references to enrich spans and log records (references.applicationInsights)."
  type        = string
}

variable "log_analytics_workspace_id" {
  description = "Resource id of the Log Analytics workspace behind App Insights. Spans land in its OTelSpans tables, log records in its OTel logs table, not the classic AppTraces / AppDependencies."
  type        = string
}

variable "device_telemetry_principal_object_id" {
  description = "Service principal OBJECT ID of the meatgeek-v2-<env>-device-telemetry Entra app every Device's collector signs in as. Empty skips its Monitoring Metrics Publisher grant on the DCR."
  type        = string
  default     = ""

  validation {
    condition     = var.device_telemetry_principal_object_id == "" || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.device_telemetry_principal_object_id))
    error_message = "device_telemetry_principal_object_id must be empty or a bare GUID."
  }
}

variable "function_app_principal_id" {
  description = "Principal id of the Function App's system-assigned managed identity; granted Monitoring Metrics Publisher on the DCR for the API's /otlp endpoint."
  type        = string
}

variable "tags" {
  description = "Tags applied to all resources"
  type        = map(string)
  default     = {}
}
