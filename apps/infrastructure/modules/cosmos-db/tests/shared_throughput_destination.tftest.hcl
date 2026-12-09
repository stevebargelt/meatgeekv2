# Shape of the shared-throughput Cosmos database, on the plan (mocked provider,
# `command = plan` only). It pins the two properties that cannot be repaired after
# creation:
#   1. The temperatures container's partition key stays ["/deviceId"], matching
#      the IoT Hub endpoint (docs/adr/0007-readings-are-partitioned-by-the-authenticated-device.md).
#   2. The shared offer is on the DATABASE and is var.shared_throughput: the
#      equality fails closed if it is removed (a removed optional value plans as
#      unknown, and the condition errors). The input is a manual RU/s that is a
#      multiple of 100, at least 400 and at most the account cap (#844).
# It cannot assert that no container has its own throughput: an unset Optional+
# Computed `throughput` is unknown at plan, which aborts any condition, and `apply`
# is banned. scripts/assert-live-shared-throughput.sh checks that after each apply.
#
# Run:  terraform -chdir=apps/infrastructure/modules/cosmos-db test
# (init the module dir with `terraform init -backend=false` first).
#
# A bracket literal is a tuple, and list == tuple is false under `==`, so the
# expected partition paths are wrapped in tolist(); unique_key.paths is a set (toset()).

mock_provider "azurerm" {}

variables {
  resource_prefix     = "meatgeek-v2-dev"
  environment         = "dev"
  cosmos_account_name = "mgv2-dev-f640e19ae7ab"
  resource_group_name = "meatgeek-v2-dev-rg"
  location            = "westus2"
  shared_throughput   = 400
}

# The single database-level offer: fails closed if removed (unknown errors) or changed.
run "destination_database_carries_a_single_database_level_offer" {
  command = plan

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.throughput == 400
    error_message = "The destination database azurerm_cosmosdb_sql_database.meatgeek_shared must carry a DATABASE-level offer of var.shared_throughput RU/s (400 here). This single shared offer is what lets the destination containers run with no throughput of their own; remove it and each container silently falls back to its own 400 RU/s minimum — the exact ~2000 RU/s defect MG-53 exists to correct."
  }

  assert {
    condition     = output.destination_database_throughput == 400
    error_message = "destination_database_throughput must report the database's offer: the dev apply's live gate expects exactly this value."
  }

  # The destination is a NEW database inside the EXISTING account — not a second
  # azurerm_cosmosdb_account. It must reach azurerm_cosmosdb_account.main by the
  # account's configured name, exactly as the source database does.
  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.name == "${var.resource_prefix}-shared-db"
    error_message = "The destination database name must be the configured literal '${var.resource_prefix}-shared-db' — distinct from the source '${var.resource_prefix}-db', so the destination is strictly additive and never collides with or replaces the source database."
  }

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "The destination database must live in the EXISTING account azurerm_cosmosdb_account.main (reached by the account's configured name), not a newly-introduced second account. MG-53 adds one database to the account that is already there."
  }
}

# The create-only partition key. This is the property tf-static-checks check 20
# cannot see on the destination label, so it is asserted here directly.
run "destination_temperatures_keeps_the_create_only_deviceid_partition_key" {
  command = plan

  assert {
    condition     = azurerm_cosmosdb_sql_container.temperatures_shared.partition_key_paths == tolist(["/deviceId"])
    error_message = "The destination temperatures container azurerm_cosmosdb_sql_container.temperatures_shared MUST partition on /deviceId, matching the IoT Hub Cosmos routing endpoint's partition_key_name = \"deviceId\" (MG-73). A container's partition key path is CREATE-ONLY on Azure — a drift here is an unrepairable mis-partition, and check 20 keys on the source label and cannot see this destination container."
  }

  assert {
    condition     = azurerm_cosmosdb_sql_container.temperatures_shared.partition_key_version == 1
    error_message = "The destination temperatures container must reproduce the source partition_key_version (1). A version drift is a definition drift on a create-only property."
  }

  assert {
    condition     = azurerm_cosmosdb_sql_container.temperatures_shared.default_ttl == 604800
    error_message = "The temperatures container's default_ttl must be 604800 (7 days) in every environment (ADR 0001, #286): every Reading expires 7 days after it is written, in a Cook or not."
  }
}

