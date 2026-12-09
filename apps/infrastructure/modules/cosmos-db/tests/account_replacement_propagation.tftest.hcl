# Cosmos account and children: the premise of their replacement triggers.
#
# Mocked provider, plan only. A plan-only test starts from empty state, so it
# cannot see a replacement, and replace_triggered_by never appears in plan JSON:
# tf-static-checks.sh check 18 is the guard for the triggers themselves (read its
# exclusion boundary before concluding a reference is covered). See
# docs/adr/0014-replacement-triggers-name-the-parents-id.md.
#
# What this file pins: every child reaches its parent through CONFIGURED values
# (account_name, database_name, and resource_group_name, which check 18 does not
# scan), each a pure function of input variables, so the references order but
# never replace, and each child needs its own `.id` trigger. And the account has
# arguments Azure updates in place, which is why the trigger must be `.id` and
# never the bare resource. If a child ever reaches a parent through a computed
# attribute, these assertions fail (unknown at plan time) and the triggers should
# be revisited.
#
# Run:  terraform -chdir=apps/infrastructure/modules/cosmos-db test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}

variables {
  resource_prefix     = "meatgeek-v2-dev"
  environment         = "dev"
  cosmos_account_name = "mgv2-dev-f640e19ae7ab"
  resource_group_name = "meatgeek-v2-dev-rg"
  location            = "westus2"
  shared_throughput   = 400
}

# The three parent names, each derivable from input variables alone, so each
# survives a replacement unchanged.
run "parent_names_are_configured_values_that_survive_replacement" {
  command = plan

  assert {
    condition     = azurerm_cosmosdb_account.main.name == substr(join("", regexall("[a-z0-9-]", lower(var.cosmos_account_name))), 0, 44)
    error_message = "The Cosmos account name must be a deterministic function of var.cosmos_account_name only. If it ever became computed (Azure-assigned, random-suffixed), children referencing it would change on replacement and would be planned for replacement for free — at which point the replace_triggered_by blocks in main.tf are no longer the thing carrying replacement across and should be re-derived rather than left as dead weight"
  }

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.name == "${var.resource_prefix}-shared-db"
    error_message = "The shared SQL database name must be the configured literal '${var.resource_prefix}-shared-db' — a pure function of input variables, identical before and after a replacement. MG-54 deleted the source database azurerm_cosmosdb_sql_database.meatgeek, so the surviving shared destination subtree is now the live subject of this propagation contract; the historical MG-48 failure (state kept listing a database Azure had destroyed, then IH400142) is what this contract exists to prevent from recurring on the destination"
  }

  assert {
    condition     = azurerm_cosmosdb_account.main.free_tier_enabled == var.enable_free_tier
    error_message = "free_tier_enabled must track var.enable_free_tier. It is CREATE-ONLY on Azure, so this one argument is the trigger for the whole account-replacement scenario this file exists to document — if it ever stops reaching the account, the propagation premise still holds but its most likely cause has been silently disarmed"
  }
}

# The account has arguments Azure updates in place (tags, consistency level,
# backup interval), driven by variables: under a bare trigger, each edit would
# recreate the database and every container. The run variables differ from the
# defaults so each value is shown flowing from its variable.
run "account_carries_in_place_updatable_arguments" {
  command = plan

  variables {
    tags              = { environment = "dev", cost_center = "meatgeek-v2" }
    consistency_level = "Strong"
    backup_policy     = { type = "Periodic", interval_in_minutes = 120, retention_in_hours = 336 }
  }

  assert {
    condition     = azurerm_cosmosdb_account.main.tags == var.tags
    error_message = "The account's tags must be var.tags unchanged. Tags are updated IN PLACE by Azure, so this is the cheapest, most routine edit anyone can make to this account — and under a bare whole-resource replace_triggered_by it would have destroyed and recreated the SQL database and all seven containers, losing every stored document. This assertion is why the lifecycle blocks in main.tf name azurerm_cosmosdb_account.main.id and not azurerm_cosmosdb_account.main"
  }

  assert {
    condition     = one(azurerm_cosmosdb_account.main.consistency_policy).consistency_level == var.consistency_level
    error_message = "consistency_policy.consistency_level must track var.consistency_level. It is an in-place update on Azure, not a force-new: tuning consistency is a normal operational change, and a bare whole-resource trigger would have made it a data-loss event for the database and all seven containers. The account's `.id` is untouched by this edit, which is precisely why the attribute-form trigger does not fire on it"
  }

  assert {
    condition     = one(azurerm_cosmosdb_account.main.backup).interval_in_minutes == var.backup_policy.interval_in_minutes
    error_message = "The periodic backup interval must track var.backup_policy.interval_in_minutes — a third in-place-updatable, variable-driven argument on the same account. Tightening the backup interval is exactly the kind of change someone makes to PROTECT data; under a bare whole-resource trigger it would have destroyed the data instead, which is the sharpest form of the F4 hazard. If this argument ever leaves the account, the hazard argument loses one of its three concrete instances and the preamble should be re-derived, not trimmed"
  }
}

