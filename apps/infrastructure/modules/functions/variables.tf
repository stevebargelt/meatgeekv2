# Azure Functions Module Variables

variable "environment" {
  description = "Environment name (dev, prod). Published to the app as the non-secret MEATGEEK_ENVIRONMENT setting (HAR-17). NO DEFAULT: a caller that forgets it must fail at plan time rather than label the app with the wrong environment."
  type        = string
  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be one of: dev, prod."
  }
}

variable "resource_prefix" {
  description = "Prefix for resource names"
  type        = string
}

variable "resource_group_name" {
  description = "Name of the resource group"
  type        = string
}

variable "resource_group_id" {
  description = "Resource ID of the resource group. Used as the azapi parent_id for the Functions storage account, which is created over the ARM control plane (Microsoft.Storage/storageAccounts) rather than azurerm_storage_account — the azurerm resource performs shared-key storage data-plane reads that 403 on a shared-key-disabled account (MG-24 operational fix)."
  type        = string
}

variable "location" {
  description = "Azure region"
  type        = string
}

# --- Flex Consumption scale knobs (MG-24) -----------------------------------
# The former functions_app_service_plan_sku (Y1/EP1) is REMOVED: Flex uses a
# fixed FC1 plan (set in main.tf) and is tuned by these knobs instead.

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

# App-deployment identity → deployment-container Blob Data write (MG-24 item 4).
# The SERVICE PRINCIPAL OBJECT ID of the SEPARATE app-deploy identity that Flex
# OneDeploy (`func publish` / `nx deploy api`) runs as. Flex writes the package
# ZIP to the blob deployment container, so this principal is granted Storage Blob
# Data Contributor scoped to that container alone (main.tf). Empty (default)
# skips the grant and still validates; set it (bootstrap-emitted object id) for
# any environment you deploy code to.
variable "app_deploy_principal_object_id" {
  description = "Service principal OBJECT ID of the app-deployment identity. When non-empty, this module grants it Storage Blob Data Contributor scoped to the Flex deployment container alone so `func publish`/OneDeploy can write the package ZIP. Empty (default) skips the grant and still validates."
  type        = string
  default     = ""
}

variable "storage_account_name" {
  description = "Globally-unique, Azure-valid (3-24 char, lowercase alphanumeric) name for the Functions storage account. Derived from a subscription-scoped hash in the root module so a greenfield apply cannot collide with a pre-existing account."
  type        = string
}

variable "global_suffix" {
  description = "Deterministic, subscription-derived suffix appended to the GLOBALLY-scoped Function App name so a greenfield apply cannot collide with a pre-existing Function App anywhere in Azure. Supplied by the root module (local.global_name_suffix); shared verbatim with the IoT Hub, Event Hubs namespace, and SignalR modules."
  type        = string
}

variable "application_insights_connection_string" {
  description = "FULL Terraform-managed Application Insights connection string (InstrumentationKey included), set as APPLICATIONINSIGHTS_CONNECTION_STRING. Microsoft requires the connection string — with the ikey as the destination-resource identifier — even under Entra-only ingestion. The ikey is a NON-credential here because the root module sets local_authentication_enabled=false on the App Insights resource, forcing AAD-only ingestion (the host authenticates via APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD + the Monitoring Metrics Publisher role). This residual is safe ONLY while local auth stays disabled — enforced by the pre-apply secret-inspection gate."
  type        = string
}

variable "trace_sampling_percentage" {
  description = "Percentage of the traces the API starts that are kept. Set as APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE and, as a fraction, OTEL_TRACES_SAMPLER_ARG with OTEL_TRACES_SAMPLER=parentbased_trace_id_ratio, so an inbound traceparent's sampled flag decides for the traces it continues. No default: the root passes the environment's value."
  type        = number
  validation {
    condition     = var.trace_sampling_percentage > 0 && var.trace_sampling_percentage <= 100
    error_message = "trace_sampling_percentage must be greater than 0 and at most 100."
  }
}

# --- Identity-based service endpoints (NON-SECRET) --------------------------
# These replace the former Cosmos / IoT Hub / SignalR connection-string inputs.
# They carry only endpoints/URIs; runtime authorization is via the Function
# App's managed identity + RBAC role assignments, so no secret enters state.

variable "cosmos_account_endpoint" {
  description = "Cosmos DB account endpoint URI (non-secret). Runtime access is identity-based via a Cosmos SQL data-plane role assignment."
  type        = string
}

