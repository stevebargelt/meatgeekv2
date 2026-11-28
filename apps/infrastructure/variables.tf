# MeatGeek V2 Infrastructure Variables

# Azure Subscription
variable "subscription_id" {
  description = "Azure subscription ID for the V2 stack. Leave null (the default) to resolve it from the authenticated environment (ARM_SUBSCRIPTION_ID / OIDC federated credential). Set explicitly only for local operator runs."
  type        = string
  default     = null
}

# Environment Configuration
variable "environment" {
  description = "Environment name (dev, prod)"
  type        = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "Environment must be one of: dev, prod."
  }
}

variable "location" {
  description = "Azure region for resource deployment"
  type        = string
  default     = "North Central US"
}

# Application Insights Configuration
variable "appinsights_retention_days" {
  description = "Retention period in days for Application Insights data"
  type        = number
  default     = 90
}

# Log Analytics Configuration
variable "log_retention_days" {
  description = "Retention period in days for Log Analytics data"
  type        = number
  default     = 30
}

# IoT Hub Configuration
variable "iot_hub_sku_name" {
  description = "SKU name for IoT Hub"
  type        = string
  default     = "S1"
  validation {
    condition     = contains(["F1", "S1", "S2", "S3"], var.iot_hub_sku_name)
    error_message = "IoT Hub SKU must be one of: F1, S1, S2, S3."
  }
}

variable "iot_hub_sku_capacity" {
  description = "Number of IoT Hub units"
  type        = number
  default     = 1
}

# CosmosDB Configuration - V2 CREATES and OWNS its Cosmos account.
# The account name is derived deterministically in main.tf (local.cosmos_account_name)
# and the account is provisioned inside the V2 resource group by the cosmos-db module,
# so there are no existing/shared-account inputs here anymore.
#
# The former cosmos_database_throughput / cosmos_database_max_throughput inputs are
# REMOVED (MG-48). They reached the module and were consumed only by a cost-estimate
# output — no database-level throughput and no autoscale block was ever provisioned
# from them. Container throughput lives in the module (temperatures = 400 RU/s).
variable "cosmos_enable_free_tier" {
  description = <<-EOT
    Claim the CosmosDB free tier (1000 RU/s + 25 GB free) for this environment's
    account. Azure allows exactly ONE free-tier account per SUBSCRIPTION, so at most
    one environment may set this true — dev holds the slot (MG-48).

    ⚠️ FORCE-NEW: free_tier_enabled is settable only at account CREATION. Changing
    this value DESTROYS AND RECREATES module.cosmos_db.azurerm_cosmosdb_account.main
    and drops its data. Treat a flip as a migration, not a config change.
  EOT
  type        = bool
  default     = false
}

variable "temperature_data_ttl_days" {
  description = "TTL for temperature data in days"
  type        = number
  default     = 90
  validation {
    condition     = var.temperature_data_ttl_days >= 1 && var.temperature_data_ttl_days <= 365
    error_message = "Temperature data TTL must be between 1 and 365 days."
  }
}

# Azure Functions Configuration — FLEX CONSUMPTION (MG-24).
# The former functions_app_service_plan_sku (Y1/EP1) is REMOVED: a single Flex
# Consumption model runs both dev and prod on the fixed FC1 plan, tuned by the
# knobs below instead of a plan SKU.
variable "instance_memory_in_mb" {
  description = "Per-instance memory (MB) for the Flex Consumption plan. Allowed Flex tiers: 512, 2048, 4096."
  type        = number
  default     = 2048
  validation {
    condition     = contains([512, 2048, 4096], var.instance_memory_in_mb)
    error_message = "instance_memory_in_mb must be one of the Flex-supported tiers: 512, 2048, or 4096."
  }
}

variable "maximum_instance_count" {
  description = "Maximum number of instances the Flex Consumption app may scale out to (horizontal ceiling / cost bound)."
  type        = number
  default     = 100
  validation {
    condition     = var.maximum_instance_count >= 1 && var.maximum_instance_count <= 1000
    error_message = "maximum_instance_count must be between 1 and 1000."
  }
}

variable "always_ready" {
  description = "Number of always-ready (pre-warmed) HTTP instances. 0 (dev) => scale-to-zero, ~$0 idle. >=1 (prod) => a warm baseline so the first post-idle request is not cold."
  type        = number
  default     = 0
  validation {
    condition     = var.always_ready >= 0
    error_message = "always_ready must be non-negative (0 = scale-to-zero)."
  }
}

