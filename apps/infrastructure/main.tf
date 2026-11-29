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

  # Remote state backend. Left empty for partial configuration: per-environment
  # values (storage account / container / key) are supplied at init time via
  #   terraform init -backend-config=environments/backend-<env>.hcl
  # so dev and prod state can never collide. See the bootstrap runbook.
  backend "azurerm" {}
}

# Configure the Microsoft Azure Provider
provider "azurerm" {
  # No hardcoded subscription. The subscription is resolved from the authenticated
  # environment (ARM_SUBSCRIPTION_ID / OIDC federated credential) or, for local
  # operator runs, from the optional `subscription_id` variable (default null,
  # which lets the provider fall back to the ambient Azure CLI / env context).
  subscription_id = var.subscription_id

  # MG-23 (automated dev GitOps reconciliation, CI-run) — RG-BOUNDARY PRECONDITION.
  # The azurerm ~>4.0 DEFAULT ("legacy") registers resource providers at
  # SUBSCRIPTION scope while the provider is being CONFIGURED — before a single
  # resource is planned. The MG-23 dev apply identity is Contributor scoped ONLY to
  # meatgeek-v2-dev-rg and holds NO subscription-wide permission (that closure is
  # load-bearing for the threat model — see docs/infrastructure/mg23-live-acceptance.md),
  # so provider registration would 403 and every CI apply would fail at configure
  # time. This failure has never been observed because MG-24 (Terraform
  # reconciliation) applied as the OPERATOR, who is subscription-scoped.
  #
  # "none" makes RP registration an EXPLICIT bootstrap/operator PRECONDITION: the
  # required providers (Microsoft.Devices, Microsoft.DocumentDB, Microsoft.Web,
  # Microsoft.SignalRService, Microsoft.Storage, Microsoft.Insights,
  # Microsoft.OperationalInsights, Microsoft.EventHub, Microsoft.App,
  # Microsoft.Consumption, Microsoft.KeyVault) must already be Registered on the subscription before
  # the CI apply runs. Do NOT "fix" a missing-RP apply failure by widening the
  # apply identity to subscription scope — that breaks the closed-escalation-path
  # precondition the MG-23 threat model rests on.
  resource_provider_registrations = "none"

  # NOTE (MG-24): storage_use_azuread is intentionally NOT set, and no terraform
  # principal performs a storage DATA-PLANE operation through the azurerm provider.
  # This required creating BOTH the Functions storage ACCOUNT and its deployment
  # blob container via azapi over the ARM CONTROL PLANE (modules/functions/main.tf).
  # The account had to move to azapi too — NOT just the container — because the
  # azurerm_storage_account RESOURCE performs its OWN shared-key data-plane reads
  # (a blob-service-availability poll on create; queue/blob/share property reads on
  # refresh). With shared_access_key_enabled=false and storage_use_azuread unset
  # those reads 403 (KeyBasedAuthenticationNotPermitted) — proven twice on live
  # Azure (the original Y1 apply and the Flex destroy-refresh). Control-plane
  # creation for both resources keeps shared_access_key_enabled=false viable with
  # NO storage_use_azuread and NO pre-apply data-plane grant for the apply or CI
  # identities, and avoids the provider-wide data-plane side effects the architect
  # flagged. The Function App still reads its package over its OWN managed identity
  # at runtime (that is the app's identity, not the Terraform provider's). See the
  # MG-24 ADR.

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

# Local values for resource naming and tagging
locals {
  # V2 resource naming convention: meatgeek-v2-{environment}-{service}
  # `v2` makes every resource unambiguously the V2 stack so it can never be
  # confused with (or accidentally target) the legacy V1 system. This is the
  # single source of naming, cascaded to every module.
  resource_prefix = "meatgeek-v2-${var.environment}"

  # Common tags applied to all resources.
  # NOTE: no wall-clock-derived tag (previously a CreatedDate built from the
  # current time) — a dynamic value changes on every plan and produces
  # perpetual tag drift on otherwise-unchanged resources.
  common_tags = {
    Project     = "MeatGeek V2"
    Environment = var.environment
    ManagedBy   = "Terraform"
    Repository  = "stevebargelt/meatgeekv2"
  }

  # Location mapping for different environments
  location = var.location

  # Globally-unique Cosmos DB account name for the V2-owned account.
  # Decoupled from resource_prefix (uses a deterministic subscription-derived
  # suffix rather than the human-readable prefix) so it stays globally unique
  # and can never collide with a V1 or third-party account. Deterministic (a
  # subscription-derived hash, no dynamic wall-clock or random function) so it
  # is stable across plans. Cosmos account naming rule: 3-44 chars, lowercase
  # letters/numbers/hyphens.
  cosmos_account_name = "mgv2-${var.environment}-${substr(sha1("${data.azurerm_client_config.current.subscription_id}-cosmos"), 0, 12)}"

  # Globally-unique Functions storage account name — same subscription-derived
  # approach as the Cosmos name so a greenfield apply can never fail on a name
  # collision. Storage account rule: 3-24 chars, lowercase letters/numbers only
  # (NO hyphens). "mgv2" + env (dev|prod) + a 12-char subscription-derived hash
  # keeps it deterministic and comfortably under 24 chars (e.g. mgv2dev<hash> =
  # 19, mgv2prod<hash> = 20).
  functions_storage_account_name = "mgv2${var.environment}${substr(sha1("${data.azurerm_client_config.current.subscription_id}-funcstorage"), 0, 12)}"

  # Deterministic, subscription-derived suffix for GLOBALLY-scoped resource names
  # (Function App, IoT Hub, Event Hubs namespace, SignalR). A greenfield apply in
  # any subscription gets a name that cannot collide with a pre-existing global
  # resource. Deterministic (subscription-derived hash, no wall-clock / random)
  # so it is stable across plans; 12 hex chars keeps every derived name inside
  # Azure's per-service length limits. Threaded to each module as `global_suffix`.
  global_name_suffix = substr(sha1("${data.azurerm_client_config.current.subscription_id}-global"), 0, 12)

  # Globally-unique Key Vault name for the APNs signing key (#241). A vault name
  # is its DNS label: 3-24 characters, letters, digits and hyphens. Same
  # deterministic, subscription-derived approach as the Cosmos and storage names
  # ("mgv2-dev-kv-" + 10 hex = 22 characters, prod 23). Deterministic matters
  # twice here: after a destroy, the soft-deleted vault keeps this name for its
  # 7-day retention, and a recreate must either recover it or wait (see
  # modules/apns-key-vault/main.tf).
  apns_key_vault_name = "mgv2-${var.environment}-kv-${substr(sha1("${data.azurerm_client_config.current.subscription_id}-apns-kv"), 0, 10)}"

  # FULL Terraform-managed Application Insights connection string — including the
  # InstrumentationKey. Microsoft requires the connection string (with the ikey
  # as the destination-resource identifier) as APPLICATIONINSIGHTS_CONNECTION_STRING
  # even under Entra-only ingestion. The ikey is NOT a usable credential here:
  # `local_authentication_enabled = false` on azurerm_application_insights.main
  # (below) forces AAD-only ingestion — the host authenticates with a Monitoring
  # Metrics Publisher AAD token (Authorization=AAD), and an ikey-only client is
  # rejected. This residual is safe ONLY while local auth stays disabled; the
  # pre-apply secret-inspection gate (scripts/tf-plan-secret-inspection.sh)
  # enforces that coupling. nonsensitive() is intentional: with local auth
  # disabled the string is not a credential, and keeping it un-redacted lets the
  # fail-closed gate inspect the accepted residual. See the MG-24 ADR.
  appinsights_connection_string = nonsensitive(azurerm_application_insights.main.connection_string)
}

# Data sources for existing resources (if any)
data "azurerm_client_config" "current" {}

# Resource Group
#
# MG-23 RECOVERY LIMIT — READ BEFORE ASSUMING CI CAN REBUILD DEV.
# The MG-23 apply identity is Contributor scoped ONLY to this resource group, so
# from CI Terraform can only ADOPT an ALREADY-EXISTING meatgeek-v2-<env>-rg (a
# refresh/no-op). It CANNOT create it, and it cannot recreate it after a delete —
# both need a subscription-scoped writer. Creating (or recreating) the resource
# group is an OPERATOR action, per the bootstrap runbook.
#
# Consequence, stated plainly: "CI reconciles dev infrastructure" does NOT imply a
# rebuild capability. If the dev RG or the dev remote state is lost, the GitOps
# loop cannot restore it — recovery is operator-run. See
# docs/infrastructure/mg23-live-acceptance.md.
resource "azurerm_resource_group" "main" {
  name     = "${local.resource_prefix}-rg"
  location = local.location
  tags     = local.common_tags
}

# Log Analytics Workspace for centralized logging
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
  sampling_percentage = 50

  # Disable local (ingestion-key) authentication: telemetry can ONLY be ingested
  # with an Entra (AAD) token. This is what makes the InstrumentationKey inside
  # the connection string a non-credential — it cannot authenticate ingestion.
  # The Function App publishes via its managed identity + the Monitoring Metrics
  # Publisher role assignment below. Do not re-enable without revisiting the
  # secret-in-state posture (MG-24 ADR + tf-plan-secret-inspection.sh gate).
  local_authentication_enabled = false

  tags = merge(local.common_tags, {
    Service = "Monitoring"
  })
}