variable "cosmos_database_name" {
  description = "Name of the Terraform-owned Cosmos SQL database the API reads and writes (non-secret), published to the app as COSMOSDB_DATABASE_NAME. NO DEFAULT on purpose: the API has no safe fallback for this value, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a database that does not exist (MG-51)."
  type        = string

  validation {
    condition     = length(trimspace(var.cosmos_database_name)) > 0
    error_message = "cosmos_database_name must be non-empty — an empty setting is the same defect as an absent one (MG-51)."
  }
}

variable "cooks_container_name" {
  description = "Name of the Terraform-owned Cosmos container the cooks handlers read and write (non-secret), published to the app as COSMOSDB_COOKS_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.cooks), NOT restated as a literal — a second spelling is a source of truth that can silently drift from the deployed container. NO DEFAULT on purpose: the cooks adapter (MG-59) reads this setting with an MG-51-style fail-loud guard and has no safe fallback, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a container that does not exist."
  type        = string

  validation {
    condition     = length(trimspace(var.cooks_container_name)) > 0
    error_message = "cooks_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/MG-59)."
  }
}

variable "devices_container_name" {
  description = "Name of the Terraform-owned Cosmos container the devices handlers read and write (non-secret), published to the app as COSMOSDB_DEVICES_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.devices), NOT restated as a literal — a second spelling is a source of truth that can silently drift from the deployed container. NO DEFAULT on purpose, same as cooks_container_name: the API has no safe fallback for a container name, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a container that does not exist (HAR-19)."
  type        = string

  validation {
    condition     = length(trimspace(var.devices_container_name)) > 0
    error_message = "devices_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-19)."
  }
}

variable "temperatures_container_name" {
  description = "Name of the Terraform-owned Cosmos container the temperatures handlers read and write (non-secret), published to the app as COSMOSDB_TEMPERATURES_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.temperatures), NOT restated as a literal — a second spelling is a source of truth that can silently drift from the deployed container. NO DEFAULT on purpose, same as cooks_container_name: the API has no safe fallback for a container name, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a container that does not exist (HAR-19)."
  type        = string

  validation {
    condition     = length(trimspace(var.temperatures_container_name)) > 0
    error_message = "temperatures_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-19)."
  }
}

variable "users_container_name" {
  description = "Name of the Terraform-owned Cosmos container the users handlers read and write (non-secret), published to the app as COSMOSDB_USERS_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.users), NOT restated as a literal — a second spelling is a source of truth that can silently drift from the deployed container. NO DEFAULT on purpose, same as cooks_container_name: the API has no safe fallback for a container name, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a container that does not exist (HAR-19)."
  type        = string

  validation {
    condition     = length(trimspace(var.users_container_name)) > 0
    error_message = "users_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-19)."
  }
}

variable "recipes_container_name" {
  description = "Name of the Terraform-owned Cosmos container the recipes handlers read and write (non-secret), published to the app as COSMOSDB_RECIPES_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.recipes), NOT restated as a literal — a second spelling is a source of truth that can silently drift from the deployed container. NO DEFAULT on purpose, same as cooks_container_name: the API has no safe fallback for a container name, so a caller that forgets to wire it must fail at plan time rather than deploy an app pointed at a container that does not exist (HAR-19)."
  type        = string

  validation {
    condition     = length(trimspace(var.recipes_container_name)) > 0
    error_message = "recipes_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-19)."
  }
}

variable "temperature_rollups_container_name" {
  description = "Name of the Terraform-owned Cosmos container holding per-device, per-hour temperature rollups for the cook chart (non-secret), published to the app as COSMOSDB_TEMPERATURE_ROLLUPS_CONTAINER_NAME. Sourced from the cosmos-db module output (destination_container_names.temperature_rollups), NOT restated as a literal. NO DEFAULT on purpose, same as cooks_container_name (HAR-74)."
  type        = string

  validation {
    condition     = length(trimspace(var.temperature_rollups_container_name)) > 0
    error_message = "temperature_rollups_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-74)."
  }
}

variable "leases_container_name" {
  description = "Name of the Terraform-owned Cosmos lease container the Functions Cosmos DB change-feed trigger uses (non-secret), published to the app as COSMOSDB_LEASES_CONTAINER_NAME. Terraform creates it because the trigger, authenticating with the managed identity under RBAC, cannot create its own lease container. Sourced from the cosmos-db module output (destination_container_names.leases). NO DEFAULT on purpose (HAR-74)."
  type        = string

  validation {
    condition     = length(trimspace(var.leases_container_name)) > 0
    error_message = "leases_container_name must be non-empty — an empty setting is the same defect as an absent one (MG-51/HAR-74)."
  }
}

