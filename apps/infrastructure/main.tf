# MeatGeek V2 Infrastructure - Main Configuration

terraform {
  required_version = ">= 1.9"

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

  # Partial configuration: per-environment values come from
  #   terraform init -backend-config=environments/backend-<env>.hcl
  # so dev and prod state never collide. See the bootstrap runbook.
  backend "azurerm" {}
}

provider "azurerm" {
  # No hardcoded subscription: resolved from ARM_SUBSCRIPTION_ID / OIDC, or the
  # optional `subscription_id` variable for local operator runs.
  subscription_id = var.subscription_id

  # The CI apply identity has no subscription scope, so the provider must not
  # register resource providers. The operator registers each once, by hand
  # (`az provider register --namespace Microsoft.<X>`; bootstrap does not):
  # Microsoft.Devices, DocumentDB, Web, SignalRService, Storage, Insights,
  # OperationalInsights, EventHub, App, Consumption, KeyVault, Monitor. An
  # unregistered one fails the apply. Never fix that by widening
  # the apply identity. See docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md.
  resource_provider_registrations = "none"

  # storage_use_azuread is deliberately unset: no Terraform principal makes a
  # storage data-plane call, because the Functions storage account and container
  # are created by azapi over the control plane. See ADR 0004.

  features {
    resource_group {
      prevent_deletion_if_contains_resources = false
    }

    key_vault {
      purge_soft_delete_on_destroy    = true
      recover_soft_deleted_key_vaults = true
    }
  }
}

provider "azapi" {
  # Configuration options
}

locals {
  # meatgeek-v2-{environment}-{service}: `v2` keeps every resource distinguishable
  # from the V1 system. The single source of naming, passed to every module.
  resource_prefix = "meatgeek-v2-${var.environment}"

  # No wall-clock tag: a value that changes every plan is perpetual drift.
  common_tags = {
    Project     = "MeatGeek V2"
    Environment = var.environment
    ManagedBy   = "Terraform"
    Repository  = "stevebargelt/meatgeekv2"
  }

  # Location mapping for different environments
  location = var.location

  # Globally unique, from a deterministic subscription hash (stable across plans).
  # Cosmos rule: 3-44 lowercase letters, digits and hyphens.
  cosmos_account_name = "mgv2-${var.environment}-${substr(sha1("${data.azurerm_client_config.current.subscription_id}-cosmos"), 0, 12)}"

  # Same approach. Storage rule: 3-24 lowercase letters and digits, no hyphens
  # (mgv2dev<hash> = 19, mgv2prod<hash> = 20).
  functions_storage_account_name = "mgv2${var.environment}${substr(sha1("${data.azurerm_client_config.current.subscription_id}-funcstorage"), 0, 12)}"

  # Deterministic subscription-derived suffix for globally scoped names (Function
  # App, IoT Hub, Event Hubs, SignalR); 12 hex chars fits every length limit.
  global_name_suffix = substr(sha1("${data.azurerm_client_config.current.subscription_id}-global"), 0, 12)

  # A vault name is its DNS label, 3-24 characters. Deterministic matters here: a
  # destroyed vault keeps its name through 7 days of soft delete, so a recreate
  # must recover it or wait (see modules/apns-key-vault/main.tf).
  apns_key_vault_name = "mgv2-${var.environment}-kv-${substr(sha1("${data.azurerm_client_config.current.subscription_id}-apns-kv"), 0, 10)}"

  # The full connection string, ikey included, as Microsoft requires. The ikey is
  # inert while App Insights has local auth off; the secret-inspection gate
  # enforces that coupling, and nonsensitive() lets it inspect the value. See
  # docs/adr/0005-data-service-keys-in-state-are-inert.md.
  appinsights_connection_string = nonsensitive(azurerm_application_insights.main.connection_string)
}

data "azurerm_client_config" "current" {}

# CI can only adopt an existing resource group: the apply identity is bounded by
# it, so creating or recreating the RG (or lost state) is an operator recovery.
# See docs/adr/0015-ci-applies-dev-infrastructure-after-merge.md.
resource "azurerm_resource_group" "main" {
  name     = "${local.resource_prefix}-rg"
  location = local.location
  tags     = local.common_tags
}

