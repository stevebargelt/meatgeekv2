# Development Environment Configuration

environment = "dev"

# West US 2, a Flex Consumption region (docs/adr/0003-functions-run-on-flex-consumption-in-west-us-2.md).
# `location` moves the WHOLE stack: Cosmos and IoT Hub are ForceNew on it, so a
# change destroys and recreates them, Cosmos data included. The post-merge apply
# refuses the destroys; going ahead needs a recovery run naming every one
# (docs/adr/0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md). That is
# a refusal, not data protection: decide how to migrate Cosmos first. Dev data is
# disposable.
location = "West US 2"

# Development-friendly settings
appinsights_retention_days = 30
log_retention_days         = 30

# Keep every trace in dev (#433 decision 2): one Device and one User fit inside
# Log Analytics' free 5 GB a month. prod keeps the variable's default, 50.
trace_sampling_percentage = 100

# IoT Hub - S1 required for message routing (parallel routes to Cosmos + EventHub); F1 does not support routing. ~$10-25/mo delta.
iot_hub_sku_name     = "S1"
iot_hub_sku_capacity = 1

# Free tier: Azure allows one free-tier Cosmos account per subscription, and dev
# holds it (prod.tfvars sets false so prod can never take it). free_tier_enabled
# is create-only: flipping it destroys and recreates the account, which needs a
# recovery run (ADR 0018).
cosmos_enable_free_tier = true
# Readings retention is 7 days in every environment, a constant in the cosmos-db
# module (readings_default_ttl_seconds, ADR 0001), not set here.

# The shared database offer is the whole free-tier grant, 1000 RU/s, at no cost:
# the API's one-second bursts reached ~660 RU, over 400 (#844, ADR 0006). It is
# also the account cap, which the module will not let it exceed.
cosmos_shared_throughput = 1000

# Flex scale knobs (functionAppConfig.scaleAndConcurrency): per-instance memory
# (2048 MB is the smallest widely available tier), the scale-out ceiling, and
# always-ready instances. Dev scales to zero (always_ready = 0), so idle costs ~$0.
instance_memory_in_mb  = 2048
maximum_instance_count = 40 # Flex minimum ceiling — dev needs no burst headroom
always_ready           = 0  # scale-to-zero: no always-on instances, ~$0 idle

# true: the root import blocks adopt the live site into azapi and a `removed`
# block forgets the old azurerm address, so the site and its identity survive.
# Delete this and the import blocks together once dev has applied it (ADR 0004).
adopt_existing_function_app = true

# SignalR - Free tier
signalr_sku_name     = "Free_F1" # Free tier - 20 concurrent connections
signalr_sku_capacity = 1

# Device settings for development
device_count       = 5
max_daily_messages = 10000

# Security - More permissive for development
allowed_ip_ranges = ["0.0.0.0/0"]

# Explicit CORS origins, no wildcard: local dev servers, the Vercel production
# origin, and the staging host web-acceptance proves a staged build on before it
# is promoted (#917, tools/vercel/stage-alias.sh). Vercel preview origins are
# deliberately not allowed: sign-in works on these two fixed origins only.
functions_cors_allowed_origins = ["http://localhost:4200", "http://localhost:3000", "https://meatgeekv2-web.vercel.app", "https://meatgeekv2-web-staging.vercel.app"]
signalr_cors_allowed_origins   = ["http://localhost:4200", "http://localhost:3000", "https://meatgeekv2-web.vercel.app", "https://meatgeekv2-web-staging.vercel.app"]

# Easy Auth points at the dev API Entra registration created by bootstrap (not
# the deploy OIDC app): its client id, the tenant, and its App ID URI as the
# audience (bootstrap output; docs/infrastructure/bootstrap-runbook.md). An empty
# client id fails closed: the module's precondition refuses the plan. Never use a
# dummy id, which would ship a broken provider instead.
functions_auth_client_id         = "348570b2-44e5-41a6-ad15-2a7032366130"
functions_auth_tenant_id         = "7466b411-ac2e-49a0-b5d5-b1e866d26bac"
functions_auth_allowed_audiences = ["api://348570b2-44e5-41a6-ad15-2a7032366130"]