# SignalR Configuration
variable "signalr_sku_name" {
  description = "SKU name for SignalR Service"
  type        = string
  default     = "Free_F1"
  validation {
    condition     = contains(["Free_F1", "Standard_S1"], var.signalr_sku_name)
    error_message = "SignalR SKU must be one of: Free_F1, Standard_S1."
  }
}

variable "signalr_sku_capacity" {
  description = "Capacity for SignalR Service"
  type        = number
  default     = 1
}

# Device Configuration
variable "device_count" {
  description = "Expected number of devices to provision for"
  type        = number
  default     = 10
}

variable "max_daily_messages" {
  description = "Maximum expected daily messages across all devices"
  type        = number
  default     = 100000
}

# HTTP posture (MG-24 S2) — explicit per-environment CORS + optional auth.
variable "functions_cors_allowed_origins" {
  description = "Explicit allowed CORS origins for the Function App (per environment). Empty => no cross-origin browser access. Wildcard '*' is rejected."
  type        = list(string)
  default     = []
  validation {
    condition     = !contains(var.functions_cors_allowed_origins, "*")
    error_message = "Wildcard CORS ('*') is not allowed for the Function App; specify explicit origins per environment."
  }
}

variable "signalr_cors_allowed_origins" {
  description = "Explicit allowed CORS origins for SignalR (per environment). Empty => no cross-origin access. Wildcard '*' is rejected."
  type        = list(string)
  default     = []
  validation {
    condition     = !contains(var.signalr_cors_allowed_origins, "*")
    error_message = "Wildcard CORS ('*') is not allowed for SignalR; specify explicit origins per environment."
  }
}

variable "functions_auth_client_id" {
  description = "Entra ID application client id for Function App App Service Authentication. Empty (default) keeps the Function App in default-DENY (require_authentication with no provider) until the auth design is finalized."
  type        = string
  default     = ""
}

variable "functions_auth_tenant_id" {
  description = "Entra ID tenant id for Function App authentication (only used when functions_auth_client_id is set)."
  type        = string
  default     = ""
}

variable "functions_auth_allowed_audiences" {
  description = "Allowed token audiences for Function App authentication (only used when functions_auth_client_id is set). Carries the API App ID URI (e.g. api://<dev-api-client-id>)."
  type        = list(string)
  default     = []
}

variable "functions_auth_allowed_client_app_ids" {
  description = "Client (CALLING) application ids allowed by the Function App's Easy Auth allowed_applications. This validates the calling client's appid/azp — NOT the API registration (functions_auth_client_id). Defaults to the Azure CLI public client (04b07795-8ddb-461a-bbee-02f9e1bf7b46), which is the caller for `az account get-access-token --scope <API App ID URI>/access_as_user`; override with a dedicated dev client. Each id must be pre-authorized on the dev API registration (bootstrap preAuthorizedApplications). Only used when functions_auth_client_id is set."
  type        = list(string)
  default     = ["04b07795-8ddb-461a-bbee-02f9e1bf7b46"]
}

# App-deployment identity → Function App publish RBAC (MG-24 item 4).
# The SERVICE PRINCIPAL OBJECT ID (not the appId/client id) of the SEPARATE
# app-deployment identity that `func publish` runs as. It is created by the
# bootstrap (Part 1) BEFORE this apply, and the bootstrap emits its object id as
# AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID. Setting it here makes THIS apply create
# the `Website Contributor` role assignment (scoped to the Function App alone)
# in the SAME apply that creates the Function App — so `func publish` works
# immediately after, with no missing post-apply grant step. Left empty (default)
# the assignment is skipped and the plan still validates; REQUIRED for any
# environment you intend to deploy code to.
variable "app_deploy_principal_object_id" {
  description = "Service principal OBJECT ID of the app-deployment identity (bootstrap-emitted AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID). When non-empty, this apply grants it Website Contributor scoped to the Function App alone so `func publish` works post-apply. Empty (default) skips the grant and still validates; required for a deployable environment."
  type        = string
  default     = ""
}