# Daily ingestion cap (daily_quota_gb) is the hard guardrail against runaway Azure Monitor cost.
resource "azurerm_log_analytics_workspace" "main" {
  name                = "${local.resource_prefix}-logs"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = var.log_retention_days
  daily_quota_gb      = var.ingestion_cap_gb

  tags = merge(local.common_tags, {
    Service = "Logging"
  })
}

# Application Insights — workspace-based variant. Migration from the classic resource is a destroy+create (one-time event in dev).
resource "azurerm_application_insights" "main" {
  name                = "${local.resource_prefix}-appinsights"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  application_type    = "web"
  retention_in_days   = var.appinsights_retention_days
  workspace_id        = azurerm_log_analytics_workspace.main.id
  sampling_percentage = var.trace_sampling_percentage

  # AAD-only ingestion: this is what makes the ikey in the connection string
  # inert. Do not re-enable without revisiting ADR 0005 and the secret gate.
  local_authentication_enabled = false

  tags = merge(local.common_tags, {
    Service = "Monitoring"
  })
}

# Browser real-user monitoring (#433 decision 8, #592): the web app's
# Application Insights JavaScript SDK sends here. The SDK cannot sign in with
# Entra, so this one resource keeps local auth ON and its connection string
# ships in the web bundle (output browser_rum_connection_string, for the
# Vercel build). Its key is public by design: it can add telemetry to this
# resource, never read any. Nothing else sends here; the API's resource above
# stays Entra only. Same workspace, so a KQL query joins both on trace id.
# The secret-inspection gate allows exactly this address and that output
# (docs/adr/0005-data-service-keys-in-state-are-inert.md). Dev only for now.
resource "azurerm_application_insights" "browser_rum" {
  count = var.browser_rum_enabled ? 1 : 0

  name                = "${local.resource_prefix}-web-rum"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  application_type    = "web"
  retention_in_days   = var.appinsights_retention_days
  workspace_id        = azurerm_log_analytics_workspace.main.id

  # The documented exception in ADR 0005. Never copy this to another resource:
  # the secret gate fails any other App Insights resource with local auth on.
  local_authentication_enabled = true

  tags = merge(local.common_tags, {
    Service = "Monitoring"
  })
}

module "iot_hub" {
  source = "./modules/iot-hub"

  resource_prefix     = local.resource_prefix
  global_suffix       = local.global_name_suffix
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  iot_hub_sku_name     = var.iot_hub_sku_name
  iot_hub_sku_capacity = var.iot_hub_sku_capacity

  # Storage route (direct to Cosmos) and real-time route (Event Hub to Functions).
  # Names AND ids cross the module boundary: names configure the endpoint, ids
  # carry replacement (ADR 0014). The container name comes from the module output,
  # never a literal.
  cosmos_account_endpoint = module.cosmos_db.endpoint
  cosmos_database_name    = module.cosmos_db.destination_database_name
  cosmos_container_name   = module.cosmos_db.destination_container_names.temperatures
  cosmos_database_id      = module.cosmos_db.destination_database_id
  cosmos_container_id     = module.cosmos_db.destination_container_ids.temperatures

  # The Cosmos endpoint is created only after the IoT Hub identity holds the
  # data-plane role; only the endpoint consumes this, so the graph stays acyclic.
  cosmos_role_assignment_id = azurerm_cosmosdb_sql_role_assignment.iot_hub_writer.id

  tags = local.common_tags
}

# IoT Hub Device Provisioning Service: Devices get their hub identity with an
# X.509 certificate generated on the Device
# (docs/adr/0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md).
# On in dev, off in prod (var.dps_enabled). Linked to the hub by identity, no key.
module "dps" {
  count  = var.dps_enabled ? 1 : 0
  source = "./modules/dps"

  resource_prefix   = local.resource_prefix
  global_suffix     = local.global_name_suffix
  resource_group_id = azurerm_resource_group.main.id
  location          = azurerm_resource_group.main.location