variable "eventhub_namespace_fqdn" {
  description = "Fully-qualified Event Hubs namespace hostname (non-secret) for the IoT telemetry stream. Runtime access is identity-based via an Azure Event Hubs Data Receiver role assignment."
  type        = string
}

variable "signalr_service_uri" {
  description = "SignalR Service URI (non-secret, e.g. https://<name>.service.signalr.net). Runtime access is identity-based via a SignalR Service Owner role assignment."
  type        = string
  default     = ""
}

variable "iothub_service_hostname" {
  description = "IoT Hub hostname (non-secret, e.g. <name>.azure-devices.net), published as IOTHUB_SERVICE_HOSTNAME. The API writes device twins there under the Function App's managed identity."
  type        = string
}

variable "temperature_broadcast_consumer_group" {
  description = "Name of the API's consumer group on the temperature-data Event Hub (non-secret), published as TEMPERATURE_BROADCAST_CONSUMER_GROUP."
  type        = string
}

variable "targets_consumer_group" {
  description = "Name of the target rule's consumer group on the temperature-data Event Hub (non-secret), published as TARGETS_CONSUMER_GROUP."
  type        = string
}

variable "apns_key_vault_uri" {
  description = "Data-plane URI of the Key Vault holding the APNs signing key (non-secret, https://<vault>.vault.azure.net/), published as APNS_KEY_VAULT_URI. Empty (default) publishes neither APNS setting."
  type        = string
  default     = ""

  validation {
    condition     = var.apns_key_vault_uri == "" || can(regex("^https://[a-zA-Z0-9-]{3,24}\\.vault\\.azure\\.net/$", var.apns_key_vault_uri))
    error_message = "apns_key_vault_uri must be empty or a Key Vault URI (https://<vault>.vault.azure.net/)."
  }
}

variable "apns_key_name" {
  description = "Name of the APNs signing key in that vault (non-secret), published as APNS_KEY_NAME when apns_key_vault_uri is set."
  type        = string
  default     = ""

  validation {
    condition     = var.apns_key_vault_uri == "" || can(regex("^[0-9a-zA-Z-]{1,127}$", var.apns_key_name))
    error_message = "apns_key_name must be a Key Vault key name (1-127 letters, digits and hyphens) whenever apns_key_vault_uri is set."
  }
}

variable "apns_key_id" {
  description = "The APNs key's 10-character id (non-secret, but it names the owner's Apple account, so it comes from a GitHub secret), published as APNS_KEY_ID when apns_key_vault_uri is set. Empty publishes nothing."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^([A-Z0-9]{10})?$", var.apns_key_id))
    error_message = "apns_key_id must be empty or 10 uppercase letters and digits."
  }
}

variable "apns_team_id" {
  description = "The Apple Developer team id (10 characters; never committed), published as APNS_TEAM_ID when apns_key_vault_uri is set. Empty publishes nothing."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^([A-Z0-9]{10})?$", var.apns_team_id))
    error_message = "apns_team_id must be empty or 10 uppercase letters and digits."
  }
}

variable "apns_bundle_id" {
  description = "The iOS app's bundle id, the APNs topic (non-secret), published as APNS_BUNDLE_ID when apns_key_vault_uri is set. Empty publishes nothing."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^([A-Za-z0-9.-]{3,155})?$", var.apns_bundle_id))
    error_message = "apns_bundle_id must be empty or a reverse-DNS bundle id."
  }
}

variable "apns_host" {
  description = "The APNs host the API calls (non-secret): api.sandbox.push.apple.com or api.push.apple.com. Published as APNS_HOST when apns_key_vault_uri is set. Empty publishes nothing."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "api.sandbox.push.apple.com", "api.push.apple.com"], var.apns_host)
    error_message = "apns_host must be empty, api.sandbox.push.apple.com or api.push.apple.com."
  }
}

