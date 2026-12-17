# Flex Consumption hosting behaviour of the Functions module, on the rendered plan
# (security_posture.tftest.hcl covers the security invariants):
#   * dev scales to zero: always_ready = 0 renders no alwaysReady entry.
#   * prod keeps one warm "http" group at the requested instance_count.
#   * the scale knobs reach functionAppConfig.scaleAndConcurrency.
#   * Flex-forbidden app settings are absent.
#   * the app-deploy principal's container grant exists only when its id is set.
#   * the scale-knob validations refuse out-of-range input at plan time.
#
# Runs with MOCKED providers — NO live Azure, NO credentials, NO apply.
# Run:  terraform -chdir=apps/infrastructure/modules/functions test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}

# Base = the CONFIGURED (real dev/prod) path: a non-empty API registration client
# id, explicit CORS, Node-24-shaped inputs. Individual runs override only the knob
# under test so each behaviour is exercised in isolation.
variables {
  environment                            = "dev"
  resource_prefix                        = "meatgeek-v2-dev"
  global_suffix                          = "abc123def456"
  resource_group_name                    = "meatgeek-v2-dev-rg"
  resource_group_id                      = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg"
  location                               = "westus2"
  storage_account_name                   = "mgv2devabc123def456"
  application_insights_connection_string = "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://westus2.in.applicationinsights.azure.com/"
  cosmos_account_endpoint                = "https://mgv2dev.documents.azure.com/"
  cosmos_database_name                   = "meatgeek-v2-dev-db"
  cooks_container_name                   = "cooks"
  devices_container_name                 = "devices"
  temperatures_container_name            = "temperatures"
  users_container_name                   = "users"
  recipes_container_name                 = "recipes"
  temperature_rollups_container_name     = "temperature-rollups"
  leases_container_name                  = "leases"
  eventhub_namespace_fqdn                = "meatgeek-v2-dev-eventhub-ns-abc123def456.servicebus.windows.net"
  signalr_service_uri                    = "https://meatgeek-v2-dev-signalr-abc123def456.service.signalr.net"
  iothub_service_hostname                = "meatgeek-v2-dev-iothub-abc123def456.azure-devices.net"
  trace_sampling_percentage              = 100
  temperature_broadcast_consumer_group   = "api-broadcast"
  targets_consumer_group                 = "api-targets"
  cors_allowed_origins                   = ["http://localhost:4200"]
  auth_active_directory_client_id        = "11111111-1111-1111-1111-111111111111"
  auth_active_directory_tenant_id        = "22222222-2222-2222-2222-222222222222"
  auth_allowed_audiences                 = ["api://meatgeek-v2-dev-api"]
  auth_allowed_client_app_ids            = ["04b07795-8ddb-461a-bbee-02f9e1bf7b46"]
}

# --- dev SCALE-TO-ZERO -------------------------------------------------------
# always_ready = 0 renders an empty alwaysReady list: no warm instance, ~$0 idle.
run "dev_always_ready_zero_scales_to_zero" {
  command = plan
  variables {
    always_ready           = 0
    instance_memory_in_mb  = 2048
    maximum_instance_count = 40
  }
  assert {
    condition     = length(azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.alwaysReady) == 0
    error_message = "dev (always_ready=0) must render NO alwaysReady entry — scale-to-zero, ~$0 idle"
  }
  # The scale knobs still flow onto the resource even with no warm instances.
  assert {
    condition     = azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.instanceMemoryMB == 2048
    error_message = "instance_memory_in_mb must flow from the tfvars var onto functionAppConfig.scaleAndConcurrency.instanceMemoryMB"
  }
  assert {
    condition     = azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.maximumInstanceCount == 40
    error_message = "maximum_instance_count must flow from the tfvars var onto functionAppConfig.scaleAndConcurrency.maximumInstanceCount"
  }
}

# --- prod ALWAYS-READY -------------------------------------------------------
# always_ready >= 1 renders exactly one warm "http" group at instance_count.
run "prod_always_ready_warm_baseline" {
  command = plan
  variables {
    always_ready           = 1
    instance_memory_in_mb  = 2048
    maximum_instance_count = 100
  }
  assert {
    condition     = length(azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.alwaysReady) == 1
    error_message = "prod (always_ready>=1) must render exactly one alwaysReady entry (warm baseline)"
  }
  assert {
    condition     = one(azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.alwaysReady).name == "http"
    error_message = "the warm group must target the built-in \"http\" group (all HTTP-triggered functions)"
  }
  assert {
    condition     = one(azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.alwaysReady).instanceCount == 1
    error_message = "the warm group instance_count must equal var.always_ready"
  }
  assert {
    condition     = azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.maximumInstanceCount == 100
    error_message = "prod maximum_instance_count must flow onto functionAppConfig.scaleAndConcurrency.maximumInstanceCount"
  }
}