# The plan-visible shape of all five containers: partition keys, versions, the
# database binding and unique keys.
run "destination_containers_reproduce_the_source_definition_shape" {
  command = plan

  assert {
    condition = alltrue([
      azurerm_cosmosdb_sql_container.devices_shared.partition_key_paths == tolist(["/id"]),
      azurerm_cosmosdb_sql_container.temperatures_shared.partition_key_paths == tolist(["/deviceId"]),
      azurerm_cosmosdb_sql_container.cooks_shared.partition_key_paths == tolist(["/userId"]),
      azurerm_cosmosdb_sql_container.users_shared.partition_key_paths == tolist(["/id"]),
      azurerm_cosmosdb_sql_container.recipes_shared.partition_key_paths == tolist(["/userId"]),
    ])
    error_message = "Every destination container must reproduce its source sibling's partition key path: devices /id, temperatures /deviceId, cooks /userId, users /id, recipes /userId. Partition key paths are create-only; a drift is an unrepairable mis-partition."
  }

  assert {
    condition = alltrue([
      azurerm_cosmosdb_sql_container.devices_shared.partition_key_version == 1,
      azurerm_cosmosdb_sql_container.temperatures_shared.partition_key_version == 1,
      azurerm_cosmosdb_sql_container.cooks_shared.partition_key_version == 1,
      azurerm_cosmosdb_sql_container.users_shared.partition_key_version == 1,
      azurerm_cosmosdb_sql_container.recipes_shared.partition_key_version == 1,
    ])
    error_message = "Every destination container must reproduce the source partition_key_version (1)."
  }

  assert {
    condition = alltrue([
      azurerm_cosmosdb_sql_container.devices_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name,
      azurerm_cosmosdb_sql_container.temperatures_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name,
      azurerm_cosmosdb_sql_container.cooks_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name,
      azurerm_cosmosdb_sql_container.users_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name,
      azurerm_cosmosdb_sql_container.recipes_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name,
    ])
    error_message = "Every destination container must be created under azurerm_cosmosdb_sql_database.meatgeek_shared (the shared-throughput database), not the source database. Living under the shared database is what lets a container share the single database-level offer instead of taking its own dedicated offer."
  }

  assert {
    condition     = one(azurerm_cosmosdb_sql_container.devices_shared.unique_key).paths == toset(["/userId", "/name"])
    error_message = "The destination devices container must reproduce the source unique_key policy (paths /userId + /name). Unique key policy is part of the faithful definition and is create-only on Azure."
  }

  assert {
    condition     = one(azurerm_cosmosdb_sql_container.users_shared.unique_key).paths == toset(["/email"])
    error_message = "The destination users container must reproduce the source unique_key policy (path /email)."
  }
}

# #844: the offer is sized per environment. Dev's is the whole free-tier grant,
# 1000 RU/s, which is also the account cap: it must plan, and on the database.
run "shared_offer_follows_the_input_up_to_the_account_cap" {
  command = plan

  variables {
    shared_throughput = 1000
  }

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.throughput == 1000
    error_message = "shared_throughput = 1000 must reach the database-level offer."
  }

  assert {
    condition     = output.destination_database_throughput == 1000
    error_message = "destination_database_throughput must report 1000 when the offer is 1000."
  }

  assert {
    condition     = one(azurerm_cosmosdb_account.main.capacity).total_throughput_limit == 1000
    error_message = "Raising the shared offer must not move the account cap: it stays at the free-tier grant, 1000 RU/s."
  }
}

# Over the account cap: the account would refuse the offer at apply, so the plan refuses it.
run "shared_offer_over_the_account_cap_is_refused" {
  command = plan

  variables {
    shared_throughput = 1100
  }

  expect_failures = [var.shared_throughput]
}

# Under Cosmos's 400 RU/s database minimum.
run "shared_offer_under_400_is_refused" {
  command = plan

  variables {
    shared_throughput = 300
  }

  expect_failures = [var.shared_throughput]
}

# Manual offers are set in steps of 100 RU/s.
run "shared_offer_off_a_multiple_of_100_is_refused" {
  command = plan

  variables {
    shared_throughput = 450
  }

  expect_failures = [var.shared_throughput]
}