# Security Configuration
variable "allowed_ip_ranges" {
  description = "IP ranges allowed to access resources (CIDR notation)"
  type        = list(string)
  default     = ["0.0.0.0/0"] # Default allows all - should be restricted in production
}

# Backup and Disaster Recovery
variable "enable_backup" {
  description = "Enable automated backups for applicable resources"
  type        = bool
  default     = true
}

variable "backup_retention_days" {
  description = "Number of days to retain backups"
  type        = number
  default     = 7
}

# Cost Management
variable "auto_shutdown_enabled" {
  description = "Enable auto-shutdown for development resources"
  type        = bool
  default     = false
}

variable "budget_limit" {
  description = "Monthly budget limit in USD for cost alerts (resource group scope)"
  type        = number
  default     = 100
}

variable "secondary_budget_limit" {
  description = "Secondary subscription-level budget limit in USD (warning before Azure credit exhausted)"
  type        = number
  default     = 150
}

# MG-23 (automated dev GitOps reconciliation, CI-run) — THE RG BOUNDARY, MADE REAL.
#
# azurerm_consumption_budget_subscription.credit_budget (modules/monitoring) is
# scoped to /subscriptions/<id>. Writing it needs a SUBSCRIPTION-scoped writer. The
# MG-23 dev apply identity is Contributor scoped ONLY to meatgeek-v2-dev-rg, so
# with this budget unguarded the CI apply could not apply this configuration AT
# ALL — it would fail with AuthorizationFailed partway through, leaving partial
# state.
#
# The fix belongs in the GRAPH, not in the identity. Widening the apply SP to
# subscription scope would break the closed-escalation-path precondition the whole
# MG-23 threat model rests on (NO Microsoft Graph, NO subscription scope, state
# account in the SEPARATE meatgeek-v2-tfstate-rg). So the subscription budget is
# count-guarded OFF by default and subscription-scoped spend control becomes a
# BOOTSTRAP/OPERATOR concern, exactly like resource-group creation and resource-
# provider registration.
#
# THE BOUNDARY, STATED ONCE: the CI apply is authoritative for resources INSIDE
# meatgeek-v2-<env>-rg and NOTHING ELSE. Anything subscription-scoped is operator
# territory. Adding another subscription-scoped resource to this graph re-breaks
# the CI apply — count-guard it the same way.
#
# ⚠️  FLIPPING THIS OFF FOR AN ENVIRONMENT THAT ALREADY APPLIED IT PLANS A DESTROY.
# dev applied under MG-24, so credit_budget IS in dev state. Before activating the
# MG-23 loop the operator must EITHER let one operator-run apply destroy it, OR —
# preferred, because it keeps the spend alert alive while moving ownership out of
# CI's authority — drop it from state without touching Azure:
#   terraform state rm 'module.monitoring.azurerm_consumption_budget_subscription.credit_budget'
# Doing neither means the first CI apply plans a delete and the destroy circuit-
# breaker in .github/workflows/infra-apply-dev.yml correctly FAILS the run. See
# docs/infrastructure/mg23-live-acceptance.md.
variable "manage_subscription_budget" {
  description = "Manage the SUBSCRIPTION-scoped secondary budget in this Terraform stack. Default false: the resource is not created, keeping the whole graph applicable by an identity scoped only to the workload resource group (MG-23). Subscription-scoped spend control is an operator/bootstrap concern. Flipping this on requires a subscription-scoped apply identity, which MG-23's threat model forbids for CI."
  type        = bool
  default     = false
}

# Observability / Azure Monitor cost control
variable "ingestion_cap_gb" {
  description = "Daily ingestion cap (GB/day) on the Log Analytics workspace. Hard guardrail against runaway Azure Monitor cost."
  type        = number
  default     = 2
  validation {
    condition     = var.ingestion_cap_gb >= 1 && var.ingestion_cap_gb <= 10
    error_message = "ingestion_cap_gb must be between 1 and 10 (inclusive)."
  }
}

# Native Azure Monitor OTLP path (MG-33 F1/F3) — DEFAULT-OFF.
# Gates the entire native-otlp module (collector Container App + DCE + DCR + UAI
# + DCR-scoped role assignment). false => the module is not instantiated and ZERO
# net-new resources are created, so `terraform validate`/`plan` are unchanged.
# Flip to true ONLY after MG-24 (Container Apps env) + MG-25 (native-OTLP preview
# acceptance) + MG-34 (secure edge ingress) — production activation is deliberate.
variable "enable_native_otlp" {
  description = "Enable the native Azure Monitor OTLP telemetry path (MG-33 F1/F3). Default false: no resources created; validate/plan unchanged. Flip on only after MG-24/MG-25/MG-34."
  type        = bool
  default     = false
}