  iot_hub_hostname = module.iot_hub.hostname

  # The linked hub is created only after the DPS identity holds IoT Hub Registry
  # Contributor; only the linked hub consumes this, so the graph stays acyclic.
  hub_registry_role_assignment_id = one(azurerm_role_assignment.dps_hub_registry_contributor[*].id)

  tags = local.common_tags
}

# Cosmos DB Built-in Data Contributor (00000000-0000-0000-0000-000000000002) for
# the IoT Hub's identity at account scope, so the direct route needs no key.
resource "azurerm_cosmosdb_sql_role_assignment" "iot_hub_writer" {
  resource_group_name = azurerm_resource_group.main.name
  account_name        = module.cosmos_db.cosmos_account_name
  role_definition_id  = "${module.cosmos_db.cosmos_account_id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002"
  principal_id        = module.iot_hub.identity_principal_id
  scope               = module.cosmos_db.cosmos_account_id
}

# The V2 Cosmos account, created and owned by this stack.
module "cosmos_db" {
  source = "./modules/cosmos-db"

  resource_prefix     = local.resource_prefix
  environment         = var.environment
  cosmos_account_name = local.cosmos_account_name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  enable_free_tier  = var.cosmos_enable_free_tier
  shared_throughput = var.cosmos_shared_throughput

  tags = local.common_tags
}

module "azure_functions" {
  source = "./modules/functions"

  # Published to the app as MEATGEEK_ENVIRONMENT (HAR-17).
  environment = var.environment

  resource_prefix     = local.resource_prefix
  global_suffix       = local.global_name_suffix
  resource_group_name = azurerm_resource_group.main.name
  resource_group_id   = azurerm_resource_group.main.id
  location            = azurerm_resource_group.main.location

  storage_account_name = local.functions_storage_account_name

  # Flex Consumption scale knobs (per-env via tfvars). dev sets always_ready=0
  # (scale-to-zero); prod sets always_ready>=1 (warm baseline).
  instance_memory_in_mb  = var.instance_memory_in_mb
  maximum_instance_count = var.maximum_instance_count
  always_ready           = var.always_ready

  # The module grants the app-deploy principal Blob Data write on the deployment
  # container; the root grants Website Contributor (functions_app_deploy_publisher).
  # Both are skipped when the principal is empty.
  app_deploy_principal_object_id = var.app_deploy_principal_object_id

  # Identity-based ingestion; the ikey in this string is inert (ADR 0005).
  application_insights_connection_string = local.appinsights_connection_string
  trace_sampling_percentage              = var.trace_sampling_percentage

  # Non-secret endpoints; access is by the Function App's identity. The database
  # name comes from the same module output the IoT Hub path reads, never a literal.
  cosmos_account_endpoint = module.cosmos_db.endpoint
  cosmos_database_name    = module.cosmos_db.destination_database_name
  # Container names come from the module that creates them, never a literal.
  cooks_container_name = module.cosmos_db.destination_container_names.cooks
  # The devices, temperatures, users and recipes container names travel the
  # same way, from the same output, for the same reason (HAR-19).
  devices_container_name      = module.cosmos_db.destination_container_names.devices
  temperatures_container_name = module.cosmos_db.destination_container_names.temperatures
  users_container_name        = module.cosmos_db.destination_container_names.users
  recipes_container_name      = module.cosmos_db.destination_container_names.recipes
  eventhub_namespace_fqdn     = module.iot_hub.eventhub_namespace_fqdn
  signalr_service_uri         = module.signalr.service_uri

  # The chart read model's containers, from the same module output.
  temperature_rollups_container_name = module.cosmos_db.destination_container_names.temperature_rollups
  leases_container_name              = module.cosmos_db.destination_container_names.leases

  # Non-secret: the hub hostname (twin writes, functions_iothub_twin_contributor)
  # and the API's consumer groups on the temperature-data Event Hub, which reuse
  # the namespace setting and the existing Data Receiver grant.
  iothub_service_hostname              = module.iot_hub.hostname
  temperature_broadcast_consumer_group = module.iot_hub.temperature_broadcast_consumer_group_name
  targets_consumer_group               = module.iot_hub.targets_consumer_group_name

