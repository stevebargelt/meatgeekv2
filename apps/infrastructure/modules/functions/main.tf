# Azure Functions module: one Flex Consumption (FC1) Function App for dev and prod
# (docs/adr/0003-functions-run-on-flex-consumption-in-west-us-2.md).
#
# - azapi is the only writer of the site, its Easy Auth config and its storage
#   (docs/adr/0004-azapi-is-the-only-writer-of-the-function-app.md).
# - The app runs under a system-assigned managed identity: Cosmos, storage, Event
#   Hubs, SignalR and App Insights are reached by identity, and no connection
#   string or key is in app settings or state, except the App Insights
#   connection string, which is inert while its local auth is off
#   (docs/adr/0005-data-service-keys-in-state-are-inert.md).
# - Deployment storage (functionAppConfig) and host storage
#   (AzureWebJobsStorage__accountName) are separate surfaces on one account with
#   shared keys off; each is asserted on its own.
# - CORS is explicit per environment, and Easy Auth is fail-closed: the plan is
#   refused without an Entra provider.

terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    # azapi creates the storage account and its deployment container over the ARM
    # control plane, so no storage data-plane call needs a key or a data role (ADR 0004).
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }
}

locals {
  # Storage account names are 3-24 lowercase alphanumerics, globally unique: the
  # root derives this from a subscription hash. substr() is a defensive cap.
  functions_storage_account_name = substr(var.storage_account_name, 0, 24)

  # One name for the container, the site's endpoint, the deploy role's scope and
  # the output.
  deployment_container_name = "deployment-package"

  # A plain container URL (no SAS, no key), composed from the name because the
  # azapi account exposes no blob endpoint attribute.
  deployment_container_endpoint = "https://${local.functions_storage_account_name}.blob.core.windows.net/${local.deployment_container_name}"

  # Globally unique: the subscription-derived suffix keeps <name>.azurewebsites.net
  # unique and inside the 60-character limit.
  function_app_name = "${var.resource_prefix}-func-${var.global_suffix}"

  # ARM api-version for the site and its config children. One value, so the
  # resources and the import ids the root module builds (outputs.tf) agree.
  web_api_version = "2024-04-01"

  # Derived from inputs so it is known at plan time; the root's import block uses
  # it through function_app_import_ids (the resource's own id would be a cycle).
  function_app_resource_id = "${var.resource_group_id}/providers/Microsoft.Web/sites/${local.function_app_name}"

  # THE COMPLETE APP SETTINGS COLLECTION: a site PUT replaces the whole
  # collection, so this map is every setting the app has after an apply.
  # Deliberately absent, and asserted absent by the module tests and
  # tf-static-checks.sh:
  #   * scalar `AzureWebJobsStorage` — the host reads it before the identity form,
  #     so it would kill host storage.
  #   * `DEPLOYMENT_STORAGE_CONNECTION_STRING` — deployment storage uses identity.
  #   * Flex-forbidden classic settings (FUNCTIONS_WORKER_RUNTIME,
  #     FUNCTIONS_EXTENSION_VERSION, WEBSITE_NODE_DEFAULT_VERSION, WEBSITE_CONTENT*,
  #     WEBSITE_RUN_FROM_PACKAGE, WEBSITE_TIME_ZONE); FUNCTIONS_WORKER_RUNTIME fails a
  #     Flex create with 400 (ExtendedCode 51021).
  function_app_settings = merge({
    # Host storage by identity, in the account-name form: a name, not a
    # credential. Not the service-URI form, which is for accounts outside standard
    # Azure DNS; revisit if the app moves behind private endpoints.
    "AzureWebJobsStorage__accountName" = local.functions_storage_account_name

    # App Insights ingestion by AAD (Authorization=AAD). The connection string's
    # ikey is inert while the App Insights resource has local auth off; the
    # secret-inspection gate enforces that coupling (ADR 0005).
    "APPLICATIONINSIGHTS_CONNECTION_STRING"     = var.application_insights_connection_string
    "APPLICATIONINSIGHTS_AUTHENTICATION_STRING" = "Authorization=AAD"
    "APPLICATIONINSIGHTS_SAMPLING_PERCENTAGE"   = tostring(var.trace_sampling_percentage)

    # The API's OpenTelemetry sampler (read by @azure/monitor-opentelemetry):
    # parent-based, so a trace continued from an inbound traceparent follows
    # that header's sampled flag, and only a trace the API starts is kept at
    # this ratio (#433 decision 2).
    "OTEL_TRACES_SAMPLER"     = "parentbased_trace_id_ratio"
    "OTEL_TRACES_SAMPLER_ARG" = tostring(var.trace_sampling_percentage / 100)

    # Cosmos DB — identity-based. Endpoint is non-secret; data-plane access is
    # granted via the Cosmos SQL role assignment in the root module.
    "COSMOSDB__accountEndpoint" = var.cosmos_account_endpoint

    # Read by the API (process.env.COSMOSDB_DATABASE_NAME). A name, so a database
    # replacement leaves it unchanged.
    "COSMOSDB_DATABASE_NAME" = var.cosmos_database_name

    # Read by the cooks adapter, which fails loudly without it. From the cosmos-db
    # module output, never a literal.
    "COSMOSDB_COOKS_CONTAINER_NAME" = var.cooks_container_name

    # The other entity containers, sourced the same way as cooks.
    "COSMOSDB_DEVICES_CONTAINER_NAME"      = var.devices_container_name
    "COSMOSDB_TEMPERATURES_CONTAINER_NAME" = var.temperatures_container_name
    "COSMOSDB_USERS_CONTAINER_NAME"        = var.users_container_name
    "COSMOSDB_RECIPES_CONTAINER_NAME"      = var.recipes_container_name

    # The chart read model's rollup container and the change-feed lease container.
    "COSMOSDB_TEMPERATURE_ROLLUPS_CONTAINER_NAME" = var.temperature_rollups_container_name
    "COSMOSDB_LEASES_CONTAINER_NAME"              = var.leases_container_name

    # Event Hubs namespace for IoT telemetry; the identity holds Data Receiver.
    "IOTHUB_EVENTS__fullyQualifiedNamespace" = var.eventhub_namespace_fqdn

    # broadcastTemperature's own consumer group on the temperature-data Event Hub.
    "TEMPERATURE_BROADCAST_CONSUMER_GROUP" = var.temperature_broadcast_consumer_group

    # The Milestone and Smoker rules' own consumer group on the same Event Hub.
    "TARGETS_CONSUMER_GROUP" = var.targets_consumer_group

    # Where the API writes device twin desired properties under its identity
    # (IoT Hub Twin Contributor, granted in the root module).
    "IOTHUB_SERVICE_HOSTNAME" = var.iothub_service_hostname

    # SignalR — identity-based. Service URI is non-secret; the identity is
    # granted SignalR Service Owner in the root module.
    "AzureSignalRConnectionString__serviceUri" = var.signalr_service_uri

    # "dev" or "prod": a non-secret label the running app reads.
    "MEATGEEK_ENVIRONMENT" = var.environment
    },
    # The APNs signing key's vault URI and name (non-secret). The key never leaves
    # the vault: the app signs through Key Vault under its identity. Present only
    # where the vault exists; absent, not empty, elsewhere.
    var.apns_key_vault_uri == "" ? {} : {
      "APNS_KEY_VAULT_URI" = var.apns_key_vault_uri
      "APNS_KEY_NAME"      = var.apns_key_name
    },
    # Non-secret Apple identifiers (key id, team id, bundle id, APNs host), each
    # published only when set, so the API's health probe names a missing one.
    var.apns_key_vault_uri == "" || var.apns_key_id == "" ? {} : { "APNS_KEY_ID" = var.apns_key_id },
    var.apns_key_vault_uri == "" || var.apns_team_id == "" ? {} : { "APNS_TEAM_ID" = var.apns_team_id },
    var.apns_key_vault_uri == "" || var.apns_bundle_id == "" ? {} : { "APNS_BUNDLE_ID" = var.apns_bundle_id },
    var.apns_key_vault_uri == "" || var.apns_host == "" ? {} : { "APNS_HOST" = var.apns_host },
    # Dev only (#252): a shorter lock-screen restart interval, so a restart can
    # be watched in minutes. Absent unless set; the API ignores it outside dev.
    var.live_activity_restart_after_minutes == 0 ? {} : {
      "LIVE_ACTIVITY_RESTART_AFTER_MINUTES" = tostring(var.live_activity_restart_after_minutes)
    },
    # #595: where POST /otlp/v1/traces and /otlp/v1/metrics forward, each only
    # where its ingestion exists (dev).
    var.otlp_traces_endpoint == "" ? {} : { "MEATGEEK_OTLP_TRACES_ENDPOINT" = var.otlp_traces_endpoint },
    var.otlp_metrics_endpoint == "" ? {} : { "MEATGEEK_OTLP_METRICS_ENDPOINT" = var.otlp_metrics_endpoint },
  )
}