variable "container_app_environment_id" {
  description = "Resource id of the Container Apps managed environment (created by MG-24 bootstrap) that hosts the native-OTLP collector. Empty until MG-24 lands; required (non-empty) before enable_native_otlp can be flipped on."
  type        = string
  default     = ""
}

variable "otlp_collector_storage_name" {
  description = "Name of the Container Apps environment storage (Azure File share) association backing the native-OTLP collector's persistent spool. Provisioned under MG-24; empty until then."
  type        = string
  default     = ""
}

# Admin Configuration
variable "admin_email" {
  description = "Admin email address for alerts and notifications"
  type        = string
  default     = "admin@example.com"
}

# HAR-15 — adopt the existing Function App site into its azapi addresses.
# true ONLY in an environment whose state still holds the site under the former
# azurerm Flex resource (dev). It enables the root import blocks that adopt that
# live site and its authsettingsV2 config instead of creating new ones. false
# (the default, and prod) creates the azapi site directly; importing a site that
# does not exist fails the plan. See the block comment above the import blocks
# in main.tf.
variable "adopt_existing_function_app" {
  description = "Adopt the existing Function App site and its authsettingsV2 config into the azapi resources via import blocks (HAR-15). true only where state holds the site under the former azurerm Flex resource (dev)."
  type        = bool
  default     = false
}

# Standing simulated device (HAR-39). The IoT Hub device id the dev live
# acceptance job uses. Non-secret: it is an id, not a key. The job runs as the
# app-publish identity above, CREATES the device identity if it is missing and
# fetches its connection string at run time under OIDC — nothing is stored. When
# set together with app_deploy_principal_object_id, this apply grants that
# identity `IoT Hub Registry Contributor` on the hub (see
# azurerm_role_assignment.simulated_device_registry_contributor in main.tf).
#
# Leave EMPTY until bootstrap.sh has been re-run with `IoT Hub Registry
# Contributor` in bootstrap/tf-managed-role-allowlist.tsv: the infra-apply
# identity's ABAC condition only permits allowlisted roles, so setting this
# before that re-run fails every dev apply with AuthorizationFailed. See
# docs/infrastructure/bootstrap-runbook.md.
#
# The validation mirrors the API's DEVICE_ID_PATTERN
# (apps/api/src/shared/cosmos/devices-repository.ts), so the device the
# acceptance job pushes as is one the API will accept a read for.
variable "simulated_device_id" {
  description = "IoT Hub device id of the standing simulated device the dev live acceptance job creates and pushes as. When non-empty AND app_deploy_principal_object_id is non-empty, this apply grants the app-deploy identity IoT Hub Registry Contributor on the hub. Empty (default) skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = string
  default     = ""

  validation {
    condition     = var.simulated_device_id == "" || can(regex("^[A-Za-z0-9._:-]{1,128}$", var.simulated_device_id))
    error_message = "simulated_device_id must be empty or 1-128 characters of A-Z, a-z, 0-9, \".\", \"_\", \":\" or \"-\" (the API's device-id rule)."
  }
}

