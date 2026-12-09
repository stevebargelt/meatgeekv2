# CosmosDB module: creates and owns the V2 Cosmos account in the V2 resource group.

# azurerm stays on ~> 4.0 (docs/adr/0013-azurerm-stays-on-4x-until-a-deliberate-upgrade.md).
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

locals {
  # Azure Cosmos DB account naming rule: 3-44 chars, lowercase letters,
  # numbers and hyphens only. Sanitize the caller-supplied name so the
  # account name is always valid and deterministic (no timestamp/random).
  cosmos_account_name = substr(
    join("", regexall("[a-z0-9-]", lower(var.cosmos_account_name))),
    0,
    44
  )

  # Every Reading's TTL, 7 days. See the comment on the temperatures
  # container's default_ttl and ADR 0001.
  readings_default_ttl_seconds = 604800

  # The account's total provisioned throughput cap, the free-tier grant.
  # var.shared_throughput's validation reads it: an offer above it would fail at
  # apply, so the plan refuses it first.
  account_throughput_limit = 1000
}

resource "azurerm_cosmosdb_account" "main" {
  name                = local.cosmos_account_name
  resource_group_name = var.resource_group_name
  location            = var.location
  offer_type          = "Standard"
  kind                = "GlobalDocumentDB"

  free_tier_enabled                = var.enable_free_tier
  multiple_write_locations_enabled = var.enable_multiple_write_locations

  # Key auth off: the account's keys in state cannot authenticate. The Function
  # App and IoT Hub identities hold Cosmos DB Built-in Data Contributor; the secret
  # gate rejects the account if this flag is removed
  # (docs/adr/0005-data-service-keys-in-state-are-inert.md).
  local_authentication_enabled = false

  consistency_policy {
    consistency_level       = var.consistency_level
    max_interval_in_seconds = var.consistency_level == "BoundedStaleness" ? var.consistency_max_interval_in_seconds : null
    max_staleness_prefix    = var.consistency_level == "BoundedStaleness" ? var.consistency_max_staleness_prefix : null
  }

  # Primary write region for the V2 account.
  geo_location {
    location          = var.location
    failover_priority = 0
    zone_redundant    = false
  }

  # Additional read/failover regions (production only; empty by default).
  dynamic "geo_location" {
    for_each = var.failover_locations
    content {
      location          = geo_location.value.location
      failover_priority = geo_location.value.failover_priority
      zone_redundant    = geo_location.value.zone_redundant
    }
  }

  backup {
    type                = var.backup_policy.type
    interval_in_minutes = var.backup_policy.type == "Periodic" ? var.backup_policy.interval_in_minutes : null
    retention_in_hours  = var.backup_policy.type == "Periodic" ? var.backup_policy.retention_in_hours : null
  }

  # Free-tier ceiling: total provisioned throughput for the whole account is
  # capped at 1000 RU/s, the free-tier grant. total_throughput_limit updates the
  # account in place; it never replaces it.
  capacity {
    total_throughput_limit = local.account_throughput_limit
  }

  tags = var.tags

  # `location` is ForceNew: a region change destroys the account and its data.
  # No prevent_destroy: it cannot be environment-gated. The apply's destroy guard
  # refuses the replacement (docs/adr/0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md).
}

# =============================================================================
# meatgeek_shared — the shared-throughput database
# =============================================================================
# One manual offer at the database level, shared by every container; none
# declares its own. Its size is var.shared_throughput, per environment: dev 1000
# RU/s (the free-tier grant), prod 400. A database created without a shared
# offer cannot acquire one later
# (docs/adr/0006-every-container-shares-one-database-offer.md).
# scripts/assert-live-shared-throughput.sh checks the offers and the temperatures
# partition key after each apply. The composite indexes were copied from the V1
# containers and not redesigned for the routed envelope.

resource "azurerm_cosmosdb_sql_database" "meatgeek_shared" {
  name                = "${var.resource_prefix}-shared-db"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name

  # One database-level offer: up to 25 containers share this pool, so the seven
  # containers below carry no throughput of their own. Manual, never autoscale.
  throughput = var.shared_throughput

  # Reaches the account by configured name: `.id` trigger (docs/adr/0014-replacement-triggers-name-the-parents-id.md).
  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id]
  }
}

