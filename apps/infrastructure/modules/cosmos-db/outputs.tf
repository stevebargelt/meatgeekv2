# CosmosDB Module Outputs

output "cosmos_account_id" {
  description = "ID of the V2-owned CosmosDB account"
  value       = azurerm_cosmosdb_account.main.id
}

output "cosmos_account_name" {
  description = "Name of the V2-owned CosmosDB account"
  value       = azurerm_cosmosdb_account.main.name
}

output "endpoint" {
  description = "CosmosDB account endpoint"
  value       = azurerm_cosmosdb_account.main.endpoint
}

# No connection string or key outputs: consumers reach Cosmos by identity through
# `endpoint` and a data-plane role assignment.

# =============================================================================
# The shared-throughput database and its containers (the only database). The
# `destination_` prefix is historical; the IoT Hub endpoint and the Function App
# read these outputs through the root.
# =============================================================================

output "destination_database_id" {
  description = "ID of the MG-53 shared-throughput destination database (UNWIRED; MG-62 repoints consumers here)"
  value       = azurerm_cosmosdb_sql_database.meatgeek_shared.id
}

output "destination_database_name" {
  description = "Name of the MG-53 shared-throughput destination database (UNWIRED; MG-62 repoints consumers here)"
  value       = azurerm_cosmosdb_sql_database.meatgeek_shared.name
}

output "destination_database_throughput" {
  description = "Database-level shared throughput (RU/s) on the destination database: the single manual offer every destination container shares (var.shared_throughput)"
  value       = azurerm_cosmosdb_sql_database.meatgeek_shared.throughput
}

output "destination_container_names" {
  description = "Names of the containers under the MG-53 shared-throughput destination database (UNWIRED)"
  value = {
    devices      = azurerm_cosmosdb_sql_container.devices_shared.name
    temperatures = azurerm_cosmosdb_sql_container.temperatures_shared.name
    cooks        = azurerm_cosmosdb_sql_container.cooks_shared.name
    users        = azurerm_cosmosdb_sql_container.users_shared.name
    recipes      = azurerm_cosmosdb_sql_container.recipes_shared.name
    # HAR-74 cook chart read model. Published to the Function App as
    # COSMOSDB_TEMPERATURE_ROLLUPS_CONTAINER_NAME / COSMOSDB_LEASES_CONTAINER_NAME.
    temperature_rollups = azurerm_cosmosdb_sql_container.temperature_rollups_shared.name
    leases              = azurerm_cosmosdb_sql_container.leases_shared.name
  }
}

output "destination_container_ids" {
  description = "Resource IDs of the containers under the MG-53 shared-throughput destination database (UNWIRED). As with container_ids above, reference the id (not a bare resource address) in any future replace_triggered_by."
  value = {
    devices             = azurerm_cosmosdb_sql_container.devices_shared.id
    temperatures        = azurerm_cosmosdb_sql_container.temperatures_shared.id
    cooks               = azurerm_cosmosdb_sql_container.cooks_shared.id
    users               = azurerm_cosmosdb_sql_container.users_shared.id
    recipes             = azurerm_cosmosdb_sql_container.recipes_shared.id
    temperature_rollups = azurerm_cosmosdb_sql_container.temperature_rollups_shared.id
    leases              = azurerm_cosmosdb_sql_container.leases_shared.id
  }
}

output "destination_partition_keys" {
  description = "Partition key paths for each destination container. temperatures MUST be /deviceId to match the IoT Hub Cosmos endpoint's authenticated partition identity (MG-73)."
  value = {
    devices             = "/id"
    temperatures        = "/deviceId"
    cooks               = "/userId"
    users               = "/id"
    recipes             = "/userId"
    temperature_rollups = "/deviceId"
    leases              = "/id"
  }
}

output "environment_info" {
  description = "Environment-specific information"
  value = {
    environment     = var.environment
    database_prefix = var.resource_prefix
    ttl_days        = local.readings_default_ttl_seconds / 86400
  }
}
