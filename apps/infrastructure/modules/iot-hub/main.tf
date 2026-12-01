# IoT Hub Module for MeatGeek V2

# azurerm stays on ~> 4.0 until a deliberate v5 upgrade, which is also where
# namespace_id becomes ForceNew. See docs/adr/0013-azurerm-stays-on-4x-until-a-deliberate-upgrade.md.
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

# A child that reaches its parent by a CONFIGURED name (`.name`, `entity_path`, a
# name inside `endpoint_uri`) gets ordering only, never replacement, so each such
# child carries replace_triggered_by on the parent's `.id`, never the bare
# resource. tf-static-checks.sh check 18 derives the pairs from the code. See
# docs/adr/0014-replacement-triggers-name-the-parents-id.md.

# DOCUMENTED EXCEPTION — key/SAS auth stays enabled on the IoT Hub, so its
# shared_access_policy keys are live credentials in state; the secret-inspection
# gate accepts them with a note. See docs/adr/0005-data-service-keys-in-state-are-inert.md.
resource "azurerm_iothub" "main" {
  name                = "${var.resource_prefix}-iothub-${var.global_suffix}"
  resource_group_name = var.resource_group_name
  location            = var.location

  sku {
    name     = var.iot_hub_sku_name
    capacity = var.iot_hub_sku_capacity
  }

  # System-assigned identity enables identity-based auth on custom routing endpoints
  # (Cosmos DB endpoint uses this identity; AAD avoids key rotation).
  identity {
    type = "SystemAssigned"
  }

  tags = var.tags
}

# Event Hub namespace for real-time processing. Local (SAS) auth is off, so the
# auto-created RootManageSharedAccessKey in state cannot authenticate; the IoT Hub
# sends and the Function App receives by managed identity.
resource "azurerm_eventhub_namespace" "main" {
  name                = "${var.resource_prefix}-eventhub-ns-${var.global_suffix}"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku                 = "Standard"
  capacity            = 1

  local_authentication_enabled = false

  tags = var.tags
}

resource "azurerm_eventhub" "temperature_data" {
  name              = "temperature-data"
  namespace_id      = azurerm_eventhub_namespace.main.id
  partition_count   = 2
  message_retention = 1

  # Keep: in azurerm 4.x namespace_id is not ForceNew, so without this trigger a
  # replaced namespace would leave this Event Hub planned as an update. Revisit at
  # v5 (check 18's NON_FORCENEW_ID_ARGS). `.id`, not the bare namespace (ADR 0014).
  lifecycle {
    replace_triggered_by = [azurerm_eventhub_namespace.main.id]
  }
}

# The API's own reader on the temperature-data Event Hub: broadcastTemperature
# pushes each Reading to SignalR from this group, so its checkpoints never compete
# with another reader. Read access is the Function App's existing Data Receiver grant.
resource "azurerm_eventhub_consumer_group" "api_broadcast" {
  name                = "api-broadcast"
  namespace_name      = azurerm_eventhub_namespace.main.name
  eventhub_name       = azurerm_eventhub.temperature_data.name
  resource_group_name = var.resource_group_name

  # Keep: both parents are reached by configured name (ADR 0014). `.id` so an
  # in-place parent update does not recreate this group and reset its checkpoints.
  lifecycle {
    replace_triggered_by = [
      azurerm_eventhub_namespace.main.id,
      azurerm_eventhub.temperature_data.id,
    ]
  }
}

# The API's second reader: the Milestone and Smoker rules (recordTargetsReached).
# Its own group, so its checkpoints and retries never hold back the live push.
resource "azurerm_eventhub_consumer_group" "api_targets" {
  name                = "api-targets"
  namespace_name      = azurerm_eventhub_namespace.main.name
  eventhub_name       = azurerm_eventhub.temperature_data.name
  resource_group_name = var.resource_group_name

  # See api_broadcast: the parents are reached by configured name, so only these
  # triggers plan this group's replacement with theirs (MG-48).
  lifecycle {
    replace_triggered_by = [
      azurerm_eventhub_namespace.main.id,
      azurerm_eventhub.temperature_data.id,
    ]
  }
}

# The IoT Hub's identity sends to the Event Hub ("Azure Event Hubs Data Sender"),
# so the endpoint below needs no SAS rule, connection string or key.
resource "azurerm_role_assignment" "iothub_eventhub_sender" {
  scope                = azurerm_eventhub.temperature_data.id
  role_definition_name = "Azure Event Hubs Data Sender"
  principal_id         = azurerm_iothub.main.identity[0].principal_id
  # principal_type is explicit on every role assignment: the apply identity's ABAC
  # condition matches on it. See docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md.
  principal_type = "ServicePrincipal"
}

# Dependency handle for the Cosmos data-plane role assignment. terraform_data keeps
# the graph acyclic: only the endpoint below, never azurerm_iothub.main, sits
# downstream of the role.
resource "terraform_data" "cosmos_role_ready" {
  input = var.cosmos_role_assignment_id
}

# Dependency handle for the Cosmos routing TARGET: it carries the database and
# container ids, which go unknown when either is replaced, so the endpoint below is
# ordered after they exist and replaced with them. The names the endpoint uses are
# literals that survive a replacement unchanged. The payload is on
# triggers_replace, not input: input would update the handle in place and keep its
# id, so the endpoint's trigger would not fire (ADR 0014). Separate from
# cosmos_role_ready on purpose; do not fold the two together.
resource "terraform_data" "cosmos_target_ready" {
  triggers_replace = {
    database_id  = var.cosmos_database_id
    container_id = var.cosmos_container_id
  }
}

