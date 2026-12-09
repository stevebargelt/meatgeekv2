# Production Environment Configuration

environment = "prod"

# West US 2, a Flex Consumption region (docs/adr/0003-functions-run-on-flex-consumption-in-west-us-2.md).
# `location` moves the WHOLE stack: Cosmos and IoT Hub are ForceNew on it, so a
# change destroys and recreates them, Cosmos data included. Nothing in this graph
# stops that in prod (no prevent_destroy; prod is operator-applied): decide how to
# migrate Cosmos before any region change.
location = "West US 2"

# Production-grade retention settings
appinsights_retention_days = 365
log_retention_days         = 90

# IoT Hub S1, sized by daily message quota (units add capacity, not availability):
#   100 Devices × one Reading per 5 s = 17,280 messages per Device per day, 1,728,000
#   for the fleet; a Reading is under the 4 KB metering block; twin traffic is small.
#   One S1 unit = 400,000/day, so 5 units = 2,000,000/day (~86% used). Over quota,
#   IoT Hub rejects messages until the daily reset and data-pusher's disk queue
#   retries. S2 (6,000,000/day per unit) is the next step.
iot_hub_sku_name     = "S1" # Standard tier - 400,000 messages/day per unit
iot_hub_sku_capacity = 5    # 5 x 400,000 = 2,000,000/day for 1,728,000/day of load (~86%)

# Free tier OFF in prod, explicitly: the subscription's one free-tier slot belongs
# to dev, and prod is far past its 1000 RU/s anyway. free_tier_enabled is create-
# only: true would destroy and recreate the prod account, data included, and
# nothing in this graph stops it.
cosmos_enable_free_tier = false
# Readings retention is 7 days in every environment, a constant in the cosmos-db
# module (readings_default_ttl_seconds, ADR 0001), not set here.

# The shared database offer stays 400 RU/s; prod is not free-tier, so its size
# is decided with prod activation (#221, ADR 0006).
cosmos_shared_throughput = 400

# Flex scale knobs, as in dev, except prod keeps always_ready = 1 warm instance to
# avoid cold starts: billed continuously, well below an EP1 Premium floor. Raise
# always_ready if steady concurrency demands it.
instance_memory_in_mb  = 2048
maximum_instance_count = 100 # Flex default ceiling — room for production burst
always_ready           = 1   # one pre-warmed instance: no cold starts on prod traffic

# SignalR Standard_S1, sized by connections: one unit holds 1,000 concurrent
# connections, and only the app clients connect (the Pis hold none), so a few
# hundred for 100 Owners. One unit includes 1,000,000 messages a day; Standard
# bills overage rather than refusing, so message volume is a cost, not a cap.
signalr_sku_name     = "Standard_S1" # Standard tier - 1,000 concurrent connections per unit
signalr_sku_capacity = 1             # a few hundred app-client connections fit in one unit

# Device settings for production
device_count = 100
# max_daily_messages is the documented sizing input for the IoT Hub arithmetic above:
# 100 devices x 17,280 readings/day = 1,728,000. No resource reads it today.
max_daily_messages = 1728000

# Security - Restricted IP ranges (should be customized)
allowed_ip_ranges = [
  "10.0.0.0/8",    # Private networks
  "172.16.0.0/12", # Private networks
  "192.168.0.0/16" # Private networks
]

# HTTP posture (S2) — explicit, env-specific CORS origins (no wildcard).
# Prod allows only the production web front-end origins.
functions_cors_allowed_origins = ["https://meatgeek.com", "https://www.meatgeek.com"]
signalr_cors_allowed_origins   = ["https://meatgeek.com", "https://www.meatgeek.com"]

# Backup and disaster recovery
enable_backup         = true
backup_retention_days = 30
auto_shutdown_enabled = false # Never auto-shutdown production
budget_limit          = 200   # Reduced budget with cost-optimized throughput

# The subscription-scoped budget is not managed here either: one boundary for every
# environment (the stack owns what is inside the resource group), and prod's apply
# will use the same RG-bounded identity (ADR 0017). The RG budget above is the
# primary spend control. If a prod apply already created this resource, drop it
# from state rather than letting false plan a destroy:
#   terraform state rm 'module.monitoring.azurerm_consumption_budget_subscription.credit_budget'
manage_subscription_budget = false