# Destination container: devices
resource "azurerm_cosmosdb_sql_container" "devices_shared" {
  name                = "devices"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/id"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/*"
    }

    composite_index {
      index {
        path  = "/userId"
        order = "ascending"
      }
      index {
        path  = "/isActive"
        order = "ascending"
      }
    }
  }

  unique_key {
    paths = ["/userId", "/name"]
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# temperatures. Partition key /deviceId is create-only and must match the IoT Hub
# endpoint's partition_key_name (docs/adr/0007-readings-are-partitioned-by-the-authenticated-device.md);
# assert-live-shared-throughput.sh and the module test guard it.
resource "azurerm_cosmosdb_sql_container" "temperatures_shared" {
  name                = "temperatures"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/deviceId"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above. The source
  # temperatures container carries throughput = 400; that is intentionally NOT
  # reproduced here.

  # Every Reading expires 7 days after it is written, in a Cook or not (ADR
  # 0001, docs/adr/0001-readings-are-short-lived-charts-are-permanent.md). No
  # Reading carries its own ttl: IoT Hub nests the device message under Body,
  # and Cosmos reads a per-item ttl only at the top level. The same in every
  # environment: no variable on purpose.
  default_ttl = local.readings_default_ttl_seconds

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/*"
    }

    # Serves the history and current-reading queries' ORDER BY c.deviceId,
    # enqueued time (temperatures-repository.ts), so a page costs what its own
    # device's readings cost, whatever other devices sent meanwhile (#505).
    # Read by temperatures-repository.emulator.spec.ts.
    composite_index {
      index {
        path  = "/deviceId"
        order = "ascending"
      }
      index {
        path  = "/SystemProperties/\"iothub-enqueuedtime\""
        order = "ascending"
      }
    }

    composite_index {
      index {
        path  = "/deviceId"
        order = "ascending"
      }
      index {
        path  = "/timestamp"
        order = "descending"
      }
    }

    composite_index {
      index {
        path  = "/cookId"
        order = "ascending"
      }
      index {
        path  = "/timestamp"
        order = "descending"
      }
    }
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# Destination container: cooks
resource "azurerm_cosmosdb_sql_container" "cooks_shared" {
  name                = "cooks"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/userId"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/*"
    }

    composite_index {
      index {
        path  = "/userId"
        order = "ascending"
      }
      index {
        path  = "/status"
        order = "ascending"
      }
      index {
        path  = "/startTime"
        order = "descending"
      }
    }

    composite_index {
      index {
        path  = "/userId"
        order = "ascending"
      }
      index {
        path  = "/meatType"
        order = "ascending"
      }
    }
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# Destination container: users
resource "azurerm_cosmosdb_sql_container" "users_shared" {
  name                = "users"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/id"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/*"
    }
  }

  unique_key {
    paths = ["/email"]
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# Destination container: recipes
resource "azurerm_cosmosdb_sql_container" "recipes_shared" {
  name                = "recipes"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/userId"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/*"
    }
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# =============================================================================
# Chart read model: temperature-rollups and leases, on the same shared offer
# (no throughput of their own; the live gate asserts it). rollupTemperatures
# (apps/api/src/main.ts) folds each Reading into per-device, per-hour buckets; a
# 12-hour Cook's chart reads ~13 of them instead of ~8,640 Readings.
# =============================================================================

# Per-device, per-hour rollup buckets. No default_ttl: a past Cook's chart
# outlives its Readings (docs/adr/0001-readings-are-short-lived-charts-are-permanent.md).
# Indexed only on the two paths the one query uses (deviceId, hourStart), which
# keeps the change-feed upserts cheap.
resource "azurerm_cosmosdb_sql_container" "temperature_rollups_shared" {
  name                = "temperature-rollups"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/deviceId"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  indexing_policy {
    indexing_mode = "consistent"

    included_path {
      path = "/deviceId/?"
    }

    included_path {
      path = "/hourStart/?"
    }

    excluded_path {
      path = "/*"
    }
  }

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}

# Lease container for the change-feed trigger. Terraform creates it: under RBAC
# the trigger's identity cannot create containers. Partitioned on /id, as the
# Functions extension requires.
resource "azurerm_cosmosdb_sql_container" "leases_shared" {
  name                = "leases"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.meatgeek_shared.name

  partition_key_paths   = ["/id"]
  partition_key_version = 1
  # No throughput — shared from the database-level offer above.

  lifecycle {
    replace_triggered_by = [azurerm_cosmosdb_account.main.id, azurerm_cosmosdb_sql_database.meatgeek_shared.id]
  }
}