# Functions storage account, created by azapi over the ARM control plane: the
# azurerm storage account makes its own shared-key data-plane reads, which fail
# with allowSharedKeyAccess=false (ADR 0004). Shared keys stay off; the app's
# identity holds the blob role below and reads its package over that identity.
resource "azapi_resource" "functions_storage" {
  type      = "Microsoft.Storage/storageAccounts@2023-05-01"
  name      = local.functions_storage_account_name
  parent_id = var.resource_group_id
  location  = var.location
  tags      = var.tags

  body = {
    # Standard_LRS StorageV2.
    sku = {
      name = "Standard_LRS"
    }
    kind = "StorageV2"
    properties = {
      # min_tls_version = "TLS1_2" on the former azurerm resource.
      minimumTlsVersion = "TLS1_2"
      # shared_access_key_enabled = false — the secrets-out-of-state invariant,
      # now expressed in the azapi body. No account key can authenticate or leak.
      allowSharedKeyAccess     = false
      allowBlobPublicAccess    = false
      supportsHttpsTrafficOnly = true
    }
  }
}

# Flex deployment package container, read by the app's identity. Created over the
# control plane because a data-plane create would need a Blob Data role on an
# account this same apply creates. Private: nothing reads it anonymously.
resource "azapi_resource" "deployment_container" {
  type      = "Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01"
  name      = local.deployment_container_name
  parent_id = "${azapi_resource.functions_storage.id}/blobServices/default"

  body = {
    properties = {
      publicAccess = "None"
    }
  }
}

