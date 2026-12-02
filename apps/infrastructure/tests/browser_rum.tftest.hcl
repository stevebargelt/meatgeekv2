# Plan-level test for the browser RUM Application Insights resource (#592,
# docs/adr/0005).
#
# Runs the ROOT module with MOCKED providers: no live Azure, no credentials, no
# apply (static check 15). It pins:
#
#   - browser_rum_enabled defaults to false (prod): no resource, null output;
#   - on (dev.tfvars): exactly one web App Insights resource with local auth ON,
#     in the same Log Analytics workspace as the API's, and the output that the
#     web build reads;
#   - the API's App Insights resource keeps local auth OFF either way.
#
# Resource ids and the connection string are unknown at plan under the mock,
# and CI's Terraform ~1.9 has no `override_during = plan`, so "same workspace"
# and "the output is this resource's connection string" are asserted against
# the source with file(), with a non-vacuity run for the detector. The
# authoritative check on values is tf-plan-secret-inspection.sh, which allows
# exactly this resource with local auth on and exactly this output.
#
# Run:  terraform -chdir=apps/infrastructure test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}
mock_provider "time" {}

override_module {
  target = module.iot_hub
  outputs = {
    iot_hub_id                                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Devices/IotHubs/meatgeek-v2-dev-iothub"
    iot_hub_name                              = "meatgeek-v2-dev-iothub"
    hostname                                  = "meatgeek-v2-dev-iothub.azure-devices.net"
    identity_principal_id                     = "33333333-3333-3333-3333-333333333333"
    eventhub_namespace_id                     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.EventHub/namespaces/meatgeek-v2-dev-ehns"
    eventhub_namespace_fqdn                   = "meatgeek-v2-dev-ehns.servicebus.windows.net"
    temperature_broadcast_consumer_group_name = "api-broadcast"
    targets_consumer_group_name               = "api-targets"
  }
}

override_data {
  target = data.azurerm_client_config.current
  values = {
    subscription_id = "subscription-under-test"
    tenant_id       = "00000000-0000-0000-0000-000000000000"
  }
}

# Placeholder ids only. The functions_auth_* values are here because
# modules/functions refuses, by precondition, to plan a Function App without
# Easy Auth; they are not what this test is about.
variables {
  environment                      = "dev"
  functions_auth_client_id         = "11111111-1111-1111-1111-111111111111"
  functions_auth_tenant_id         = "00000000-0000-0000-0000-000000000000"
  functions_auth_allowed_audiences = ["api://11111111-1111-1111-1111-111111111111"]
}

run "off_by_default" {
  command = plan

  assert {
    condition     = var.browser_rum_enabled == false
    error_message = "browser_rum_enabled must default to false, so prod creates no RUM resource"
  }

  assert {
    condition     = length(azurerm_application_insights.browser_rum) == 0
    error_message = "no browser RUM resource may be created while browser_rum_enabled is false"
  }

  assert {
    condition     = output.browser_rum_connection_string == null
    error_message = "the browser RUM output must be null when there is no resource"
  }

  assert {
    condition     = azurerm_application_insights.main.local_authentication_enabled == false
    error_message = "the API's App Insights resource must keep local auth off (Entra only)"
  }
}

run "on_in_dev" {
  command = plan

  variables {
    browser_rum_enabled = true
  }

  assert {
    condition     = length(azurerm_application_insights.browser_rum) == 1
    error_message = "browser_rum_enabled must create exactly one browser RUM resource"
  }

  assert {
    condition     = azurerm_application_insights.browser_rum[0].local_authentication_enabled == true
    error_message = "the browser RUM resource must keep local auth on: the JavaScript SDK cannot use Entra (docs/adr/0005)"
  }

  assert {
    condition     = azurerm_application_insights.browser_rum[0].application_type == "web"
    error_message = "the browser RUM resource must be a web App Insights resource"
  }

  assert {
    condition     = azurerm_application_insights.browser_rum[0].name == "meatgeek-v2-dev-web-rum"
    error_message = "the browser RUM resource must be named meatgeek-v2-dev-web-rum"
  }

  assert {
    condition     = azurerm_application_insights.main.local_authentication_enabled == false
    error_message = "the API's App Insights resource must stay Entra only when the RUM resource exists"
  }
}

# Same workspace, and the output carries this resource's connection string,
# read from source (the values are unknown at plan under the mock).
run "wired_to_the_shared_workspace_and_output" {
  command = plan

  variables {
    browser_rum_enabled = true
  }

  assert {
    condition     = can(regex("(?m)^\\s*workspace_id\\s*=\\s*azurerm_log_analytics_workspace\\.main\\.id\\s*$", regex("(?ms)^resource \"azurerm_application_insights\" \"browser_rum\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "the browser RUM resource must use the API's Log Analytics workspace (azurerm_log_analytics_workspace.main)"
  }

  # Non-vacuity: the same detector finds the API resource's workspace.
  assert {
    condition     = can(regex("(?m)^\\s*workspace_id\\s*=\\s*azurerm_log_analytics_workspace\\.main\\.id\\s*$", regex("(?ms)^resource \"azurerm_application_insights\" \"main\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "the workspace detector must find the API resource's workspace_id, or it proves nothing about the RUM one"
  }

  assert {
    condition     = can(regex("(?m)^\\s*local_authentication_enabled\\s*=\\s*false\\s*$", regex("(?ms)^resource \"azurerm_application_insights\" \"main\" \\{\\n(.*?)^\\}", file("${path.module}/main.tf"))[0]))
    error_message = "the API's App Insights block must set local_authentication_enabled = false"
  }

  assert {
    condition     = can(regex("(?ms)^output \"browser_rum_connection_string\" \\{[^}]*azurerm_application_insights\\.browser_rum\\[\\*\\]\\.connection_string", file("${path.module}/outputs.tf")))
    error_message = "browser_rum_connection_string must output the browser RUM resource's own connection string"
  }
}
