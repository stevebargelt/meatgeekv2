# IoT Hub Device Provisioning Service module: Devices get their hub identity with
# an X.509 certificate generated on the Device
# (docs/adr/0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md).
#
# azapi, not azurerm_iothub_dps: azurerm 4.x has no `identity` block and can link a
# hub only with a connection string, a live key in state. Here the DPS links to the
# hub by its own managed identity (authenticationType = "SystemAssigned", hub by
# hostName). tf-static-checks.sh check 21 and tests/dps.tftest.hcl refuse any key.
#
# Identity-based linking needs api-version 2026-11-01, which the pinned azapi's
# embedded schema predates, so schema_validation_enabled = false on these two
# resources only (ARM still validates the body). Delete both flags when azapi is
# bumped to 2.14.0 or later.

terraform {
  required_providers {
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }
}

locals {
  dps_type = "Microsoft.Devices/provisioningServices@2026-11-01"

  # The DPS's own settings. Declared once and sent by BOTH resources below; see
  # azapi_update_resource.linked_hub for why the second one restates them.
  dps_sku = {
    name     = "S1"
    capacity = 1
  }
  dps_properties = {
    allocationPolicy = "Hashed"
    # The Pi provisions from a home network, so the global endpoint must be
    # reachable from the internet. Devices still need an enrollment and a
    # certificate the DPS trusts; there are none yet.
    publicNetworkAccess = "Enabled"
  }

  # The ONE linked hub, identity-based. hostName names the hub; there is no
  # connectionString. The DPS identity's IoT Hub Registry Contributor grant on
  # the hub (root main.tf, azurerm_role_assignment.dps_hub_registry_contributor)
  # is what lets it create device identities there.
  linked_hubs = [
    {
      authenticationType    = "SystemAssigned"
      hostName              = var.iot_hub_hostname
      location              = var.location
      applyAllocationPolicy = true
      allocationWeight      = 1
    },
  ]
}

resource "azapi_resource" "dps" {
  type      = local.dps_type
  name      = "${var.resource_prefix}-dps-${var.global_suffix}"
  parent_id = var.resource_group_id
  location  = var.location
  tags      = var.tags

  ignore_casing             = true
  schema_validation_enabled = false

  identity {
    type = "SystemAssigned"
    # As on the Function App: [] keeps principal_id known, so the role assignment
    # that reads it is not planned for replacement.
    identity_ids = []
  }

  # NO iotHubs here, deliberately. The link authenticates with THIS resource's
  # identity, so it can only be made after that identity holds its role on the
  # hub, and the role needs this resource's principal id first. The link is
  # therefore a second step: azapi_update_resource.linked_hub below.
  body = {
    sku        = local.dps_sku
    properties = local.dps_properties
  }

  response_export_values = [
    "properties.idScope",
    "properties.deviceProvisioningHostName",
  ]
}

# Dependency handle for the DPS identity's role on the hub (as cosmos_role_ready in
# modules/iot-hub): only the linked hub sits downstream, so the graph stays acyclic.
resource "terraform_data" "hub_registry_role_ready" {
  input = var.hub_registry_role_assignment_id
}

# The linked hub: azapi_update_resource merges iotHubs into the DPS. It restates
# the DPS's sku, properties and tags so a change to them (which PUTs the DPS body
# without iotHubs) also updates this resource in the same apply and puts the link
# back. A replace_triggered_by would plan a replace, which the destroy guard refuses.
resource "azapi_update_resource" "linked_hub" {
  type        = local.dps_type
  resource_id = azapi_resource.dps.id

  ignore_casing = true

  body = {
    sku        = local.dps_sku
    tags       = var.tags
    properties = merge(local.dps_properties, { iotHubs = local.linked_hubs })
  }

  depends_on = [terraform_data.hub_registry_role_ready]
}
