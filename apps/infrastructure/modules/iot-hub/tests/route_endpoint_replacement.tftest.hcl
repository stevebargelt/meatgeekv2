# Routes and endpoints in the IoT Hub module: the premise of their replacement
# triggers.
#
# Mocked provider, plan only. A plan-only test starts from empty state, so it
# cannot see a replacement, and replace_triggered_by never appears in plan JSON:
# tf-static-checks.sh check 18 guards the triggers, and their form (`.id`, never
# the bare resource) is docs/adr/0014-replacement-triggers-name-the-parents-id.md.
#
# What this file pins: each route reaches its endpoint, and the Event Hub endpoint
# reaches its namespace and Event Hub, through STATIC LITERALS (endpoint_names,
# entity_path, a name interpolated in endpoint_uri), identical before and after a
# replacement. So the references order but never replace, and each needs its
# trigger. If a name ever derives from something that changes on replacement,
# these assertions fail and the triggers should be revisited.
#
# Run:  terraform -chdir=apps/infrastructure/modules/iot-hub test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}

variables {
  resource_prefix           = "meatgeek-v2-dev"
  global_suffix             = "abc123def456"
  resource_group_name       = "meatgeek-v2-dev-rg"
  location                  = "westus2"
  cosmos_account_endpoint   = "https://mgv2dev.documents.azure.com/"
  cosmos_database_name      = "meatgeek"
  cosmos_container_name     = "temperatures"
  cosmos_database_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlDatabases/meatgeek"
  cosmos_container_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlDatabases/meatgeek/containers/temperatures"
  cosmos_role_assignment_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlRoleAssignments/11111111-1111-1111-1111-111111111111"
}

# Each route must name exactly the endpoint it is paired with, and that endpoint
# name must be the fixed literal. The pairing is what each lifecycle block's
# replace_triggered_by has to mirror; the literal is why it is needed at all.
run "routes_reach_their_endpoints_through_a_static_literal_name" {
  command = plan

  assert {
    condition     = azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage.name == "cosmos-storage"
    error_message = "Cosmos endpoint name must be the fixed literal 'cosmos-storage' — a name that CHANGED on replacement would make the route's config change on its own, and the replace_triggered_by block in main.tf would no longer be the thing carrying replacement across"
  }

  assert {
    condition     = one(azurerm_iothub_route.cosmos.endpoint_names) == "cosmos-storage"
    error_message = "Cosmos route must route to the cosmos-storage endpoint — this is the pairing azurerm_iothub_route.cosmos's replace_triggered_by must name"
  }

  assert {
    condition     = azurerm_iothub_endpoint_eventhub.eventhub_realtime.name == "eventhub-realtime"
    error_message = "Event Hub endpoint name must be the fixed literal 'eventhub-realtime' — same reasoning as the Cosmos endpoint above"
  }

  assert {
    condition     = one(azurerm_iothub_route.eventhub.endpoint_names) == "eventhub-realtime"
    error_message = "Event Hub route must route to the eventhub-realtime endpoint — this is the pairing azurerm_iothub_route.eventhub's replace_triggered_by must name"
  }
}

# The Event Hub endpoint reaches both parents by configured literal, in the two
# shapes a suffix-matching scan misses (entity_path; an interpolation in
# endpoint_uri). So it needs triggers on the namespace and the Event Hub, or the
# Event Hub would be replaced under a live endpoint (IH400111).
run "eventhub_endpoint_reaches_its_parents_through_static_literal_names" {
  command = plan

  assert {
    condition     = azurerm_eventhub.temperature_data.name == "temperature-data"
    error_message = "the Event Hub name must be the fixed literal 'temperature-data' — it is identical before and after the hub is replaced, which is exactly why entity_path below cannot carry replacement on its own"
  }

  assert {
    condition     = azurerm_iothub_endpoint_eventhub.eventhub_realtime.entity_path == azurerm_eventhub.temperature_data.name
    error_message = "the Event Hub endpoint must target azurerm_eventhub.temperature_data — that is the parent azurerm_iothub_endpoint_eventhub.eventhub_realtime's replace_triggered_by must name, and entity_path reaching it by NAME is why the lifecycle block is required rather than optional"
  }

  assert {
    condition     = azurerm_iothub_endpoint_eventhub.eventhub_realtime.endpoint_uri == "sb://${azurerm_eventhub_namespace.main.name}.servicebus.windows.net"
    error_message = "the Event Hub endpoint's endpoint_uri must be built from azurerm_eventhub_namespace.main's configured name — an interpolated name is still a configured literal, so this reference is the second parent pairing the endpoint's replace_triggered_by must name; a scan keyed on bare `<type>.<label>.name` references would miss it entirely"
  }
}
