# CosmosDB Module - Creates and OWNS the MeatGeek V2 CosmosDB account
#
# V2 is greenfield: this module CREATES its own Cosmos account inside the V2
# resource group. It never reads, imports, or adopts the V1 shared account.

# Provider requirements (MG-39). An unconstrained module resolves the LATEST
# azurerm on a standalone init — v5.0.1 as of 2026-08-03, a breaking major. This
# codebase targets azurerm 4.x; v5 is a separate, deliberate migration.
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
}

# V2-owned CosmosDB account
resource "azurerm_cosmosdb_account" "main" {
  name                = local.cosmos_account_name
  resource_group_name = var.resource_group_name
  location            = var.location
  offer_type          = "Standard"
  kind                = "GlobalDocumentDB"

  free_tier_enabled                = var.enable_free_tier
  multiple_write_locations_enabled = var.enable_multiple_write_locations

  # Disable local (account-key / connection-string) authentication so the
  # account's inherent computed key attributes (primary_key, connection_strings)
  # — which Terraform stores in state for ANY managed resource — CANNOT
  # authenticate a data-plane request. Access is AAD/RBAC only: the Function App
  # and the IoT Hub identity each hold "Cosmos DB Built-in Data Contributor"
  # (data-plane SQL role assignments in the root module), which keep working with
  # local auth off. This makes the in-state key a present-but-non-authenticating
  # residual, mirroring the App Insights posture (MG-24 ADR). The pre-apply
  # secret-inspection gate rejects this account if this flag is ever removed.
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
    total_throughput_limit = 1000
  }

  tags = var.tags

  # FORCE-NEW / DATA-LOSS NOTE (MG-24). `location` is ForceNew on a Cosmos
  # account: the MG-24 hosting revision sets location = "West US 2", so on an
  # ALREADY-POPULATED environment a region change would destroy+recreate this
  # account and DROP its stored data (temperature history, cooks, sessions).
  #
  # No `prevent_destroy` guard is set here on purpose. V2 is GREENFIELD — there is
  # no data to protect yet, and prevent_destroy is a LITERAL (Terraform cannot
  # env-gate it), so it would be ON for dev and BLOCK the intended greenfield
  # West US 2 recreate that MG-24 requires. Real prod data-loss protection
  # (prod-specific prevent_destroy / backup policy / approval gate for Cosmos AND
  # IoT Hub) is deferred to follow-up ticket MG-35 (MG-25 prod-hardening scope).
}

# =============================================================================
# meatgeek_shared — the shared-throughput database
# =============================================================================
#
# One 400 RU/s offer at the DATABASE level, shared by every container in it (the
# five below and the two read-model containers at the end of this file); no
# container declares its own throughput. Azure cannot convert a dedicated
# container to shared throughput, and a database created without a shared offer
# cannot acquire one later, so the offer is fixed at creation.
# scripts/assert-live-shared-throughput.sh checks the offers and the
# temperatures partition key after each apply.
#
# The composite indexes were copied from the V1 containers and have not been
# redesigned for the routed envelope's fields.

resource "azurerm_cosmosdb_sql_database" "meatgeek_shared" {
  name                = "${var.resource_prefix}-shared-db"
  resource_group_name = azurerm_cosmosdb_account.main.resource_group_name
  account_name        = azurerm_cosmosdb_account.main.name

  # One database-level offer: up to 25 containers share this 400 RU/s pool, so
  # the seven containers below carry no throughput of their own.
  throughput = 400

  # This child reaches azurerm_cosmosdb_account.main through the account's
  # CONFIGURED name (ordering only), so it needs an explicit replace_triggered_by
  # on the account's `.id` to be replaced along with a replaced account. `.id`, not the bare
  # resource, to avoid firing on the account's in-place updates (MG-48 F4).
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

# Destination container: temperatures
#
# CREATE-ONLY PARTITION KEY (MG-73). partition_key_paths MUST stay ["/deviceId"] to
# match the IoT Hub Cosmos routing endpoint's partition_key_name = "deviceId"; a
# container partition path cannot be repaired after creation. The source-contract
# check (tf-static-checks check 20) keys on the SOURCE container label and cannot
# see this differently-labeled destination — scripts/assert-live-shared-throughput.sh
# (MG-53 step 4) and the module tftest (step 2) are what guard this destination's
# partition key.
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
# HAR-74 — cook chart read model: temperature-rollups + leases (CREATE ONLY)
# =============================================================================
#
# Two more containers under the SAME shared-throughput database. Like the five
# above, neither declares throughput or autoscale_settings: both draw on the
# single 400 RU/s database-level offer (the database allows up to 25 containers),
# so the standing cost of adding them is $0. The live shared-throughput gate
# (scripts/assert-live-shared-throughput.sh) asserts neither holds an offer of its
# own.
#
# The API's change-feed trigger (`rollupTemperatures`, apps/api/src/main.ts) folds
# each reading in `temperatures` into per-device, per-hour bucket documents in
# `temperature-rollups`, and the whole-cook chart reads about 13 of those for a
# 12-hour cook instead of ~8,640 raw readings.

# Per-device, per-hour temperature rollup buckets.
#
# No default_ttl on purpose: a chart of a past cook outlives the raw readings' TTL
# in `temperatures`, and one device-hour document is a few KB.
#
# Indexing is narrowed to the only two paths the single query uses:
#   WHERE c.deviceId = @d AND c.hourStart >= @from AND c.hourStart < @to
# Everything else is excluded, which keeps the per-write RU cost of the change-feed
# upserts low.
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

# Lease container for the Functions Cosmos DB (change-feed) trigger.
#
# The trigger authenticates with the Function App's managed identity. Under RBAC
# (local auth is disabled on this account) a data-plane role cannot create
# containers, so the trigger's createLeaseContainerIfNotExists cannot be used and
# Terraform must create the lease container. Partitioned on /id as the Functions
# extension requires; default indexing; no TTL.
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