# IoT Hub Module
module "iot_hub" {
  source = "./modules/iot-hub"

  resource_prefix     = local.resource_prefix
  global_suffix       = local.global_name_suffix
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  iot_hub_sku_name     = var.iot_hub_sku_name
  iot_hub_sku_capacity = var.iot_hub_sku_capacity

  # Parallel routing destinations: direct→Cosmos for storage, EventHub→Functions for real-time fan-out.
  #
  # Names AND ids both cross the boundary (MG-48). The Azure API writes the literal
  # names into the routing endpoint, but a name is a configured literal that is
  # byte-identical before and after its target is destroyed and recreated — so
  # names alone erase, at the boundary, whether the database and container still
  # exist. The ids are computed and change on replacement, which is what gives the
  # endpoint a real dependency on the target existing (terraform_data.cosmos_target_ready
  # in modules/iot-hub/main.tf). The container name is now read from the module
  # too, rather than restated here: Terraform owns that name, and a consumer that
  # spells it out itself is a second source of truth that can silently drift.
  cosmos_account_endpoint = module.cosmos_db.endpoint
  cosmos_database_name    = module.cosmos_db.destination_database_name
  cosmos_container_name   = module.cosmos_db.destination_container_names.temperatures
  cosmos_database_id      = module.cosmos_db.destination_database_id
  cosmos_container_id     = module.cosmos_db.destination_container_ids.temperatures