# A higher prod always_ready must scale the warm group, not clamp to 1.
run "prod_always_ready_honours_requested_count" {
  command = plan
  variables {
    always_ready = 3
  }
  assert {
    condition     = one(azapi_resource.function_app.body.properties.functionAppConfig.scaleAndConcurrency.alwaysReady).instanceCount == 3
    error_message = "always_ready must render the requested warm instance_count verbatim (not clamp to 1)"
  }
}

# --- Flex-FORBIDDEN app settings PRUNED --------------------------------------
# Flex manages the runtime and the package mount, so the classic settings must be
# absent; FUNCTIONS_WORKER_RUNTIME fails a Flex create with 400 (ExtendedCode
# 51021). Names match case-insensitively, as App Service treats them.
run "flex_deprecated_app_settings_are_pruned" {
  command = plan
  # The apply-breaking key: FUNCTIONS_WORKER_RUNTIME must NOT be an app setting.
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "functions_worker_runtime")
    error_message = "FUNCTIONS_WORKER_RUNTIME is REJECTED on Flex (400 BadRequest 51021) — the runtime is functionAppConfig.runtime, not an app setting"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "functions_extension_version")
    error_message = "FUNCTIONS_EXTENSION_VERSION is Flex-managed — must not be in the app settings"
  }
  # Host storage: the connection-string form and every *ServiceUri variant are
  # absent, and the identity-based account-name form is present (without it the
  # host cannot reach its own storage).
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "azurewebjobsstorage")
    error_message = "The bare AzureWebJobsStorage (connection-string) form must NOT be an app setting — it carries a shared key/SAS and the account sets allowSharedKeyAccess=false. Host storage authenticates by managed identity via AzureWebJobsStorage__accountName"
  }
  # Exactly one host-storage form, as a set equality, so an unnamed variant fails too.
  assert {
    condition     = [for n in sort([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)]) : n if startswith(n, "azurewebjobsstorage")] == ["azurewebjobsstorage__accountname"]
    error_message = "Host storage must be configured by EXACTLY ONE setting — the identity-based account-name form AzureWebJobsStorage__accountName. No __blobServiceUri/__queueServiceUri/__tableServiceUri variant may be published alongside it: the account-name and service-URI forms are ALTERNATIVES (the service-URI form is for sovereign clouds / custom / private endpoints, and this account is on standard Azure DNS with no private endpoint and no VNet). Publishing both forms, or the wrong one, is its own defect (MG-58)"
  }
  # …and it names the FUNCTIONS STORAGE ACCOUNT. Asserted against the module input
  # rather than a literal restated here (the MG-51 convention), so a rename of the
  # account cannot silently decouple the host from its own storage.
  assert {
    condition     = { for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name => s.value }["AzureWebJobsStorage__accountName"] == var.storage_account_name
    error_message = "AzureWebJobsStorage__accountName must be the functions storage account NAME (a name, NOT a credential — no key, no SAS, no connection string). Without it the host cannot authenticate to its own required storage: azure.functions.webjobs.storage reports Unhealthy/AuthenticationFailed every ~30s and timer schedule status / singleton leases cannot be persisted (MG-58)"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "website_node_default_version")
    error_message = "WEBSITE_NODE_DEFAULT_VERSION is Flex-deprecated (Flex sets functionAppConfig.runtime) — must not be in the app settings"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "website_contentazurefileconnectionstring")
    error_message = "WEBSITE_CONTENTAZUREFILECONNECTIONSTRING is Flex-deprecated (no Azure Files content share) — must not be in the app settings"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "website_contentshare")
    error_message = "WEBSITE_CONTENTSHARE is Flex-deprecated (no Azure Files content share) — must not be in the app settings"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "website_run_from_package")
    error_message = "WEBSITE_RUN_FROM_PACKAGE is Flex-deprecated (Flex manages the package mount) — must not be in the app settings"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "website_time_zone")
    error_message = "WEBSITE_TIME_ZONE is a Flex-deprecated legacy setting — must not be in the app settings"
  }
  # Positive control: the runtime IS declared via the Flex-native field, not a setting.
  assert {
    condition     = azapi_resource.function_app.body.properties.functionAppConfig.runtime.name == "node" && azapi_resource.function_app.body.properties.functionAppConfig.runtime.version == "24"
    error_message = "Flex runtime must be declared node/24 via functionAppConfig.runtime (not a WEBSITE_* app setting)"
  }
  # Positive control: pruning must not strip the identity-based settings the app
  # needs (Cosmos, IoT, SignalR, App Insights).
  assert {
    condition     = contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name], "APPLICATIONINSIGHTS_AUTHENTICATION_STRING")
    error_message = "the AAD-identity App Insights auth setting (APPLICATIONINSIGHTS_AUTHENTICATION_STRING) must REMAIN after pruning the Flex-forbidden keys"
  }
  assert {
    condition     = { for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name => s.value }["APPLICATIONINSIGHTS_CONNECTION_STRING"] == var.application_insights_connection_string
    error_message = "the App Insights connection string must REMAIN in the app settings (APPLICATIONINSIGHTS_CONNECTION_STRING = var.application_insights_connection_string)"
  }
  assert {
    condition     = contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name], "COSMOSDB__accountEndpoint")
    error_message = "the identity-based COSMOSDB__accountEndpoint setting must REMAIN after pruning the Flex-forbidden keys"
  }
  assert {
    condition     = contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name], "IOTHUB_EVENTS__fullyQualifiedNamespace")
    error_message = "the identity-based IOTHUB_EVENTS__fullyQualifiedNamespace setting must REMAIN after pruning the Flex-forbidden keys"
  }
  assert {
    condition     = contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name], "AzureSignalRConnectionString__serviceUri")
    error_message = "the identity-based AzureSignalRConnectionString__serviceUri setting must REMAIN after pruning the Flex-forbidden keys"
  }
}