# Custom routing endpoint: Cosmos DB temperatures container (identity-based auth).
# Azure checks the IoT Hub identity's data-plane access when the endpoint is
# created, so it is ordered after the role assignment through cosmos_role_ready.
resource "azurerm_iothub_endpoint_cosmosdb_account" "cosmos_storage" {
  name                = "cosmos-storage"
  iothub_id           = azurerm_iothub.main.id
  resource_group_name = var.resource_group_name

  endpoint_uri   = var.cosmos_account_endpoint
  database_name  = var.cosmos_database_name
  container_name = var.cosmos_container_name

  authentication_type = "identityBased"

  # The routed document is an envelope with the device payload under Body and no
  # top-level deviceId, while the container partitions on /deviceId. The endpoint
  # stamps deviceId from {deviceid}, the identity IoT Hub authenticated: never
  # Body.deviceId, which a device controls. Both values are fixed, not variables.
  # See docs/adr/0007-readings-are-partitioned-by-the-authenticated-device.md.
  partition_key_name     = "deviceId"
  partition_key_template = "{deviceid}"

  # Two preconditions: the data-plane role exists (Azure checks it at creation),
  # and the database and container exist (IH400142).
  depends_on = [terraform_data.cosmos_role_ready, terraform_data.cosmos_target_ready]

  # Keep: depends_on orders but never replaces. This trigger replaces the endpoint
  # when the target is replaced (via the handle's `.id`).
  lifecycle {
    replace_triggered_by = [terraform_data.cosmos_target_ready.id]
  }
}

# Custom routing endpoint: Event Hub for real-time fan-out to Functions. The IoT
# Hub authenticates with its managed identity, so no SAS secret reaches state; the
# role assignment above must exist first.
resource "azurerm_iothub_endpoint_eventhub" "eventhub_realtime" {
  name                = "eventhub-realtime"
  iothub_id           = azurerm_iothub.main.id
  resource_group_name = var.resource_group_name

  authentication_type = "identityBased"
  endpoint_uri        = "sb://${azurerm_eventhub_namespace.main.name}.servicebus.windows.net"
  entity_path         = azurerm_eventhub.temperature_data.name

  depends_on = [azurerm_role_assignment.iothub_eventhub_sender]

  # Keep: `entity_path` and `endpoint_uri` reach their parents by configured name,
  # so without this the Event Hub could be replaced under a live endpoint
  # (IH400111). Completes the cascade namespace -> event hub -> endpoint -> route.
  lifecycle {
    replace_triggered_by = [
      azurerm_eventhub_namespace.main.id,
      azurerm_eventhub.temperature_data.id,
    ]
  }
}

# Parallel route #1: all DeviceMessages → Cosmos (storage of record).
resource "azurerm_iothub_route" "cosmos" {
  name                = "cosmos-storage-route"
  iothub_name         = azurerm_iothub.main.name
  resource_group_name = var.resource_group_name

  source         = "DeviceMessages"
  condition      = "true"
  endpoint_names = [azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage.name]
  enabled        = true

  # Keep: `endpoint_names` and `iothub_name` are configured names, so without this
  # a replaced endpoint or hub leaves the route pointing at nothing (IH400111).
  # `.id`, not the bare resource, so a tag on the hub does not recreate the route.
  lifecycle {
    replace_triggered_by = [
      azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage.id,
      azurerm_iothub.main.id,
    ]
  }
}

# Parallel route #2: all DeviceMessages → Event Hub (real-time path).
resource "azurerm_iothub_route" "eventhub" {
  name                = "eventhub-realtime-route"
  iothub_name         = azurerm_iothub.main.name
  resource_group_name = var.resource_group_name

  source         = "DeviceMessages"
  condition      = "true"
  endpoint_names = [azurerm_iothub_endpoint_eventhub.eventhub_realtime.name]
  enabled        = true

  # Keep: same as the Cosmos route above; this route carries the live telemetry path.
  lifecycle {
    replace_triggered_by = [
      azurerm_iothub_endpoint_eventhub.eventhub_realtime.id,
      azurerm_iothub.main.id,
    ]
  }
}

resource "azurerm_iothub_consumer_group" "functions" {
  name                   = "azure-functions"
  iothub_name            = azurerm_iothub.main.name
  eventhub_endpoint_name = "events"
  resource_group_name    = var.resource_group_name

  # Keep: the hub is reached by configured name. `.id`, so an in-place hub edit does
  # not recreate this group and restart the Function App's trigger from the stream start.
  lifecycle {
    replace_triggered_by = [azurerm_iothub.main.id]
  }
}

resource "azurerm_iothub_consumer_group" "realtime" {
  name                   = "realtime-processing"
  iothub_name            = azurerm_iothub.main.name
  eventhub_endpoint_name = "events"
  resource_group_name    = var.resource_group_name

  # Same hub pairing as the functions consumer group above, on the hub's `.id` for
  # the same two reasons.
  lifecycle {
    replace_triggered_by = [azurerm_iothub.main.id]
  }
}