  # Dependency handle: the Cosmos routing endpoint uses the IoT Hub identity, so
  # it must be created only AFTER that identity holds the data-plane role. Only
  # the endpoint (not azurerm_iothub.main) consumes this, so the graph stays
  # acyclic even though the role assignment itself depends on this module's
  # identity_principal_id output (MG-24).
  cosmos_role_assignment_id = azurerm_cosmosdb_sql_role_assignment.iot_hub_writer.id

  tags = local.common_tags
}

# IoT Hub Device Provisioning Service (HAR-131, goal HAR-130). Devices get their
# IoT Hub identity from it with an X.509 certificate generated on the device, so
# nobody copies a device key. Nothing uses it yet.
#
# Behind var.dps_enabled (default false): dev.tfvars switches it on, prod does
# not, so a prod plan shows no DPS. The DPS links to the hub IDENTITY-BASED, with
# its own system-assigned identity; no hub key or connection string is passed to
# it (see the module header in modules/dps/main.tf).
module "dps" {
  count  = var.dps_enabled ? 1 : 0
  source = "./modules/dps"

  resource_prefix   = local.resource_prefix
  global_suffix     = local.global_name_suffix
  resource_group_id = azurerm_resource_group.main.id
  location          = azurerm_resource_group.main.location

  iot_hub_hostname = module.iot_hub.hostname

  # Dependency handle, the same shape as cosmos_role_assignment_id on
  # module.iot_hub: the linked hub authenticates with the DPS identity, so it is
  # created only after that identity holds IoT Hub Registry Contributor. Only
  # the linked hub consumes this, never the DPS, so the graph stays acyclic even
  # though the role assignment reads this module's identity_principal_id.
  hub_registry_role_assignment_id = one(azurerm_role_assignment.dps_hub_registry_contributor[*].id)

