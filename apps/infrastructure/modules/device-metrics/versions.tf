# device-metrics module provider requirements.
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    # azapi writes the DCR: azurerm_monitor_data_collection_rule cannot express
    # directDataSources.otelMetrics.
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }
}