# --- app-deploy-principal deployment-container grant -------------------------
# With app_deploy_principal_object_id set, that principal gets Storage Blob Data
# Contributor on the deployment container alone.
run "deploy_principal_gets_scoped_blob_write_when_set" {
  command = plan
  variables {
    app_deploy_principal_object_id = "2199ba47-ffae-4cba-86a5-acaa34113d9a"
  }
  assert {
    condition     = length(azurerm_role_assignment.deploy_principal_deployment_container) == 1
    error_message = "a non-empty app_deploy_principal_object_id must materialise the deploy-container role assignment"
  }
  assert {
    condition     = azurerm_role_assignment.deploy_principal_deployment_container[0].role_definition_name == "Storage Blob Data Contributor"
    error_message = "the deploy principal must get Storage Blob Data Contributor (write the package ZIP), not a broader role"
  }
  assert {
    condition     = azurerm_role_assignment.deploy_principal_deployment_container[0].principal_id == "2199ba47-ffae-4cba-86a5-acaa34113d9a"
    error_message = "the grant must target the supplied app-deploy principal object id"
  }
}

# Guard the count/var pattern: an EMPTY object id skips the grant entirely so a
# bare `terraform validate`/plan still works (no dangling principal).
run "deploy_principal_grant_skipped_when_unset" {
  command = plan
  variables {
    app_deploy_principal_object_id = ""
  }
  assert {
    condition     = length(azurerm_role_assignment.deploy_principal_deployment_container) == 0
    error_message = "an empty app_deploy_principal_object_id must skip the deploy-container grant (count-guarded)"
  }
}

# --- Flex scale-knob variable validations (fail-closed on mis-tuning) ---------
# instance_memory_in_mb is restricted to the Flex-supported tiers; a bogus tier
# must be rejected at plan time, not silently applied.
run "rejects_unsupported_instance_memory_tier" {
  command = plan
  variables {
    instance_memory_in_mb = 1024
  }
  expect_failures = [var.instance_memory_in_mb]
}

# maximum_instance_count must be a sane horizontal ceiling (1..1000).
run "rejects_zero_maximum_instance_count" {
  command = plan
  variables {
    maximum_instance_count = 0
  }
  expect_failures = [var.maximum_instance_count]
}

# always_ready must be non-negative (0 = scale-to-zero).
run "rejects_negative_always_ready" {
  command = plan
  variables {
    always_ready = -1
  }
  expect_failures = [var.always_ready]
}