  tags = local.common_tags
}

# Grant the IoT Hub's system-assigned identity Cosmos DB Built-in Data Contributor
# on the V2-OWNED Cosmos account, so the direct route can use AAD auth instead of keys.
# Role definition ID 00000000-0000-0000-0000-000000000002 = "Cosmos DB Built-in Data Contributor"
# (data-plane built-in role; assigned at the account scope).
resource "azurerm_cosmosdb_sql_role_assignment" "iot_hub_writer" {
  resource_group_name = azurerm_resource_group.main.name
  account_name        = module.cosmos_db.cosmos_account_name
  role_definition_id  = "${module.cosmos_db.cosmos_account_id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002"
  principal_id        = module.iot_hub.identity_principal_id
  scope               = module.cosmos_db.cosmos_account_id
}

# CosmosDB Module - CREATES and OWNS the V2 Cosmos account (no V1 dependency).
#
# Contract A (module input interface — Step 2 mirrors this exactly):
#   cosmos_account_name  (string)  globally-unique, Azure-valid account name
#   resource_group_name  (string)  the V2 resource group the account lives in
#   location             (string)  Azure region for the account
#   resource_prefix / environment / free-tier / ttl / tags as before
# The former V1 shared-account adoption inputs are removed — V2 no longer reads
# or adopts the V1 shared Cosmos account; it provisions and owns its own.
module "cosmos_db" {
  source = "./modules/cosmos-db"

  resource_prefix     = local.resource_prefix
  environment         = var.environment
  cosmos_account_name = local.cosmos_account_name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  enable_free_tier     = var.cosmos_enable_free_tier
  temperature_data_ttl = var.temperature_data_ttl_days * 86400 # Convert days to seconds

  tags = local.common_tags
}