variable "live_activity_restart_after_minutes" {
  description = "Dev only (#252): restart each cook's lock-screen activity this many minutes after it started, instead of 7.5 hours, so a restart can be watched. Published as LIVE_ACTIVITY_RESTART_AFTER_MINUTES when above 0; the API ignores it outside dev. 0 (default) publishes nothing."
  type        = number
  default     = 0

  validation {
    condition     = var.live_activity_restart_after_minutes == 0 || (var.environment == "dev" && var.live_activity_restart_after_minutes >= 1 && var.live_activity_restart_after_minutes < 450 && floor(var.live_activity_restart_after_minutes) == var.live_activity_restart_after_minutes)
    error_message = "live_activity_restart_after_minutes must be 0, or a whole number of minutes from 1 to 449 in dev only."
  }
}

# #595: where the API's /otlp endpoint forwards signed-in clients' telemetry,
# under the app's identity (Monitoring Metrics Publisher on each DCR, granted in
# modules/native-otlp and modules/device-metrics). Non-secret URLs.
variable "otlp_traces_endpoint" {
  description = "Native-OTLP traces ingestion URL (modules/native-otlp). Published as MEATGEEK_OTLP_TRACES_ENDPOINT when set; empty (default) publishes nothing and POST /otlp/v1/traces answers 503."
  type        = string
  default     = ""

  validation {
    condition     = var.otlp_traces_endpoint == "" || startswith(var.otlp_traces_endpoint, "https://")
    error_message = "otlp_traces_endpoint must be empty or an https:// URL."
  }
}

variable "otlp_metrics_endpoint" {
  description = "OTLP metrics ingestion URL (modules/device-metrics). Published as MEATGEEK_OTLP_METRICS_ENDPOINT when set; empty (default) publishes nothing and POST /otlp/v1/metrics answers 503."
  type        = string
  default     = ""

  validation {
    condition     = var.otlp_metrics_endpoint == "" || startswith(var.otlp_metrics_endpoint, "https://")
    error_message = "otlp_metrics_endpoint must be empty or an https:// URL."
  }
}

# --- HTTP posture (S2) ------------------------------------------------------

variable "cors_allowed_origins" {
  description = "Explicit list of allowed CORS origins for the Function App. Environment-specific (set per env in *.tfvars). Empty list => no cross-origin browser access. Wildcard '*' is intentionally NOT permitted."
  type        = list(string)
  default     = []
  validation {
    condition     = !contains(var.cors_allowed_origins, "*")
    error_message = "Wildcard CORS ('*') is not allowed; specify explicit origins per environment."
  }
}

variable "auth_active_directory_client_id" {
  description = "Entra ID (Azure AD) application client id for App Service Authentication. Empty (the default) keeps the Function App in default-DENY: authentication is required but no provider is configured, so every request is rejected at the platform layer until the auth design is finalized."
  type        = string
  default     = ""
}

variable "auth_active_directory_tenant_id" {
  description = "Entra ID tenant id used to build the auth token issuer endpoint. Only consumed when auth_active_directory_client_id is set."
  type        = string
  default     = ""
}

variable "auth_allowed_audiences" {
  description = "Allowed token audiences for App Service Authentication. Only consumed when auth_active_directory_client_id is set. Carries the API App ID URI (e.g. api://<dev-api-client-id>)."
  type        = list(string)
  default     = []
}

variable "auth_allowed_client_app_ids" {
  description = <<-EOT
    Client (CALLING) application ids allowed by Easy Auth's `allowed_applications`.
    Easy Auth's allowed_applications validates the CALLING client's appid/azp claim
    — NOT the API registration. So this must be the SMOKE-TEST CLIENT's app id(s),
    not auth_active_directory_client_id (which is the API registration and belongs
    on client_id + allowed_audiences). For the operator's
    `az account get-access-token --scope <API App ID URI>/access_as_user`, the
    calling client is the Azure CLI PUBLIC client 04b07795-8ddb-461a-bbee-02f9e1bf7b46,
    so that is the default; override with a dedicated dev client if preferred.
    Every id here MUST also be pre-authorized for the access_as_user scope on the dev
    API registration (bootstrap preAuthorizedApplications) so token acquisition needs
    no consent prompt. Only consumed when auth_active_directory_client_id is set. A
    token minted for any client NOT in this list is rejected at the platform layer.
  EOT
  type        = list(string)
  default     = ["04b07795-8ddb-461a-bbee-02f9e1bf7b46"]
  validation {
    condition     = !contains(var.auth_allowed_client_app_ids, "")
    error_message = "auth_allowed_client_app_ids must not contain an empty string; provide the calling client app id(s) (default: the Azure CLI public client)."
  }
}

variable "tags" {
  description = "Tags to apply to resources"
  type        = map(string)
  default     = {}
}