# allowed_applications = the CALLING clients Easy Auth accepts (the token's
# appid/azp), never the API registration itself. Dev has six:
# 1. The Azure CLI public client: by-hand smoke tests with a delegated token;
#    bootstrap pre-authorizes it for access_as_user.
# 2. The dev app-publish identity (AZURE_APP_DEPLOY_CLIENT_ID): the acceptance job
#    calls the API with an app-only token for "<App ID URI>/.default".
# 3. The dev acceptance peer (AZURE_ACCEPTANCE_PEER_CLIENT_ID): the second, non-
#    owning caller in the cross-User proofs; app-only, and holds no Azure role.
# 4. The dev web SPA (DEV_WEB_CLIENT_ID): delegated User tokens, public client
#    (PKCE), pre-authorized so sign-in shows no consent prompt.
# 5. The dev iOS app (DEV_IOS_CLIENT_ID): delegated User tokens through MSAL,
#    public native client (msauth.com.meatgeek.ios://auth), pre-authorized.
# 6. The dev agent-verify identity (AZURE_AGENT_VERIFY_CLIENT_ID): pipeline agent
#    runs drive the real app with the verify-meatgeek skill; app-only, zero Azure
#    roles, owns only its own Devices and Cooks (#723).
functions_auth_allowed_client_app_ids = [
  "04b07795-8ddb-461a-bbee-02f9e1bf7b46", # Azure CLI public client
  "8426e178-a4f6-49f8-868a-f070a4ae397f", # dev app-publish identity (AZURE_APP_DEPLOY_CLIENT_ID)
  "62d55e23-b8e8-412f-bcd5-147674ec53bd", # dev acceptance peer identity (AZURE_ACCEPTANCE_PEER_CLIENT_ID), zero Azure roles, second caller for the HAR-55 cross-user proof (HAR-61)
  "508bb3be-30f9-4b03-8d95-93e086de85e1", # dev web SPA meatgeek-v2-dev-web (DEV_WEB_CLIENT_ID), HAR-82, delegated user tokens, pre-authorized for access_as_user
  "b422c945-cb04-4d97-a816-3f20eb54176b", # dev iOS public client meatgeek-v2-dev-ios (DEV_IOS_CLIENT_ID), HAR-159, delegated user tokens, pre-authorized for access_as_user
  "db81313a-f970-4bb2-ae62-94af415416cd", # dev agent-verify identity meatgeek-v2-dev-agent-verify (AZURE_AGENT_VERIFY_CLIENT_ID), #723, app-only, zero Azure roles, pipeline agents' verify-meatgeek runs
]

# The app-deploy principal's object id (bootstrap's
# AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID), so this apply grants it Website
# Contributor on the Function App. Empty still plans, but nothing can publish.
app_deploy_principal_object_id = "2199ba47-ffae-4cba-86a5-acaa34113d9a"

# Cost management
enable_backup          = false # Disable backups in dev to save costs
backup_retention_days  = 1
auto_shutdown_enabled  = true                # Enable auto-shutdown for dev resources
budget_limit           = 50                  # Lower budget limit for development (RG scope)
secondary_budget_limit = 150                 # Subscription-level warning before $200 Azure credit exhausted
admin_email            = "steve@bargelt.com" # Update with your email for alerts

# The subscription-scoped budget is not managed here: the CI apply identity has
# no subscription scope (ADR 0017). scripts/subscription-spend-alert.sh owns it
# (docs/monitoring/observability.md, Budgets); the RG budget above stays the
# primary spend control.
manage_subscription_budget = false

# Observability cost control
ingestion_cap_gb = 2 # Hard daily ingestion cap on Log Analytics workspace

# HAR-39 standing simulated device: the acceptance job creates it and sends as it.
simulated_device_id = "meatgeek-dev-simulated-smoker"

# The API's twin-writer grant (IoT Hub Twin Contributor on the hub); its role is
# in the live ABAC allowlist.
api_device_twin_writer_enabled = true

# DPS, linked to the hub by its own identity; its role is in the ABAC allowlist.
dps_enabled = true
# HAR-131 CI enroller grant: on since the owner re-ran bootstrap.sh on 2026-11-22.
dps_ci_enroller_enabled = true

# Key Vault for the APNs signing key; the owner imports the key by hand
# (docs/infrastructure/apns-key-vault.md). The app's Key Vault Crypto User grant
# is on; its role is in the ABAC allowlist.
apns_key_vault_enabled  = true
apns_key_signer_enabled = true

# The browser-only App Insights resource the web app's RUM sends to (#592,
# docs/adr/0005): local auth on, same workspace. Its connection string is the
# browser_rum_connection_string output.
browser_rum_enabled = true

# Device trace and log ingestion (#581, docs/adr/0022): a DCE and a DCR with
# trace and log streams into the workspace. Monitoring Metrics Publisher on the
# DCR for the Function App, and for the device-telemetry app once
# device_telemetry_principal_object_id below is set.
enable_native_otlp = true

# Device metric ingestion (#582): Azure Monitor workspace, OTLP metrics DCE and
# DCR. Needs Microsoft.Monitor registered on the subscription (ADR 0017).
# Monitoring Metrics Publisher on the DCR for the Function App, and for the
# device-telemetry app through device_telemetry_principal_object_id below.
device_metrics_enabled = true

# The meatgeek-v2-dev-device-telemetry app's service principal object id
# (bootstrap's DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID). Empty skips its grant.
device_telemetry_principal_object_id = "080e74f2-ffe4-4671-a65f-65a1259652b5"

# What the API needs to call Apple. Key id and team id come from the APNS_KEY_ID
# and APNS_TEAM_ID GitHub secrets (TF_VAR_apns_key_id, TF_VAR_apns_team_id).
apns_bundle_id = "com.meatgeek.ios"
apns_host      = "api.sandbox.push.apple.com"

# Dev only: restart each Lock-screen Activity this many minutes after it starts
# instead of 7.5 hours, to watch a restart on a real iPhone (apps/ios/README.md).
# 0 keeps 7.5 hours. Set it back to 0 after the check.
live_activity_restart_after_minutes = 0