# Azure Functions Module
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

  # App-deploy principal → Flex deployment-container Blob Data write (MG-24
  # item 4). The module grants Storage Blob Data Contributor scoped to the
  # deployment container alone so `func publish`/OneDeploy can write the package
  # ZIP; the root additionally grants Website Contributor on the Function App
  # (functions_app_deploy_publisher, below). Both count/var-guarded — empty skips.
  app_deploy_principal_object_id = var.app_deploy_principal_object_id

  # App Insights telemetry wiring — identity-based (AAD). The FULL TF-managed
  # connection string (InstrumentationKey included, per Microsoft's requirement)
  # is passed; the managed identity is granted Monitoring Metrics Publisher below
  # and the host authenticates via Authorization=AAD. The ikey cannot ingest
  # because local_authentication_enabled=false on the AI resource — so this is a
  # non-credential residual, enforced by the pre-apply secret-inspection gate.
  application_insights_connection_string = local.appinsights_connection_string

  # Identity-based service endpoints (NON-SECRET). Runtime authorization is via
  # the Function App's managed identity + the role assignments below.
  #
  # The database NAME travels with the endpoint (MG-51). It comes from the SAME
  # module output that creates the database — the identical source the IoT Hub
  # path above reads — so the two consumers cannot drift and a migration changes
  # the name in ONE place (modules/cosmos-db/main.tf) rather than in each
  # consumer. Restating the literal here would be the second source of truth the
  # iot_hub block's comment already warns against.
  cosmos_account_endpoint = module.cosmos_db.endpoint
  cosmos_database_name    = module.cosmos_db.destination_database_name
  # The cooks CONTAINER name travels the same way as the database name (MG-59):
  # from the SAME module output that creates the container, so the fail-loud
  # cooks adapter and the deployed container cannot drift and a migration renames
  # it in ONE place (modules/cosmos-db/main.tf). Restating the literal "cooks"
  # here would be the second source of truth this block's comments already warn
  # against.
  cooks_container_name = module.cosmos_db.destination_container_names.cooks
  # The devices, temperatures, users and recipes container names travel the
  # same way, from the same output, for the same reason (HAR-19).
  devices_container_name      = module.cosmos_db.destination_container_names.devices
  temperatures_container_name = module.cosmos_db.destination_container_names.temperatures
  users_container_name        = module.cosmos_db.destination_container_names.users
  recipes_container_name      = module.cosmos_db.destination_container_names.recipes
  eventhub_namespace_fqdn     = module.iot_hub.eventhub_namespace_fqdn
  signalr_service_uri         = module.signalr.service_uri

  # The cook chart read model's containers (HAR-74): the per-device, per-hour
  # rollups and the change-feed trigger's lease container. Same source as the
  # entity containers above, for the same reason.
  temperature_rollups_container_name = module.cosmos_db.destination_container_names.temperature_rollups
  leases_container_name              = module.cosmos_db.destination_container_names.leases

  # IoT Hub service endpoint and the live-reading broadcast consumer group
  # (HAR-56, goal HAR-55). Both non-secret. The hostname is where the API writes
  # device twins under its managed identity (functions_iothub_twin_contributor,
  # below). The consumer group is the API's own reader on the temperature-data
  # Event Hub; its trigger connects through the existing
  # IOTHUB_EVENTS__fullyQualifiedNamespace setting and the Azure Event Hubs Data
  # Receiver grant, so it adds no Event Hub setting and no role.
  iothub_service_hostname              = module.iot_hub.hostname
  temperature_broadcast_consumer_group = module.iot_hub.temperature_broadcast_consumer_group_name
  targets_consumer_group               = module.iot_hub.targets_consumer_group_name

  # Where the APNs signing key lives (#241): the vault's URI and the key's name,
  # both non-secret, from the module that creates the vault. Empty where there
  # is no vault (prod), which publishes neither setting.
  apns_key_vault_uri = var.apns_key_vault_enabled ? module.apns_key_vault[0].vault_uri : ""
  apns_key_name      = var.apns_key_vault_enabled ? module.apns_key_vault[0].key_name : ""

  # The rest of what the API needs to call Apple (#243): identifiers, not keys.
  # The key id and team id arrive from the deployment's GitHub secrets
  # (TF_VAR_*), the bundle id and host from the tfvars.
  apns_key_id    = var.apns_key_id
  apns_team_id   = var.apns_team_id
  apns_bundle_id = var.apns_bundle_id
  apns_host      = var.apns_host

  # #252: dev only; 0 publishes nothing.
  live_activity_restart_after_minutes = var.live_activity_restart_after_minutes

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

# --- HAR-15: hand the Function App from azurerm to azapi without recreating it --
#
# The site used to be the azurerm Flex Function App resource (`main`) inside
# module.azure_functions. That provider resource injects a scalar
# AzureWebJobsStorage connection string on every create and update (MG-58 ADR),
# so the module now manages the site and its Easy Auth config as azapi
# resources. The change of owner must NOT recreate the site: a new site would
# get a new system-assigned identity, and every role assignment granted to the
# old principal (Cosmos, Event Hubs, SignalR, App Insights, both storage roles)
# would point at nothing.
#
# So the migration is a custody transfer inside ONE plan:
#   * `removed { destroy = false }` drops the azurerm resource from state and
#     leaves the live site alone (plan action: forget).
#   * `import` adopts that same live site, and its authsettingsV2 config, into
#     the azapi addresses (plan action: import, then an in-place update that
#     PUTs the declared settings collection).
# tf-plan-destroy-guard.sh still protects a `forget` in general. It clears this
# one only because the same plan imports the identical ARM object into another
# address, so the site never leaves Terraform management.
#
# The import ids come from the module (function_app_import_ids), derived from
# THIS environment's resource group and names, never a literal dev id. The
# import runs only where var.adopt_existing_function_app is true: dev, whose
# state holds the azurerm site. Prod state is greenfield, so prod creates the
# azapi site directly and an import there would fail on a site that does not
# exist. Once dev has applied this, the import blocks are no-ops (the address
# is already in state) and can be deleted together with the variable.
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

