# device-metrics module variables. The root creates this module only where
# var.device_metrics_enabled is true (dev).

variable "resource_prefix" {
  description = "Prefix for resource names (e.g. meatgeek-v2-dev)."
  type        = string
}

variable "resource_group_name" {
  description = "Name of the resource group every resource here lives in."
  type        = string
}

variable "resource_group_id" {
  description = "Resource id of the same resource group: the azapi DCR's parent_id."
  type        = string
}

variable "location" {
  description = "Azure region. The Azure Monitor workspace, DCE and DCR must share one."
  type        = string
}

variable "application_insights_id" {
  description = "Resource id of the API's Application Insights component. The DCR enriches metrics with it (references.applicationInsights), as Microsoft's OTLP template does."
  type        = string
}

variable "function_app_principal_id" {
  description = "Object id of the Function App's managed identity. Gets Monitoring Metrics Publisher on the DCR, so the API's planned /otlp endpoint (#433 ticket 12, not built yet) can forward client metrics."
  type        = string
}

variable "device_telemetry_principal_object_id" {
  description = "Service principal object id of the meatgeek-v2-<env>-device-telemetry Entra app every Device's collector signs in as. Empty: no grant for it."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Tags for every resource."
  type        = map(string)
  default     = {}
}
