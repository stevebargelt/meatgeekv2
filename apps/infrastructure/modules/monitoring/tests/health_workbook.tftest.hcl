# The "MeatGeek health" workbook (#600, #433 decision 11): the five objectives
# with their thresholds, RED per service and a per-Device panel, read back from
# the rendered data_json. MOCKED providers: no Azure, no credentials, no apply.
#
# Run:  terraform -chdir=apps/infrastructure/modules/monitoring test

mock_provider "azurerm" {}
mock_provider "time" {}

variables {
  resource_prefix              = "meatgeek-v2-dev"
  resource_group_name          = "meatgeek-v2-dev-rg"
  location                     = "westus2"
  log_analytics_workspace_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.OperationalInsights/workspaces/mgv2dev-law"
  log_analytics_workspace_name = "mgv2dev-law"
  application_insights_id      = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/mgv2dev-ai"
  iot_hub_id                   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Devices/IotHubs/mgv2dev-iothub"
  cosmos_db_id                 = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev-cosmos"
  function_app_id              = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Web/sites/mgv2dev-func"
  signalr_id                   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.SignalRService/SignalR/mgv2dev-signalr"
  resource_group_id            = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg"
  subscription_id              = "00000000000000000000000000000000"
}

# Dev: browser RUM and the Azure Monitor workspace both on.
run "dev_workbook_has_objectives_red_and_devices" {
  command = plan

  variables {
    browser_rum_enabled                 = true
    browser_rum_application_insights_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/mgv2dev-web-rum"
    client_metrics_enabled              = true
    client_metrics_workspace_id         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Monitor/accounts/meatgeek-v2-dev-amw"
  }

  assert {
    condition     = azurerm_application_insights_workbook.main.display_name == "MeatGeek health"
    error_message = "the workbook must be called MeatGeek health"
  }
  assert {
    condition     = !strcontains(azurerm_application_insights_workbook.main.data_json, "Populated in ticket")
    error_message = "the stub's placeholder text must be gone"
  }
  assert {
    condition = alltrue([for n in [
      "objective-reading-to-screen-web", "objective-reading-to-screen-ios",
      "objective-api-success",
      "objective-sign-in-success-web", "objective-sign-in-success-ios",
      "objective-lock-screen-activity-updates", "objective-device-silent",
      ] : contains([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items : i.name], n)
    ])
    error_message = "the five objectives must each have a panel, web and iOS where both measure it"
  }
  assert {
    # Each objective's title states its threshold, as the alert holds it.
    condition = alltrue([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items :
      strcontains(i.content.title, lookup({
        "objective-reading-to-screen-web"        = "95% within 10 s over 30 min"
        "objective-reading-to-screen-ios"        = "95% within 10 s over 30 min"
        "objective-api-success"                  = "≥ 99% over 30 min"
        "objective-sign-in-success-web"          = "≥ 95% over 1 h"
        "objective-sign-in-success-ios"          = "≥ 95% over 1 h"
        "objective-lock-screen-activity-updates" = "within 2 min of a Reading"
        "objective-device-silent"                = "10 min"
      }, i.name, ""))
      if startswith(i.name, "objective-")
    ])
    error_message = "each objective's title must state its threshold"
  }
  assert {
    condition = alltrue([for n in [
      "red-api-http", "red-api-triggers",
      "red-data-pusher-rate", "red-data-pusher-duration",
      "red-device-controller-rate", "red-device-controller-duration", "red-device-controller-probe-errors",
      ] : contains([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items : i.name], n)
    ])
    error_message = "RED must cover the API (HTTP and triggers), data-pusher and device-controller"
  }
  assert {
    condition = alltrue([for n in ["device-last-reading", "device-queue", "device-collector"] :
      contains([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items : i.name], n)
    ])
    error_message = "the per-Device panel must show the last Reading, the queue and the collector's health"
  }
  assert {
    # A Prometheus query reads the Azure Monitor workspace; a log query reads the
    # resource whose tables it names.
    condition = alltrue([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items :
      i.content.crossComponentResources == lookup({
        "microsoft.monitor/accounts"               = [var.client_metrics_workspace_id]
        "microsoft.operationalinsights/workspaces" = [var.log_analytics_workspace_id]
        "microsoft.insights/components"            = endswith(i.name, "-web") ? [var.browser_rum_application_insights_id] : [var.application_insights_id]
      }, i.content.resourceType, [])
      if i.type == 3
    ])
    error_message = "each query must read the resource that holds its data"
  }
  assert {
    condition = alltrue([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items :
      i.content.queryType == (i.content.resourceType == "microsoft.monitor/accounts" ? 16 : 0)
      if i.type == 3
    ])
    error_message = "Prometheus queries are queryType 16, log queries 0"
  }
  assert {
    # An update counts up to 3 min after its Reading, so the last minutes of an
    # Active Cook would show as missed until that window closes. The alert skips
    # them with ago(5m); so does the panel.
    condition = alltrue([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items :
      strcontains(i.content.query, "| where Minute < ago(5m)")
      if i.name == "objective-lock-screen-activity-updates"
    ])
    error_message = "the lock-screen panel must not count a Reading minute whose update window is still open"
  }
  assert {
    # #958 renamed the API's line from deviceSilence to deviceQuiet; the panel
    # reads both so the time range still shows the lines from before the rename.
    condition = alltrue([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items :
      strcontains(i.content.query, "Message startswith \"deviceQuiet \"") && strcontains(i.content.query, "Message startswith \"deviceSilence \"")
      if i.name == "objective-device-silent"
    ])
    error_message = "the Device Quiet panel must read the deviceQuiet line and the deviceSilence line from before #958"
  }
}

# Prod: no browser RUM and no Azure Monitor workspace. Nothing queries a
# resource that is not there; Reading to screen reads the API's push lag.
run "prod_workbook_without_rum_or_workspace" {
  command = plan

  assert {
    condition     = !strcontains(azurerm_application_insights_workbook.main.data_json, "microsoft.monitor/accounts")
    error_message = "without the workspace no item may query Prometheus"
  }
  assert {
    condition = alltrue([for n in ["objective-reading-to-screen-api", "objective-api-success", "objective-lock-screen-activity-updates", "objective-device-silent", "red-api-http", "red-api-triggers", "device-last-reading"] :
      contains([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items : i.name], n)
    ])
    error_message = "the API's objectives, its RED and the last Reading need neither browser RUM nor the workspace"
  }
  assert {
    condition = length([for i in jsondecode(azurerm_application_insights_workbook.main.data_json).items : i
      if endswith(i.name, "-web") || endswith(i.name, "-ios") || startswith(i.name, "red-data-pusher") || startswith(i.name, "red-device-controller")
    ]) == 0
    error_message = "panels whose data is not there must be left out"
  }
  assert {
    condition     = strcontains(azurerm_application_insights_workbook.main.data_json, "push_lag_ms")
    error_message = "without browser RUM, Reading to screen must read meatgeek.reading.push_lag_ms, as its alert does"
  }
}