# Flex Consumption plan (FC1). Per-execution billing; scale-to-zero when
# always_ready is 0 (dev), a warm baseline when it is not (prod).
resource "azurerm_service_plan" "functions" {
  name                = "${var.resource_prefix}-func-plan"
  resource_group_name = var.resource_group_name
  location            = var.location
  os_type             = "Linux"
  sku_name            = "FC1"

  tags = var.tags
}

# Function App, Flex Consumption, owned only by azapi: the azurerm Flex resource
# wrote a scalar AzureWebJobsStorage on every update, which killed host storage
# (docs/adr/0004-azapi-is-the-only-writer-of-the-function-app.md). Nothing else
# may write Microsoft.Web/sites/<app> or its config/* children;
# tf-static-checks.sh refuses any azurerm site-writing resource. The root adopts
# the existing site with an import block, so its identity is never recreated.
# ignore_casing: ARM echoes some values in another case (serverFarmId), and the
# drift plan would never converge without it.
resource "azapi_resource" "function_app" {
  type      = "Microsoft.Web/sites@${local.web_api_version}"
  name      = local.function_app_name
  parent_id = var.resource_group_id
  location  = var.location
  tags      = var.tags

  ignore_casing = true

  # The runtime credential for every service. Imported with the site, never recreated.
  identity {
    type = "SystemAssigned"
    # LOAD-BEARING: keeps principal_id known on every plan. azapi copies the state
    # identity into the plan only when identity_ids match exactly ([] != null), and
    # principal_id is ForceNew on the six role assignments that read it. Guarded by
    # tf-static-checks.sh check 9c and the system_identity_keeps_principal_id_known test.
    identity_ids = []
  }

  body = {
    kind = "functionapp,linux"
    properties = {
      # Flex still needs a plan, but it is the FC1 Flex plan above.
      serverFarmId = azurerm_service_plan.functions.id

      functionAppConfig = {
        # Identity-authenticated blob deployment: no file share, no key, no
        # connection string.
        deployment = {
          storage = {
            type  = "blobContainer"
            value = local.deployment_container_endpoint
            authentication = {
              type = "SystemAssignedIdentity"
            }
          }
        }

        # Flex declares the runtime here; FUNCTIONS_WORKER_RUNTIME as a setting is
        # rejected on Flex (400, ExtendedCode 51021).
        runtime = {
          name    = "node"
          version = "24"
        }

        # Per-environment scale. always_ready 0 (dev) means an empty list and
        # scale-to-zero; 1 or more (prod) keeps one warm "http" group.
        scaleAndConcurrency = {
          instanceMemoryMB     = var.instance_memory_in_mb
          maximumInstanceCount = var.maximum_instance_count
          alwaysReady = [
            for instances in(var.always_ready > 0 ? [var.always_ready] : []) : {
              name          = "http"
              instanceCount = instances
            }
          ]
        }
      }

      siteConfig = {
        # The complete collection: what is not here is removed. See
        # local.function_app_settings.
        appSettings = [
          for setting_name in sort(keys(local.function_app_settings)) : {
            name  = setting_name
            value = local.function_app_settings[setting_name]
          }
        ]

        # Explicit origins, no wildcard; an empty list allows no cross-origin access.
        # App Service CORS has no header list: a preflight gets back the headers it
        # asked for, so the web app's Authorization, traceparent and tracestate pass.
        # Credentials are allowed for those origins only so the web app can resend a
        # request that got no answer on a new connection: it sends the resend with
        # credentials (#1043, apps/web/src/api/request-policy.ts). The API sets no
        # cookie and authenticates by bearer token, so this lets nothing more through.
        cors = {
          allowedOrigins     = var.cors_allowed_origins
          supportCredentials = true
        }

        # TLS 1.2 floor on the app and its SCM endpoint — the values the azurerm
        # resource sent by default, now stated rather than inherited.
        minTlsVersion    = "1.2"
        scmMinTlsVersion = "1.2"
      }
    }
  }

  # Read back the default hostname for the module outputs.
  response_export_values = ["properties.defaultHostName"]

  # The endpoint is a composed URL, not a reference, so order after the container.
  depends_on = [azapi_resource.deployment_container]
}