# The database reaches its account by configured name: ordering only, so it needs
# a trigger on the account's `.id`.
run "database_reaches_its_account_through_the_accounts_configured_name" {
  command = plan

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "The shared SQL database must reach the account through azurerm_cosmosdb_account.main.name — a configured value identical before and after replacement. This pairing is what azurerm_cosmosdb_sql_database.meatgeek_shared's replace_triggered_by must name, as azurerm_cosmosdb_account.main.id; without that block Azure destroys the database with the account while Terraform's state keeps listing it"
  }
}

# Every child also reaches the account through its configured resource_group_name
# (a reference to the account, not to a resource group), which no static scan
# sees. If that attribute ever became computed, it would carry replacement itself.
run "children_reach_the_account_through_its_configured_resource_group_name" {
  command = plan

  assert {
    condition     = azurerm_cosmosdb_account.main.resource_group_name == var.resource_group_name
    error_message = "The account's resource_group_name must be var.resource_group_name unchanged — a configured value. This is what makes the eight children's `resource_group_name = azurerm_cosmosdb_account.main.resource_group_name` references ordering-only rather than replacement-carrying. Static check 18 cannot see this shape (the field is excluded by name AND the value's trailing attribute is not `.name`), so if it ever becomes computed this assertion is the only place that will notice"
  }

  assert {
    condition     = azurerm_cosmosdb_sql_database.meatgeek_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name
    error_message = "The shared SQL database reaches azurerm_cosmosdb_account.main through the account's configured resource_group_name — a second, unscanned pairing with the SAME parent as its account_name reference. It is already covered by the database's replace_triggered_by only because that block names the parent's id rather than the attribute the child reads; nothing verifies that coincidence except this assertion"
  }

  assert {
    condition = alltrue([
      azurerm_cosmosdb_sql_container.devices_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.temperatures_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.cooks_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.users_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.recipes_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.temperature_rollups_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
      azurerm_cosmosdb_sql_container.leases_shared.resource_group_name == azurerm_cosmosdb_account.main.resource_group_name,
    ])
    error_message = "All seven destination containers reach azurerm_cosmosdb_account.main through the account's configured resource_group_name. If a container ever sourced its resource group from anywhere else — var.resource_group_name directly, or a different parent — it would stop being paired with the account through this attribute, and the enumeration in this file's preamble would be stale. That silent staleness is how MG-48 broke dev three times"
  }
}

# Each container reaches the account and the shared database by configured name,
# so it needs triggers on both parents' ids: a replaced database is a new, empty one.
run "containers_reach_their_parents_through_configured_names" {
  command = plan

  # --- devices ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.devices_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'devices_shared' must reach the account through azurerm_cosmosdb_account.main.name — a configured value that does not change on replacement, so this reference orders creation but never propagates replacement. azurerm_cosmosdb_sql_container.devices_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.devices_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'devices_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal, so a REPLACED database looks identical from here. azurerm_cosmosdb_sql_container.devices_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by or it is left in state pointing at a database that no longer holds it"
  }

  # --- temperatures ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.temperatures_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'temperatures_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.temperatures_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by. This is the container the IoT Hub Cosmos endpoint writes into after the MG-62 repoint, so a ghost entry here is the IH400142 path"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.temperatures_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'temperatures_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.temperatures_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }

  # --- cooks ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.cooks_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'cooks_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.cooks_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.cooks_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'cooks_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.cooks_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }

  # --- users ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.users_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'users_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.users_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.users_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'users_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.users_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }

  # --- recipes ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.recipes_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'recipes_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.recipes_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.recipes_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'recipes_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.recipes_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }

  # --- temperature-rollups (HAR-74) ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.temperature_rollups_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'temperature_rollups_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.temperature_rollups_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.temperature_rollups_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'temperature_rollups_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.temperature_rollups_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }

  # --- leases (HAR-74) ---
  assert {
    condition     = azurerm_cosmosdb_sql_container.leases_shared.account_name == azurerm_cosmosdb_account.main.name
    error_message = "Container 'leases_shared' must reach the account through azurerm_cosmosdb_account.main.name — configured, unchanged by replacement, ordering only. azurerm_cosmosdb_sql_container.leases_shared must name azurerm_cosmosdb_account.main.id in replace_triggered_by"
  }
  assert {
    condition     = azurerm_cosmosdb_sql_container.leases_shared.database_name == azurerm_cosmosdb_sql_database.meatgeek_shared.name
    error_message = "Container 'leases_shared' must reach the database through azurerm_cosmosdb_sql_database.meatgeek_shared.name — a configured literal that survives the database's replacement, so azurerm_cosmosdb_sql_container.leases_shared must name azurerm_cosmosdb_sql_database.meatgeek_shared.id in replace_triggered_by"
  }
}