# IoT Hub device-twin writer grant for the Function App identity (HAR-56, goal
# HAR-55). When true, this apply grants the Function App's system-assigned
# identity `IoT Hub Twin Contributor` on the hub (see
# azurerm_role_assignment.functions_iothub_twin_contributor in main.tf).
#
# Leave FALSE until bootstrap.sh has been re-run with `IoT Hub Twin Contributor`
# in bootstrap/tf-managed-role-allowlist.tsv: the infra-apply identity's ABAC
# condition only permits allowlisted roles, so setting this before that re-run
# fails every dev apply with AuthorizationFailed. See
# docs/infrastructure/bootstrap-runbook.md.
variable "api_device_twin_writer_enabled" {
  description = "When true, grants the Function App identity IoT Hub Twin Contributor on the IoT Hub so the API can write device twin desired properties. Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}

# IoT Hub Device Provisioning Service (HAR-131, goal HAR-130). When true, this
# apply creates the DPS (modules/dps), links it to the IoT Hub identity-based,
# and grants the DPS identity IoT Hub Registry Contributor on the hub (see
# module.dps and azurerm_role_assignment.dps_hub_registry_contributor in
# main.tf). dev.tfvars sets it; prod does not.
variable "dps_enabled" {
  description = "When true, creates the IoT Hub Device Provisioning Service, links it to the IoT Hub with its system-assigned identity, and grants that identity IoT Hub Registry Contributor on the hub. Default false creates nothing."
  type        = bool
  default     = false
}

# CI enroller grant on the DPS (HAR-131). When true (and dps_enabled, and
# app_deploy_principal_object_id set), this apply grants the app-deploy identity
# `Device Provisioning Service Data Contributor` on the DPS (see
# azurerm_role_assignment.dps_ci_enroller in main.tf).
#
# Leave FALSE until bootstrap.sh has been re-run with `Device Provisioning
# Service Data Contributor` in bootstrap/tf-managed-role-allowlist.tsv: the
# infra-apply identity's ABAC condition only permits allowlisted roles, so
# setting this before that re-run fails every dev apply with AuthorizationFailed.
# See docs/infrastructure/bootstrap-runbook.md.
variable "dps_ci_enroller_enabled" {
  description = "When true AND dps_enabled AND app_deploy_principal_object_id is non-empty, grants the app-deploy identity Device Provisioning Service Data Contributor on the DPS so CI can manage enrollments. Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}

# Key Vault for the APNs signing key (#241, spec #237). When true, this apply
# creates the vault (modules/apns-key-vault), empty, and publishes its URI and
# the key's name to the Function App. dev.tfvars sets it; prod does not (alerts
# are dev only, on the APNs sandbox).
variable "apns_key_vault_enabled" {
  description = "When true, creates the Key Vault that holds the APNs signing key (empty until the owner imports the key) and publishes APNS_KEY_VAULT_URI and APNS_KEY_NAME to the Function App. Default false creates nothing."
  type        = bool
  default     = false
}

# What the API needs, beside the vault, to call Apple (#243): identifiers, not keys.
variable "apns_key_id" {
  description = "The APNs key's 10-character id. Not a secret, but it names the owner's Apple account and this repository's logs are public, so the deployment supplies it from the APNS_KEY_ID GitHub secret as TF_VAR_apns_key_id. Published to the Function App as APNS_KEY_ID. Empty (default) publishes nothing."
  type        = string
  default     = ""
}

variable "apns_team_id" {
  description = "The Apple Developer team id. Never committed: the deployment supplies it from the APNS_TEAM_ID GitHub secret as TF_VAR_apns_team_id. Published as APNS_TEAM_ID. Empty (default) publishes nothing."
  type        = string
  default     = ""
}

variable "apns_bundle_id" {
  description = "The iOS app's bundle id, the APNs topic. Published as APNS_BUNDLE_ID. Empty (default) publishes nothing."
  type        = string
  default     = ""
}

variable "apns_host" {
  description = "The APNs host: api.sandbox.push.apple.com (dev) or api.push.apple.com. Published as APNS_HOST. Empty (default) publishes nothing."
  type        = string
  default     = ""
}

variable "live_activity_restart_after_minutes" {
  description = "Dev only (#252): the lock-screen activity restart interval in minutes, to watch a restart (docs: apps/ios/README.md). 0 (default) keeps 7.5 hours and publishes nothing."
  type        = number
  default     = 0
}

# The Function App identity's grant on that vault (#241): Key Vault Crypto User,
# scoped to the vault, so the app can sign its APNs provider token and can never
# read or export the private key.
#
# Leave FALSE until bootstrap.sh has been re-run with `Key Vault Crypto User` in
# bootstrap/tf-managed-role-allowlist.tsv: the infra-apply identity's ABAC
# condition only permits allowlisted roles, so setting this before that re-run
# fails every dev apply with AuthorizationFailed. See
# docs/infrastructure/bootstrap-runbook.md.
variable "apns_key_signer_enabled" {
  description = "When true AND apns_key_vault_enabled, grants the Function App identity Key Vault Crypto User on the APNs Key Vault (sign; no read or export of the private key). Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}
