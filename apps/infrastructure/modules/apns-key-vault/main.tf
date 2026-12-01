# Key Vault for the APNs signing key. The Function App signs its APNs provider
# token (ES256) with a key the owner imports by hand as a sign-only EC P-256 key;
# Terraform never creates, reads or imports it, and an empty vault is the normal
# state after an apply. See docs/infrastructure/apns-key-vault.md.
#
# - azapi, not azurerm_key_vault: azurerm reads certificate contacts over the
#   data plane on every refresh, and no Terraform principal makes data-plane calls.
# - RBAC only, no access policies.
# - Soft delete at the 7-day minimum, purge protection OFF: once on it can never
#   be turned off, and the deterministic name would stay locked after a destroy.
#   Recover or purge is an operator step (deleted vaults are subscription-scoped).
# - Public network access: the Flex app has no VNet and no fixed address, so RBAC
#   on a sign-only key is the boundary.

terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }
}

locals {
  # The one key this vault is for. The owner imports under exactly this name;
  # the app finds it through the APNS_KEY_NAME setting.
  key_name = "apns-auth-key"

  # Composed, not read back, so it is known at plan time and the secret gate sees it.
  vault_uri = "https://${var.name}.vault.azure.net/"
}

resource "azapi_resource" "vault" {
  type      = "Microsoft.KeyVault/vaults@2023-07-01"
  name      = var.name
  parent_id = var.resource_group_id
  location  = var.location
  tags      = var.tags

  body = {
    properties = {
      tenantId = var.tenant_id
      sku = {
        family = "A"
        name   = "standard"
      }

      enableRbacAuthorization = true
      accessPolicies          = []

      enableSoftDelete          = true
      softDeleteRetentionInDays = 7
      # enablePurgeProtection is deliberately ABSENT: ARM refuses `false` on
      # the property, and leaving it out keeps purge protection off. See above.

      enabledForDeployment         = false
      enabledForDiskEncryption     = false
      enabledForTemplateDeployment = false

      publicNetworkAccess = "Enabled"
    }
  }
}

# The Function App identity may sign with the key, never read or export it.
# Key Vault Crypto User is the narrowest built-in role with keys/sign/action; a
# custom role is a roleDefinitions write the CI identity cannot make. What else it
# grants, and why that is acceptable: docs/infrastructure/apns-key-vault.md.
# Scoped to this vault (the key does not exist until the owner imports it).
# Off by default (var.signer_grant_enabled): re-run bootstrap.sh first, so the ABAC
# allowlist includes the role.
resource "azurerm_role_assignment" "signer" {
  count                = var.signer_grant_enabled ? 1 : 0
  scope                = azapi_resource.vault.id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = var.signer_principal_id
  principal_type       = "ServicePrincipal"
}