  # The APNs vault URI and key name; empty where there is no vault (prod).
  apns_key_vault_uri = var.apns_key_vault_enabled ? module.apns_key_vault[0].vault_uri : ""
  apns_key_name      = var.apns_key_vault_enabled ? module.apns_key_vault[0].key_name : ""

  # Apple identifiers, not keys: key id and team id from GitHub secrets
  # (TF_VAR_*), bundle id and host from the tfvars.
  apns_key_id    = var.apns_key_id
  apns_team_id   = var.apns_team_id
  apns_bundle_id = var.apns_bundle_id
  apns_host      = var.apns_host

  # #252: dev only; 0 publishes nothing.
  live_activity_restart_after_minutes = var.live_activity_restart_after_minutes

  # #595: where the API's /otlp endpoint forwards signed-in clients' traces and
  # metrics; empty where that ingestion is off (prod). No cycle: the DCRs need
  # the app's identity only for their role assignments, not to exist.
  otlp_traces_endpoint  = var.enable_native_otlp ? module.native_otlp[0].otlp_traces_endpoint : ""
  otlp_metrics_endpoint = var.device_metrics_enabled ? module.device_metrics[0].otlp_metrics_endpoint : ""

  # S2 HTTP posture — explicit per-environment CORS + optional Entra ID auth.
  cors_allowed_origins            = var.functions_cors_allowed_origins
  auth_active_directory_client_id = var.functions_auth_client_id
  auth_active_directory_tenant_id = var.functions_auth_tenant_id
  auth_allowed_audiences          = var.functions_auth_allowed_audiences
  # CALLING-client allowlist (validates the token's appid/azp — the smoke-test
  # client), NOT the API registration. Default: the Azure CLI public client.
  auth_allowed_client_app_ids = var.functions_auth_allowed_client_app_ids

  tags = local.common_tags

  depends_on = [
    module.cosmos_db,
    module.iot_hub,
    module.signalr
  ]
}

# --- Hand the Function App from azurerm to azapi without recreating it ---------
# `removed { destroy = false }` forgets the old azurerm site and `import` adopts
# the same live site into azapi in one plan, so its identity (and every role
# assignment's principal) survives. Only where var.adopt_existing_function_app is
# true (dev); delete these blocks and the variable once dev has applied (ADR 0004).
removed {
  from = module.azure_functions.azurerm_function_app_flex_consumption.main

  lifecycle {
    destroy = false
  }
}

import {
  for_each = var.adopt_existing_function_app ? toset(["site"]) : toset([])
  to       = module.azure_functions.azapi_resource.function_app
  id       = module.azure_functions.function_app_import_ids.site
}

import {
  for_each = var.adopt_existing_function_app ? toset(["auth"]) : toset([])
  to       = module.azure_functions.azapi_resource.function_app_auth
  id       = module.azure_functions.function_app_import_ids.auth
}

# --- Function App identity → data-plane RBAC --------------------------------
# Cosmos DB Built-in Data Contributor, so the app reads and writes by identity.
resource "azurerm_cosmosdb_sql_role_assignment" "functions_cosmos" {
  resource_group_name = azurerm_resource_group.main.name
  account_name        = module.cosmos_db.cosmos_account_name
  role_definition_id  = "${module.cosmos_db.cosmos_account_id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002"
  principal_id        = module.azure_functions.identity_principal_id
  scope               = module.cosmos_db.cosmos_account_id
}

# Every azurerm_role_assignment declares principal_type = "ServicePrincipal": the
# apply identity's ABAC condition requires PrincipalType, and an omitted attribute
# fails it shut. Never loosen the condition with an `!(Exists ...)` tolerance.
# See docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md.