# Easy Auth (config/authsettingsV2), FAIL-CLOSED, as its own azapi resource: it
# does not touch app settings. Bearer-token validation only: no client secret, the
# API's App ID URI in allowedAudiences, no browser challenge, no token store.
# allowedApplications lists the CALLING clients (var.auth_allowed_client_app_ids),
# never the API's own registration.
resource "azapi_resource" "function_app_auth" {
  type      = "Microsoft.Web/sites/config@${local.web_api_version}"
  name      = "authsettingsV2"
  parent_id = azapi_resource.function_app.id

  ignore_casing = true

  body = {
    properties = {
      platform = {
        enabled        = true
        runtimeVersion = "~1"
      }
      globalValidation = {
        requireAuthentication       = true
        unauthenticatedClientAction = "Return401"
      }
      identityProviders = {
        azureActiveDirectory = {
          enabled = true
          registration = {
            clientId     = var.auth_active_directory_client_id
            openIdIssuer = "https://login.microsoftonline.com/${var.auth_active_directory_tenant_id}/v2.0"
          }
          login = {
            disableWWWAuthenticate = true
          }
          validation = {
            allowedAudiences = var.auth_allowed_audiences
            defaultAuthorizationPolicy = {
              allowedApplications = var.auth_allowed_client_app_ids
            }
          }
        }
      }
      login = {
        tokenStore = {
          enabled                    = false
          tokenRefreshExtensionHours = 72
        }
        preserveUrlFragmentsForLogins = false
        nonce = {
          validateNonce           = true
          nonceExpirationInterval = "00:05:00"
        }
        cookieExpiration = {
          convention       = "FixedTime"
          timeToExpiration = "08:00:00"
        }
      }
      httpSettings = {
        requireHttps = true
        routes = {
          apiPrefix = "/.auth"
        }
        forwardProxy = {
          convention = "NoProxy"
        }
      }
    }
  }

  lifecycle {
    # ARM echoes the parent site's tags on this child, and its schema has no `tags`
    # property, so ignore tags (only): otherwise the drift plan shows `tags -> null`
    # forever. Guarded by tf-static-checks.sh check 9d and the
    # auth_config_ignores_echoed_parent_tags test.
    ignore_changes = [tags]

    # Fail-closed: no Entra client id, no deploy. Set auth_active_directory_client_id
    # from the dev API registration (bootstrap runbook) before applying.
    precondition {
      condition     = var.auth_active_directory_client_id != ""
      error_message = "Function App Easy Auth is not configured: set auth_active_directory_client_id to the dev API Entra registration client id (MG-24 runbook). An empty value cannot produce valid authsettingsV2 (Azure requires >=1 identity provider), so deployment is refused fail-closed rather than shipping an anonymous Function App."
    }
    # Easy Auth is all-or-nothing: the issuer (from tenant_id) fixes which
    # tokens are trusted and the audience list fixes which are accepted. If
    # either is empty, bearer validation rejects EVERY token.
    precondition {
      condition     = var.auth_active_directory_client_id == "" || var.auth_active_directory_tenant_id != ""
      error_message = "Function App Easy Auth is incompletely configured: auth_active_directory_client_id is set but auth_active_directory_tenant_id is empty. openIdIssuer would point at an invalid issuer and bearer validation would reject every token. Set auth_active_directory_tenant_id to the dev API Entra tenant id (MG-24 runbook)."
    }
    precondition {
      condition     = var.auth_active_directory_client_id == "" || length(var.auth_allowed_audiences) > 0
      error_message = "Function App Easy Auth is incompletely configured: auth_active_directory_client_id is set but auth_allowed_audiences is empty. With no allowed audience, bearer validation rejects every token. Set auth_allowed_audiences to the dev API's accepted audience(s) (MG-24 runbook)."
    }
    # Azure Easy Auth treats an EMPTY allowedApplications as NO calling-client
    # restriction, silently disabling the calling-client guarantee. Require a
    # non-empty list once auth is enabled.
    precondition {
      condition     = var.auth_active_directory_client_id == "" || length(var.auth_allowed_client_app_ids) > 0
      error_message = "Function App Easy Auth is incompletely configured: auth_active_directory_client_id is set but auth_allowed_client_app_ids is empty. Azure Easy Auth treats an empty allowedApplications as no calling-client restriction, so ANY client holding a token for an allowed audience could call the API, contradicting the bearer-validation-only contract. Set auth_allowed_client_app_ids to the calling client app id(s) — the smoke-test client (the Azure CLI public client 04b07795-8ddb-461a-bbee-02f9e1bf7b46 by default, or a dedicated dev client) (MG-24 runbook)."
    }
  }
}

# --- Identity-based access grants for the Function App managed identity ------
# Storage Blob Data Owner on the app's own account: the documented minimum for
# host storage, and it reads the deployment package.
# https://learn.microsoft.com/azure/azure-functions/manage-connections?pivots=functions-auth-identity&tabs=host#permissions
# No queue role: only a Blob trigger, queue bindings or Durable Functions need one,
# and this app has none. Add it with the first.
# principal_type is explicit on every role assignment (ADR 0017).
resource "azurerm_role_assignment" "functions_storage_blob" {
  scope                = azapi_resource.functions_storage.id
  role_definition_name = "Storage Blob Data Owner"
  principal_id         = azapi_resource.function_app.identity[0].principal_id
  principal_type       = "ServicePrincipal"
}

# The separate app-deploy principal writes the package ZIP (OneDeploy), so it gets
# Blob Data write on the deployment container only. count-guarded so a plan with
# no principal still validates. Created by bootstrap before this apply.
resource "azurerm_role_assignment" "deploy_principal_deployment_container" {
  count                = var.app_deploy_principal_object_id != "" ? 1 : 0
  scope                = azapi_resource.deployment_container.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.app_deploy_principal_object_id
  principal_type       = "ServicePrincipal"
}