# --- The COMPLETE settings collection ----------------------------------------
# A site PUT replaces the whole collection, so pin it exactly: adding a setting
# is a deliberate edit to this test. AzureWebJobsStorage__accountName is present;
# the scalar AzureWebJobsStorage and DEPLOYMENT_STORAGE_CONNECTION_STRING are not.
run "app_settings_are_exactly_the_declared_collection" {
  command = plan
  assert {
    condition = jsonencode(sort([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name])) == jsonencode(sort([
      "APPLICATIONINSIGHTS_AUTHENTICATION_STRING",
      "APPLICATIONINSIGHTS_CONNECTION_STRING",
      "APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE",
      "AzureSignalRConnectionString__serviceUri",
      "AzureWebJobsStorage__accountName",
      "COSMOSDB_COOKS_CONTAINER_NAME",
      "COSMOSDB_DATABASE_NAME",
      "COSMOSDB_DEVICES_CONTAINER_NAME",
      "COSMOSDB_RECIPES_CONTAINER_NAME",
      "COSMOSDB_TEMPERATURE_ROLLUPS_CONTAINER_NAME",
      "COSMOSDB_LEASES_CONTAINER_NAME",
      "COSMOSDB_TEMPERATURES_CONTAINER_NAME",
      "COSMOSDB_USERS_CONTAINER_NAME",
      "COSMOSDB__accountEndpoint",
      "IOTHUB_EVENTS__fullyQualifiedNamespace",
      "IOTHUB_SERVICE_HOSTNAME",
      "MEATGEEK_ENVIRONMENT",
      "OTEL_TRACES_SAMPLER",
      "OTEL_TRACES_SAMPLER_ARG",
      "TARGETS_CONSUMER_GROUP",
      "TEMPERATURE_BROADCAST_CONSUMER_GROUP",
    ]))
    error_message = "The Function App's app settings must be exactly the declared collection. azapi PUTs this list as the site's COMPLETE settings, so an added or dropped name changes the deployed app"
  }
  assert {
    condition     = contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "azurewebjobsstorage__accountname")
    error_message = "AzureWebJobsStorage__accountName must be declared (host storage by managed identity, MG-58)"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "azurewebjobsstorage")
    error_message = "The scalar AzureWebJobsStorage setting must not be declared, in any letter case (HAR-15)"
  }
  assert {
    condition     = !contains([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)], "deployment_storage_connection_string")
    error_message = "DEPLOYMENT_STORAGE_CONNECTION_STRING must not be declared, in any letter case (HAR-15)"
  }
  # No two settings may differ only in case: App Service would keep one of
  # them, and which one is not something this config controls.
  assert {
    condition     = length(distinct([for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : lower(s.name)])) == length(azapi_resource.function_app.body.properties.siteConfig.appSettings)
    error_message = "App setting names must be unique case-insensitively"
  }
  # CORS and the TLS floor travel in the same siteConfig PUT.
  assert {
    condition     = jsonencode(azapi_resource.function_app.body.properties.siteConfig.cors.allowedOrigins) == jsonencode(var.cors_allowed_origins) && azapi_resource.function_app.body.properties.siteConfig.cors.supportCredentials == true
    error_message = "CORS must be exactly the per-environment allowed origins, with credentials (the web app's resend, #1043)"
  }
  assert {
    condition     = azapi_resource.function_app.body.properties.siteConfig.minTlsVersion == "1.2" && azapi_resource.function_app.body.properties.siteConfig.scmMinTlsVersion == "1.2"
    error_message = "The app and SCM endpoints must keep a TLS 1.2 floor"
  }
}

# --- Trace sampling ------------------------------------------------------------
# Parent-based, at the environment's ratio (#433 decision 2): dev keeps every
# trace, prod 50%, and APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE matches.
run "dev_keeps_every_trace_parent_based" {
  command = plan
  assert {
    condition = {
      for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name => s.value
      if contains(["OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG", "APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE"], s.name)
      } == {
      OTEL_TRACES_SAMPLER                     = "parentbased_trace_id_ratio"
      OTEL_TRACES_SAMPLER_ARG                 = "1"
      APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE = "100"
    }
    error_message = "dev must sample parent-based at ratio 1 (100%)"
  }
}

run "prod_samples_half_parent_based" {
  command = plan
  variables {
    environment               = "prod"
    trace_sampling_percentage = 50
  }
  assert {
    condition = {
      for s in azapi_resource.function_app.body.properties.siteConfig.appSettings : s.name => s.value
      if contains(["OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG", "APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE"], s.name)
      } == {
      OTEL_TRACES_SAMPLER                     = "parentbased_trace_id_ratio"
      OTEL_TRACES_SAMPLER_ARG                 = "0.5"
      APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE = "50"
    }
    error_message = "prod must sample parent-based at ratio 0.5 (50%)"
  }
}

run "trace_sampling_percentage_out_of_range_is_refused" {
  command = plan
  variables {
    trace_sampling_percentage = 0
  }
  expect_failures = [var.trace_sampling_percentage]
}
