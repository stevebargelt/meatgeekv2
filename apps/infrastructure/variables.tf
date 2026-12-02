# MeatGeek V2 Infrastructure Variables

variable "subscription_id" {
  description = "Azure subscription ID for the V2 stack. Leave null (the default) to resolve it from the authenticated environment (ARM_SUBSCRIPTION_ID / OIDC federated credential). Set explicitly only for local operator runs."
  type        = string
  default     = null
}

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

variable "appinsights_retention_days" {
  description = "Retention period in days for Application Insights data"
  type        = number
  default     = 90
}

variable "trace_sampling_percentage" {
  description = "Percentage of traces kept: the App Insights resource's sampling_percentage and the API's OpenTelemetry sampling ratio (as a fraction). Sampling is parent-based, so this decides only traces the API starts; an inbound traceparent's sampled flag wins. dev keeps every trace (100); the default 50 is prod's."
  type        = number
  default     = 50
  validation {
    condition     = var.trace_sampling_percentage > 0 && var.trace_sampling_percentage <= 100
    error_message = "trace_sampling_percentage must be greater than 0 and at most 100."
  }
}

variable "log_retention_days" {
  description = "Retention period in days for Log Analytics data"
  type        = number
  default     = 30
}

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

# Cosmos: the stack creates and owns its account; main.tf derives the name.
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

# Flex Consumption (FC1) for dev and prod, tuned by these knobs rather than a plan SKU.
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

# The app-deploy principal's OBJECT id (not its client id), created by bootstrap
# before this apply. Set, this apply grants it Website Contributor on the Function
# App; empty, the grant is skipped and nothing can publish.
variable "app_deploy_principal_object_id" {
  description = "Service principal OBJECT ID of the app-deployment identity (bootstrap-emitted AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID). When non-empty, this apply grants it Website Contributor scoped to the Function App alone so `func publish` works post-apply. Empty (default) skips the grant and still validates; required for a deployable environment."
  type        = string
  default     = ""
}

# The Device telemetry app's service principal OBJECT id (not its client id),
# created by bootstrap (bootstrap_dev_device_telemetry_registration, #580). A
# variable, not a Graph lookup, because CI's apply identity has no Graph
# permission (ADR 0017). The metrics DCR's Monitoring Metrics Publisher grant
# reads it (modules/device-metrics, #582); empty, there is no grant.
variable "device_telemetry_principal_object_id" {
  description = "Service principal OBJECT ID of the meatgeek-v2-<env>-device-telemetry Entra app every Device's collector signs in as (bootstrap-emitted DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID). Empty (default) means the app is not wired into this environment."
  type        = string
  default     = ""

  validation {
    condition     = var.device_telemetry_principal_object_id == "" || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.device_telemetry_principal_object_id))
    error_message = "device_telemetry_principal_object_id must be empty or a bare GUID (the service principal object id bootstrap prints)."
  }
}

# Security Configuration
variable "allowed_ip_ranges" {
  description = "IP ranges allowed to access resources (CIDR notation)"
  type        = list(string)
  default     = ["0.0.0.0/0"] # Default allows all - should be restricted in production
}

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

# The CI apply is authoritative for resources inside meatgeek-v2-<env>-rg and
# nothing else; its identity has no subscription scope
# (docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md). So
# the one subscription-scoped resource, the credit budget, is count-guarded off,
# and subscription-scoped spend control is an operator concern. Count-guard any
# new subscription-scoped resource the same way. Turning this off where it was
# already applied plans a destroy: drop it from state instead
# (`terraform state rm 'module.monitoring.azurerm_consumption_budget_subscription.credit_budget'`).
variable "manage_subscription_budget" {
  description = "Manage the SUBSCRIPTION-scoped secondary budget in this Terraform stack. Default false: the resource is not created, keeping the whole graph applicable by an identity scoped only to the workload resource group (MG-23). Subscription-scoped spend control is an operator/bootstrap concern. Flipping this on requires a subscription-scoped apply identity, which MG-23's threat model forbids for CI."
  type        = bool
  default     = false
}

variable "ingestion_cap_gb" {
  description = "Daily ingestion cap (GB/day) on the Log Analytics workspace. Hard guardrail against runaway Azure Monitor cost."
  type        = number
  default     = 2
  validation {
    condition     = var.ingestion_cap_gb >= 1 && var.ingestion_cap_gb <= 10
    error_message = "ingestion_cap_gb must be between 1 and 10 (inclusive)."
  }
}