# Azure Event Hubs Data Receiver on the IoT telemetry namespace so the Function
# App consumes the real-time device stream identity-based (no SAS key).
resource "azurerm_role_assignment" "functions_eventhub_receiver" {
  scope                = module.iot_hub.eventhub_namespace_id
  role_definition_name = "Azure Event Hubs Data Receiver"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# SignalR Service Owner so the Function App negotiates/broadcasts identity-based.
resource "azurerm_role_assignment" "functions_signalr" {
  scope                = module.signalr.signalr_service_id
  role_definition_name = "SignalR Service Owner"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# Monitoring Metrics Publisher on App Insights: the app ingests with an AAD token
# (Authorization=AAD), so the ikey in its settings is inert (ADR 0005).
resource "azurerm_role_assignment" "functions_appinsights_publisher" {
  scope                = azurerm_application_insights.main.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# Website Contributor on the Function App alone, for the separate app-deploy
# principal that publishes the code. Skipped when
# var.app_deploy_principal_object_id is empty; bootstrap creates the principal
# before this apply.
resource "azurerm_role_assignment" "functions_app_deploy_publisher" {
  count                = var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.azure_functions.function_app_id
  role_definition_name = "Website Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# IoT Hub Registry Contributor on the hub alone, for the app-deploy identity that
# creates and reads the simulated Device in live acceptance. Only when a simulated
# Device is declared and the principal is known. Re-run bootstrap before enabling,
# so the apply identity's ABAC allowlist includes the role.
resource "azurerm_role_assignment" "simulated_device_registry_contributor" {
  count                = var.simulated_device_id != "" && var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Registry Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# IoT Hub Twin Contributor on the hub alone, so the API writes each Device's
# active Cook into its twin (twins only: no registry, keys or C2D). On in dev.
# Re-run bootstrap before enabling, so the ABAC allowlist includes the role.
resource "azurerm_role_assignment" "functions_iothub_twin_contributor" {
  count                = var.api_device_twin_writer_enabled ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Twin Contributor"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# IoT Hub Registry Contributor on the hub alone, so the DPS creates the Device
# identities it provisions. Exists exactly when the DPS does.
resource "azurerm_role_assignment" "dps_hub_registry_contributor" {
  count                = var.dps_enabled ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Registry Contributor"
  principal_id         = module.dps[0].identity_principal_id
  principal_type       = "ServicePrincipal"
}

# Device Provisioning Service Data Contributor on the DPS alone, so CI manages
# enrollments as the app-deploy identity. Only when enabled, the DPS exists and
# the principal is known. Re-run bootstrap before enabling (ABAC allowlist).
resource "azurerm_role_assignment" "dps_ci_enroller" {
  count                = var.dps_ci_enroller_enabled && var.dps_enabled && var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.dps[0].dps_id
  role_definition_name = "Device Provisioning Service Data Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# Key Vault for the APNs signing key, dev only. Created empty: the owner imports
# a non-exportable key by hand (docs/infrastructure/apns-key-vault.md), so no key
# material passes through Terraform. The app's signing grant is switched by
# var.apns_key_signer_enabled; re-run bootstrap before enabling (ABAC allowlist).
module "apns_key_vault" {
  count  = var.apns_key_vault_enabled ? 1 : 0
  source = "./modules/apns-key-vault"

  name              = local.apns_key_vault_name
  resource_group_id = azurerm_resource_group.main.id
  location          = azurerm_resource_group.main.location
  tenant_id         = data.azurerm_client_config.current.tenant_id

  signer_principal_id  = module.azure_functions.identity_principal_id
  signer_grant_enabled = var.apns_key_signer_enabled

  tags = local.common_tags
}

module "signalr" {
  source = "./modules/signalr"

  resource_prefix     = local.resource_prefix
  global_suffix       = local.global_name_suffix
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  signalr_sku_name     = var.signalr_sku_name
  signalr_sku_capacity = var.signalr_sku_capacity

  # Explicit per-environment CORS origins (no wildcard).
  cors_allowed_origins = var.signalr_cors_allowed_origins

  tags = local.common_tags
}

# Azure Monitor's native OTLP ingestion for Device traces and logs (#581,
# docs/adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md):
# a DCE and a DCR, and who may write to it. Nothing here listens.
module "native_otlp" {
  count  = var.enable_native_otlp ? 1 : 0
  source = "./modules/native-otlp"

  resource_prefix     = local.resource_prefix
  resource_group_name = azurerm_resource_group.main.name
  resource_group_id   = azurerm_resource_group.main.id
  location            = azurerm_resource_group.main.location

  # The same workspace App Insights is bound to, and App Insights itself as the
  # DCR's enrichment reference.
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
  application_insights_id    = azurerm_application_insights.main.id

  # Monitoring Metrics Publisher on the DCR: every Device's collector (the
  # device-telemetry app, from bootstrap) and the API's /otlp endpoint (the
  # Function App's managed identity).
  device_telemetry_principal_object_id = var.device_telemetry_principal_object_id
  function_app_principal_id            = module.azure_functions.identity_principal_id

  tags = local.common_tags
}

# Device metric ingestion (#433 decision 4, #582): an Azure Monitor workspace and
# the OTLP metrics DCE and DCR, writable by the device-telemetry app and the
# Function App's identity. On in dev (var.device_metrics_enabled).
module "device_metrics" {
  count  = var.device_metrics_enabled ? 1 : 0
  source = "./modules/device-metrics"

  resource_prefix     = local.resource_prefix
  resource_group_name = azurerm_resource_group.main.name
  resource_group_id   = azurerm_resource_group.main.id
  location            = azurerm_resource_group.main.location

  application_insights_id              = azurerm_application_insights.main.id
  function_app_principal_id            = module.azure_functions.identity_principal_id
  device_telemetry_principal_object_id = var.device_telemetry_principal_object_id

  tags = merge(local.common_tags, {
    Service = "Monitoring"
  })
}

# #881: Monitoring Data Reader on the Azure Monitor workspace alone, for the
# app-deploy identity: the iOS Live Proof workflow (logged in as it) checks that
# its run's sign-in reached the workspace, with the PromQL of the iOS rules
# (apps/ios/scripts/sign-in-metrics.mjs). Read only: it cannot write metrics or
# change the workspace. Re-run bootstrap before enabling, so the apply
# identity's ABAC allowlist includes the role.
resource "azurerm_role_assignment" "app_deploy_metrics_reader" {
  count                = var.device_metrics_enabled && var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.device_metrics[0].monitor_workspace_id
  role_definition_name = "Monitoring Data Reader"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

module "monitoring" {
  source = "./modules/monitoring"

  resource_prefix     = local.resource_prefix
  resource_group_name = azurerm_resource_group.main.name
  # The Activity Log alerts are scoped by resource id, so the module needs the id.
  resource_group_id = azurerm_resource_group.main.id
  location          = azurerm_resource_group.main.location

  # Off by default: the subscription-scoped budget stays out of the CI apply's graph.
  manage_subscription_budget = var.manage_subscription_budget

  log_analytics_workspace_id   = azurerm_log_analytics_workspace.main.id
  log_analytics_workspace_name = azurerm_log_analytics_workspace.main.name
  application_insights_id      = azurerm_application_insights.main.id
  # Sign-in success and Reading to screen from the web app's RUM (#599).
  browser_rum_enabled                 = var.browser_rum_enabled
  browser_rum_application_insights_id = one(azurerm_application_insights.browser_rum[*].id)
  # Sign-in success and Reading to screen from the iOS app, in the workspace (#599).
  client_metrics_enabled      = var.device_metrics_enabled
  client_metrics_workspace_id = one(module.device_metrics[*].monitor_workspace_id)
  iot_hub_id                  = module.iot_hub.iot_hub_id
  cosmos_db_id                = module.cosmos_db.cosmos_account_id
  function_app_id             = module.azure_functions.function_app_id
  signalr_id                  = module.signalr.signalr_service_id
  subscription_id             = data.azurerm_client_config.current.subscription_id
  ingestion_cap_gb            = var.ingestion_cap_gb
  secondary_budget_limit      = var.secondary_budget_limit
  admin_email                 = var.admin_email
  budget_limit                = var.budget_limit

  tags = local.common_tags

  depends_on = [
    module.iot_hub,
    module.cosmos_db,
    module.azure_functions,
    module.signalr
  ]
}