# --- Function App identity → data-plane RBAC (least privilege, MG-24 S1) -----
# Cosmos DB Built-in Data Contributor (data-plane) on the V2-owned account so
# the Function App reads/writes documents via AAD, not an account key.
resource "azurerm_cosmosdb_sql_role_assignment" "functions_cosmos" {
  resource_group_name = azurerm_resource_group.main.name
  account_name        = module.cosmos_db.cosmos_account_name
  role_definition_id  = "${module.cosmos_db.cosmos_account_id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002"
  principal_id        = module.azure_functions.identity_principal_id
  scope               = module.cosmos_db.cosmos_account_id
}

# MG-23 (automated dev GitOps reconciliation, CI-run) — WHY EVERY
# azurerm_role_assignment IN THIS STACK DECLARES principal_type EXPLICITLY.
#
# The MG-23 dev apply identity holds Role Based Access Control Administrator on
# meatgeek-v2-dev-rg under an ABAC condition (condition-version 2.0) whose WRITE
# clause requires, alongside the allowlisted role-definition GUIDs:
#   PrincipalType ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}
# An ABAC clause over an attribute the request never SENDS does not match, so if
# the azurerm provider omits `principalType` from the roleAssignments PUT body the
# condition fails SHUT and EVERY apply that touches a role assignment is denied.
#
# Declaring principal_type on the resource is the correct fix: it puts the
# attribute in the request deterministically instead of relying on the provider to
# infer it. NEVER "fix" a denied apply by loosening the condition with an
# `!(Exists ...) OR ...` tolerance — that is a one-field bypass: any caller that
# simply omits principalType would then satisfy the clause unconditionally.
# Every principal below is a managed identity or a service principal, which is what
# ServicePrincipal denotes (a managed identity IS a service principal in Entra).
# See docs/infrastructure/mg23-live-acceptance.md (blocking checks B1-B3, T1/T3).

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