# Gates the whole native-otlp module; false creates nothing. Proposed:
# docs/adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md and #433.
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

variable "admin_email" {
  description = "Admin email address for alerts and notifications"
  type        = string
  default     = "admin@example.com"
}

# true only where state still holds the site under the old azurerm resource (dev):
# the root import blocks adopt it into azapi. false creates the site directly; an
# import of a site that does not exist fails the plan.
variable "adopt_existing_function_app" {
  description = "Adopt the existing Function App site and its authsettingsV2 config into the azapi resources via import blocks (HAR-15). true only where state holds the site under the former azurerm Flex resource (dev)."
  type        = bool
  default     = false
}

# The standing simulated Device's id for dev live acceptance (an id, not a key).
# With app_deploy_principal_object_id, grants that identity IoT Hub Registry
# Contributor on the hub. Re-run bootstrap.sh before setting it, so the apply
# identity's ABAC allowlist includes the role, or every dev apply fails with
# AuthorizationFailed. The validation mirrors the API's DEVICE_ID_PATTERN.
variable "simulated_device_id" {
  description = "IoT Hub device id of the standing simulated device the dev live acceptance job creates and pushes as. When non-empty AND app_deploy_principal_object_id is non-empty, this apply grants the app-deploy identity IoT Hub Registry Contributor on the hub. Empty (default) skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = string
  default     = ""

  validation {
    condition     = var.simulated_device_id == "" || can(regex("^[A-Za-z0-9._:-]{1,128}$", var.simulated_device_id))
    error_message = "simulated_device_id must be empty or 1-128 characters of A-Z, a-z, 0-9, \".\", \"_\", \":\" or \"-\" (the API's device-id rule)."
  }
}

# Grants the Function App identity IoT Hub Twin Contributor on the hub. Re-run
# bootstrap.sh first, so the ABAC allowlist includes the role.
variable "api_device_twin_writer_enabled" {
  description = "When true, grants the Function App identity IoT Hub Twin Contributor on the IoT Hub so the API can write device twin desired properties. Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}

# Creates the DPS, links it to the hub by identity and grants it IoT Hub Registry
# Contributor. Dev only.
variable "dps_enabled" {
  description = "When true, creates the IoT Hub Device Provisioning Service, links it to the IoT Hub with its system-assigned identity, and grants that identity IoT Hub Registry Contributor on the hub. Default false creates nothing."
  type        = bool
  default     = false
}

# Grants the app-deploy identity Device Provisioning Service Data Contributor on
# the DPS (needs dps_enabled and the principal). Re-run bootstrap.sh first, so the
# ABAC allowlist includes the role.
variable "dps_ci_enroller_enabled" {
  description = "When true AND dps_enabled AND app_deploy_principal_object_id is non-empty, grants the app-deploy identity Device Provisioning Service Data Contributor on the DPS so CI can manage enrollments. Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}

# The browser-only Application Insights resource the web app's RUM sends to
# (#592). Dev only for now: prod's web build has no RUM yet.
variable "browser_rum_enabled" {
  description = "When true, creates the browser-only Application Insights resource (local auth on, same Log Analytics workspace; docs/adr/0005) and outputs its connection string as browser_rum_connection_string for the web build. Default false creates nothing and outputs null."
  type        = bool
  default     = false
}

# Device metric ingestion (#433 ticket 5c, #582). Dev only for now.
variable "device_metrics_enabled" {
  description = "When true, creates modules/device-metrics: an Azure Monitor workspace and the OTLP metrics DCE and DCR, with Monitoring Metrics Publisher on the DCR for the Function App's identity and, when device_telemetry_principal_object_id is set, for the device-telemetry app. Needs Microsoft.Monitor registered on the subscription. Default false creates nothing."
  type        = bool
  default     = false
}

# Creates the APNs Key Vault, empty, and publishes its URI and key name to the
# Function App. Dev only: alerts use the APNs sandbox.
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

# Grants the Function App identity Key Vault Crypto User on the vault: it may sign
# with the key, never read or export it. Re-run bootstrap.sh first, so the ABAC
# allowlist includes the role.
variable "apns_key_signer_enabled" {
  description = "When true AND apns_key_vault_enabled, grants the Function App identity Key Vault Crypto User on the APNs Key Vault (sign; no read or export of the private key). Default false skips the grant. Requires a bootstrap.sh re-run first (role allowlist)."
  type        = bool
  default     = false
}