# Monitoring Metrics Publisher on the App Insights resource so the Function App
# publishes telemetry with an AAD token (identity-based ingestion) instead of an
# instrumentation/ingestion key. Combined with
# APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD on the app, this
# makes ingestion AAD-only. The FULL App Insights connection string
# (InstrumentationKey included, as the destination-resource identifier Microsoft
# requires) IS in app_settings and the ikey is inherently in Terraform state, but
# it is NON-AUTHENTICATING: local_authentication_enabled=false on the AI resource
# forces Entra-only ingestion, so the ikey cannot ingest. This residual is safe
# ONLY while local auth stays disabled — enforced by the pre-apply secret-
# inspection gate (MG-24 S1). See the MG-24 ADR.
resource "azurerm_role_assignment" "functions_appinsights_publisher" {
  scope                = azurerm_application_insights.main.id
  role_definition_name = "Monitoring Metrics Publisher"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# App-deployment identity → Function App publish RBAC (MG-24 item 4).
# `Website Contributor` scoped to the Function App ALONE so the SEPARATE
# app-deployment SP can run `func publish`. A Reader (the plan identity) cannot
# publish, which is why publishing is a distinct identity with this scoped role.
# Created in the SAME apply as the Function App — closing the sequencing gap
# where the FA only exists post-apply and nothing granted the publish role.
# Guarded by count: when var.app_deploy_principal_object_id is empty (e.g. a bare
# `terraform validate` / plan without the bootstrap-emitted object id) the
# assignment is skipped and the plan still validates. Set the var (from the
# bootstrap coordinate) for any environment you deploy code to. The object id is
# the SP's OBJECT id — created by bootstrap phase 1, BEFORE this apply — so no
# apply-time-computed principal is referenced and the graph stays acyclic.
resource "azurerm_role_assignment" "functions_app_deploy_publisher" {
  count                = var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.azure_functions.function_app_id
  role_definition_name = "Website Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# App-deployment identity → IoT Hub device registry (HAR-39 standing simulated
# device). `IoT Hub Registry Contributor` scoped to the IoT Hub ALONE, not the
# RG. The dev live acceptance job runs as the app-deploy identity under OIDC; it
# CREATES the simulated device identity if it is missing and fetches the
# device's connection string at run time, masked per run. Nothing is stored: no
# hub shared-access policy, no Key Vault, no repo secret.
# Guarded by count on BOTH vars: the grant exists only when a simulated device
# is declared (var.simulated_device_id) AND the app-deploy principal is known.
# Switched off by default. The role is in bootstrap/tf-managed-role-allowlist.tsv,
# but the live ABAC condition on the infra-apply identity only learns it when
# bootstrap.sh is re-run; setting simulated_device_id in a tfvars before that
# re-run fails the dev apply with AuthorizationFailed. Covered by
# tests/simulated_device_registry_grant.tftest.hcl.
resource "azurerm_role_assignment" "simulated_device_registry_contributor" {
  count                = var.simulated_device_id != "" && var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Registry Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# Function App identity → IoT Hub device twins (HAR-56, goal HAR-55). The API
# writes the active cook into each device twin's desired properties under its
# managed identity, so it needs `IoT Hub Twin Contributor` scoped to the IoT Hub
# ALONE, not the RG. Read/write on twins only: no device registry, no device
# keys, no cloud-to-device messages.
# Guarded by count on var.api_device_twin_writer_enabled and switched off by
# default; dev.tfvars switches it on (HAR-64), prod does not. The role is in bootstrap/tf-managed-role-allowlist.tsv, but the live
# ABAC condition on the infra-apply identity only learns it when bootstrap.sh is
# re-run; setting api_device_twin_writer_enabled in a tfvars before that re-run
# fails every dev apply with AuthorizationFailed. Covered by
# tests/api_device_twin_writer_grant.tftest.hcl.
resource "azurerm_role_assignment" "functions_iothub_twin_contributor" {
  count                = var.api_device_twin_writer_enabled ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Twin Contributor"
  principal_id         = module.azure_functions.identity_principal_id
  principal_type       = "ServicePrincipal"
}

# DPS identity → IoT Hub device registry (HAR-131). `IoT Hub Registry
# Contributor` scoped to the IoT Hub ALONE, not the RG: the DPS creates the
# device identities of the devices it provisions. Exists exactly when the DPS
# does. The role was already in bootstrap/tf-managed-role-allowlist.tsv (HAR-41),
# so the live ABAC condition on the infra-apply identity already permits it.
resource "azurerm_role_assignment" "dps_hub_registry_contributor" {
  count                = var.dps_enabled ? 1 : 0
  scope                = module.iot_hub.iot_hub_id
  role_definition_name = "IoT Hub Registry Contributor"
  principal_id         = module.dps[0].identity_principal_id
  principal_type       = "ServicePrincipal"
}

# App-deployment identity → DPS enrollments (HAR-131, goal HAR-130). `Device
# Provisioning Service Data Contributor` scoped to the DPS ALONE, so CI can
# manage enrollments as the app-deploy identity under OIDC. Nothing is stored:
# no DPS shared access policy, no Key Vault, no repo secret.
# Guarded by count on THREE conditions: var.dps_ci_enroller_enabled, the DPS
# existing (var.dps_enabled), and the app-deploy principal being known. Off by
# default and in prod; dev.tfvars switches it on (HAR-137). The role is in
# bootstrap/tf-managed-role-allowlist.tsv, but the live ABAC condition on the
# infra-apply identity only learns it when bootstrap.sh is re-run; setting
# dps_ci_enroller_enabled in a tfvars before that re-run fails every dev apply
# with AuthorizationFailed. Covered by tests/dps.tftest.hcl.
resource "azurerm_role_assignment" "dps_ci_enroller" {
  count                = var.dps_ci_enroller_enabled && var.dps_enabled && var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = module.dps[0].dps_id
  role_definition_name = "Device Provisioning Service Data Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}

# Key Vault for the APNs signing key (#241, spec #237). Dev only: created where
# var.apns_key_vault_enabled is true (dev.tfvars), absent in prod. The vault is
# created EMPTY and stays empty after every apply: the owner imports the key by
# hand, as a non-exportable signing key (docs/infrastructure/apns-key-vault.md),
# so no key material, Apple key id or team id ever passes through Terraform or
# its state. Nothing in this stack needs the key to exist.
#
# The Function App identity's grant on it (Key Vault Crypto User: may sign, may
# never read or export the private key) lives in the module and is switched by
# var.apns_key_signer_enabled, OFF by default. The role is in
# bootstrap/tf-managed-role-allowlist.tsv, but the live ABAC condition on the
# infra-apply identity only learns it when bootstrap.sh is re-run; setting
# apns_key_signer_enabled in a tfvars before that re-run fails every dev apply
# with AuthorizationFailed. Covered by tests/apns_key_vault.tftest.hcl and
# modules/apns-key-vault/tests/.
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

# SignalR Module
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

# Native Azure Monitor OTLP path (MG-33 F1/F3) — DEFAULT-OFF, AUTHORED ONLY.
#
# Authors the OUTBOUND native-OTLP telemetry path: the edge Go services' OTLP
# lands at a central collector Container App that forwards via otlphttp +
# azure_auth (user-assigned MI) to a DCE + native-OTLP DCR, which routes it into
# the workspace-based App Insights trace tables. This REPLACES the collector's former
# `azuremonitor` (Breeze) exporter (see apps/infrastructure/otel-collector).
#
# count-guarded by var.enable_native_otlp (default false): with the flag OFF the
# module is NOT instantiated and creates ZERO net-new resources, so
# `terraform validate`/`plan` here are unchanged. APPLY is additionally gated on
# MG-24 (the Container Apps environment does not exist yet — passed in via
# var.container_app_environment_id), MG-25 (native-OTLP preview acceptance), and
# MG-34 (secure off-VNet edge ingress + live proof). Production activation is a
# deliberate flag flip, NOT a side effect of a normal apply. The
# Monitoring Metrics Publisher role inside the module is scoped to the DCR (NOT
# App Insights — deliberately different from functions_appinsights_publisher).
module "native_otlp" {
  count  = var.enable_native_otlp ? 1 : 0
  source = "./modules/native-otlp"

  resource_prefix     = local.resource_prefix
  resource_group_name = azurerm_resource_group.main.name
  resource_group_id   = azurerm_resource_group.main.id
  location            = azurerm_resource_group.main.location

  # The DCR routes OTLP traces into the workspace-based App Insights tables, so
  # it targets the SAME Log Analytics workspace App Insights is bound to.
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id

  # The native-OTLP DCR references App Insights (references.applicationInsights)
  # to enrich traces and resolve the destination resource.
  application_insights_id = azurerm_application_insights.main.id

  # MG-24 handles: the Container Apps environment + its Azure File storage
  # association. Empty until then; REQUIRED before the flag can be flipped on.
  container_app_environment_id = var.container_app_environment_id
  collector_storage_name       = var.otlp_collector_storage_name

  tags = local.common_tags
}

# Monitoring Module (additional monitoring beyond App Insights)
module "monitoring" {
  source = "./modules/monitoring"

  resource_prefix     = local.resource_prefix
  resource_group_name = azurerm_resource_group.main.name
  # MG-23 F5 detective controls: the Activity Log alerts scope to the RESOURCE
  # GROUP id (an alert scope is a resource id, not a name), so the module needs the
  # id as well as the name.
  resource_group_id = azurerm_resource_group.main.id
  location          = azurerm_resource_group.main.location

  # MG-23 RG boundary: default false, so the subscription-scoped budget is NOT in
  # the graph a resource-group-scoped CI apply identity has to apply. See the
  # variable's block comment in variables.tf.
  manage_subscription_budget = var.manage_subscription_budget

  log_analytics_workspace_id   = azurerm_log_analytics_workspace.main.id
  log_analytics_workspace_name = azurerm_log_analytics_workspace.main.name
  application_insights_id      = azurerm_application_insights.main.id
  iot_hub_id                   = module.iot_hub.iot_hub_id
  cosmos_db_id                 = module.cosmos_db.cosmos_account_id
  function_app_id              = module.azure_functions.function_app_id
  signalr_id                   = module.signalr.signalr_service_id
  subscription_id              = data.azurerm_client_config.current.subscription_id
  ingestion_cap_gb             = var.ingestion_cap_gb
  secondary_budget_limit       = var.secondary_budget_limit
  admin_email                  = var.admin_email
  budget_limit                 = var.budget_limit

  tags = local.common_tags

  depends_on = [
    module.iot_hub,
    module.cosmos_db,
    module.azure_functions,
    module.signalr
  ]
}