# Monitoring module signals on the rendered plan:
#   1. The SignalR diagnostic setting uses the `allLogs` category group: Free_F1
#      exposes no individual log categories.
#   2. The function-failure alert targets App Insights (requests/failed): a Flex
#      Function App has no platform failure metric.
#
# Runs the module as the config-under-test with MOCKED providers — NO live Azure,
# NO credentials, NO apply.
#
# Run:  terraform -chdir=apps/infrastructure/modules/monitoring test
# (init the module dir with `terraform init -backend=false` first).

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
  # MG-23: the out-of-band-persistence Activity Log alerts scope to the RESOURCE
  # GROUP id (an alert scope is a resource id, not a name).
  resource_group_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg"
  # Non-UUID placeholder — the tf-static-checks subscription-id guard forbids a
  # literal `subscription_id = "<uuid>"`, and the mocked provider needs no real GUID.
  subscription_id = "00000000000000000000000000000000"
}

# Defect 1 — SignalR diag uses the `allLogs` category GROUP, not individual
# ConnectivityLogs/MessagingLogs/HttpRequestLogs categories (Free_F1 exposes none
# of them). AllMetrics is retained.
run "signalr_diag_uses_alllogs_category_group" {
  command = plan

  # Exactly one enabled_log block, and it selects the group — not an individual
  # category. (mutation-check: reverting to three category blocks flips length to 3.)
  assert {
    condition     = length(azurerm_monitor_diagnostic_setting.signalr.enabled_log) == 1
    error_message = "SignalR diag must have exactly one enabled_log block (the allLogs category group)"
  }
  assert {
    condition     = one([for l in azurerm_monitor_diagnostic_setting.signalr.enabled_log : l.category_group]) == "allLogs"
    error_message = "SignalR diag enabled_log must use category_group = \"allLogs\""
  }
  assert {
    condition     = alltrue([for l in azurerm_monitor_diagnostic_setting.signalr.enabled_log : !contains(["ConnectivityLogs", "MessagingLogs", "HttpRequestLogs"], coalesce(l.category, "none"))])
    error_message = "SignalR diag must NOT set individual log categories (Free_F1 exposes only the allLogs group)"
  }
  assert {
    condition     = one([for m in azurerm_monitor_diagnostic_setting.signalr.enabled_metric : m.category]) == "AllMetrics"
    error_message = "SignalR diag must keep enabled_metric category = AllMetrics"
  }
}

# The budgets' explicit end_date (start + 10 years) is not asserted here: a mock
# reads the budget's time_period as unknown, and `command = apply` fails on mock
# action ids. infra-security-posture.spec.ts asserts it on the sources.

# The Cosmos diagnostic setting declares Requests and SLI, not AllMetrics: Azure
# expands AllMetrics into those two and reports them back, so AllMetrics drifts.
run "cosmos_diag_uses_concrete_metric_categories_not_allmetrics" {
  command = plan

  # Exactly two enabled_metric blocks — the concrete categories Azure returns.
  # (mutation-check: reverting to a single AllMetrics block flips length to 1.)
  assert {
    condition     = length(azurerm_monitor_diagnostic_setting.cosmos_db.enabled_metric) == 2
    error_message = "Cosmos diag must declare exactly two enabled_metric blocks (Requests + SLI)"
  }
  assert {
    condition     = toset([for m in azurerm_monitor_diagnostic_setting.cosmos_db.enabled_metric : m.category]) == toset(["Requests", "SLI"])
    error_message = "Cosmos diag enabled_metric categories must be exactly {Requests, SLI}"
  }
  # NEGATIVE — the expanded-by-Azure "AllMetrics" pseudo-category must be gone
  # (its presence is what caused the perpetual in-place update).
  assert {
    condition     = alltrue([for m in azurerm_monitor_diagnostic_setting.cosmos_db.enabled_metric : m.category != "AllMetrics"])
    error_message = "Cosmos diag must NOT use AllMetrics (Azure expands it, forcing a perpetual diff)"
  }
  # The enabled_log blocks are untouched — they do not drift.
  assert {
    condition     = toset([for l in azurerm_monitor_diagnostic_setting.cosmos_db.enabled_log : l.category]) == toset(["DataPlaneRequests", "QueryRuntimeStatistics"])
    error_message = "Cosmos diag enabled_log categories must remain DataPlaneRequests + QueryRuntimeStatistics"
  }
}

# Defect 2 — the function-failure alert targets App Insights (not the Function
# App) and uses the AI requests/failed metric (not the non-existent Flex platform
# metric FunctionExecutionCount), with no Status dimension.
run "function_failure_alert_targets_app_insights_requests_failed" {
  command = plan

  assert {
    condition     = contains(azurerm_monitor_metric_alert.function_failure_rate.scopes, var.application_insights_id)
    error_message = "function_failure_rate must scope to the Application Insights resource id"
  }
  assert {
    condition     = !contains(azurerm_monitor_metric_alert.function_failure_rate.scopes, var.function_app_id)
    error_message = "function_failure_rate must NOT scope to the Function App (Flex has no platform failure metric)"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.function_failure_rate.criteria).metric_namespace == "microsoft.insights/components"
    error_message = "function_failure_rate metric_namespace must be microsoft.insights/components"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.function_failure_rate.criteria).metric_name == "requests/failed"
    error_message = "function_failure_rate metric_name must be requests/failed"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.function_failure_rate.criteria).metric_name != "FunctionExecutionCount"
    error_message = "function_failure_rate must NOT use FunctionExecutionCount (does not exist on Flex)"
  }
  # NEGATIVE — no Status dimension (not an AI requests/failed dimension).
  assert {
    condition     = length(one(azurerm_monitor_metric_alert.function_failure_rate.criteria).dimension) == 0
    error_message = "function_failure_rate must not carry a Status dimension"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.function_failure_rate.criteria).aggregation == "Count" && one(azurerm_monitor_metric_alert.function_failure_rate.criteria).operator == "GreaterThan" && one(azurerm_monitor_metric_alert.function_failure_rate.criteria).threshold == 5
    error_message = "function_failure_rate criteria must be Count / GreaterThan / 5"
  }
  assert {
    condition     = azurerm_monitor_metric_alert.function_failure_rate.window_size == "PT5M" && azurerm_monitor_metric_alert.function_failure_rate.frequency == "PT1M"
    error_message = "function_failure_rate must keep window_size PT5M / frequency PT1M"
  }
}

# HAR-155 — the Cosmos throttling alert fires only on sustained throttling.
# A single 429 is expected on the free-tier shared offer during deploys (the SDK
# retries it); the alert needs more than 50 throttled requests in 15 minutes.
run "cosmos_429_alert_fires_only_on_sustained_throttling" {
  command = plan

  assert {
    condition     = one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).metric_namespace == "Microsoft.DocumentDB/databaseAccounts"
    error_message = "cosmos_429_rate metric_namespace must be Microsoft.DocumentDB/databaseAccounts"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).metric_name == "TotalRequests"
    error_message = "cosmos_429_rate metric_name must be TotalRequests"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).aggregation == "Count"
    error_message = "cosmos_429_rate aggregation must be Count"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).operator == "GreaterThan"
    error_message = "cosmos_429_rate operator must be GreaterThan"
  }
  assert {
    condition     = one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).threshold == 50
    error_message = "cosmos_429_rate threshold must be 50 (single 429s are expected and retried by the SDK)"
  }
  assert {
    condition     = length(one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).dimension) == 1
    error_message = "cosmos_429_rate must carry exactly one dimension"
  }
  assert {
    condition     = one(one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).dimension).name == "StatusCode" && one(one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).dimension).operator == "Include" && one(one(azurerm_monitor_metric_alert.cosmos_429_rate.criteria).dimension).values == tolist(["429"])
    error_message = "cosmos_429_rate dimension must be StatusCode Include [\"429\"]"
  }
  assert {
    condition     = azurerm_monitor_metric_alert.cosmos_429_rate.window_size == "PT15M" && azurerm_monitor_metric_alert.cosmos_429_rate.frequency == "PT5M"
    error_message = "cosmos_429_rate must use window_size PT15M / frequency PT5M"
  }
  assert {
    condition     = azurerm_monitor_metric_alert.cosmos_429_rate.severity == 2
    error_message = "cosmos_429_rate severity must stay 2"
  }
  assert {
    condition     = length(azurerm_monitor_metric_alert.cosmos_429_rate.action) == 1
    error_message = "cosmos_429_rate must have exactly one action block"
  }
  assert {
    condition     = strcontains(azurerm_monitor_metric_alert.cosmos_429_rate.description, "50") && strcontains(azurerm_monitor_metric_alert.cosmos_429_rate.description, "15 minutes")
    error_message = "cosmos_429_rate description must state the rule: more than 50 in 15 minutes"
  }
}

# The three activity-log alerts for changes the drift plan cannot see (role
# assignments, user-assigned identities, Cosmos data-plane role assignments): each
# watches the right operation, is scoped to the resource group, and reaches the
# action group.
run "out_of_band_persistence_activity_log_alerts" {
  command = plan

  # --- 1. Microsoft.Authorization/roleAssignments/write (residual F4) ---------
  assert {
    condition     = one(azurerm_monitor_activity_log_alert.role_assignment_write.criteria).operation_name == "Microsoft.Authorization/roleAssignments/write"
    error_message = "role_assignment_write must watch operation Microsoft.Authorization/roleAssignments/write"
  }
  assert {
    condition     = one(azurerm_monitor_activity_log_alert.role_assignment_write.criteria).category == "Administrative"
    error_message = "role_assignment_write criteria category must be Administrative"
  }
  assert {
    condition     = azurerm_monitor_activity_log_alert.role_assignment_write.scopes == toset([var.resource_group_id])
    error_message = "role_assignment_write must be scoped to the workload RESOURCE GROUP id, and to nothing else"
  }
  assert {
    condition     = length(azurerm_monitor_activity_log_alert.role_assignment_write.action) == 1
    error_message = "role_assignment_write must declare exactly one action block (an alert nobody receives is not a control)"
  }

  # --- 2. Microsoft.ManagedIdentity/userAssignedIdentities/write -------------
  assert {
    condition     = one(azurerm_monitor_activity_log_alert.user_assigned_identity_write.criteria).operation_name == "Microsoft.ManagedIdentity/userAssignedIdentities/write"
    error_message = "user_assigned_identity_write must watch operation Microsoft.ManagedIdentity/userAssignedIdentities/write"
  }
  assert {
    condition     = azurerm_monitor_activity_log_alert.user_assigned_identity_write.scopes == toset([var.resource_group_id])
    error_message = "user_assigned_identity_write must be scoped to the workload RESOURCE GROUP id, and to nothing else"
  }
  assert {
    condition     = length(azurerm_monitor_activity_log_alert.user_assigned_identity_write.action) == 1
    error_message = "user_assigned_identity_write must declare exactly one action block (an alert nobody receives is not a control)"
  }

  # --- 3. Microsoft.DocumentDB/.../sqlRoleAssignments/write (residual F6) -----
  # Cosmos DATA-PLANE grants: Contributor-granted, invisible to a
  # Microsoft.Authorization ABAC condition, and they accept USER principals.
  assert {
    condition     = one(azurerm_monitor_activity_log_alert.cosmos_sql_role_assignment_write.criteria).operation_name == "Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments/write"
    error_message = "cosmos_sql_role_assignment_write must watch operation Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments/write"
  }
  assert {
    condition     = azurerm_monitor_activity_log_alert.cosmos_sql_role_assignment_write.scopes == toset([var.resource_group_id])
    error_message = "cosmos_sql_role_assignment_write must be scoped to the workload RESOURCE GROUP id, and to nothing else"
  }
  assert {
    condition     = length(azurerm_monitor_activity_log_alert.cosmos_sql_role_assignment_write.action) == 1
    error_message = "cosmos_sql_role_assignment_write must declare exactly one action block (an alert nobody receives is not a control)"
  }

  # NEGATIVE — no alert is scoped to the subscription, which the CI apply identity
  # cannot write. (Swapping any scope for "/subscriptions/<id>" flips this.)
  assert {
    condition = alltrue([
      for s in setunion(
        azurerm_monitor_activity_log_alert.role_assignment_write.scopes,
        azurerm_monitor_activity_log_alert.user_assigned_identity_write.scopes,
        azurerm_monitor_activity_log_alert.cosmos_sql_role_assignment_write.scopes,
      ) : can(regex("/resourceGroups/", s))
    ])
    error_message = "no MG-23 activity log alert may be scoped above the resource group (a subscription scope is outside the CI apply identity's boundary)"
  }
}

# The subscription-scoped budget is off by default, so the whole module applies
# with an identity scoped to the resource group. CI applies the default.
run "subscription_budget_is_count_guarded_off_by_default" {
  command = plan

  assert {
    condition     = length(azurerm_consumption_budget_subscription.credit_budget) == 0
    error_message = "the subscription-scoped budget must NOT be in the default graph (MG-23: a /subscriptions/<id> resource cannot be applied by a resource-group-scoped CI identity)"
  }
  assert {
    condition     = azurerm_consumption_budget_resource_group.main.amount == var.budget_limit
    error_message = "the resource-group budget must remain in the graph as the primary spend control"
  }
}

# Mutation-check for the guard above: with the flag flipped ON the resource DOES
# come back, proving the count guard is a real switch and not an always-empty
# resource. This is the operator/bootstrap path, never the CI path.
run "subscription_budget_returns_when_operator_opts_in" {
  command = plan

  variables {
    manage_subscription_budget = true
  }

  assert {
    condition     = length(azurerm_consumption_budget_subscription.credit_budget) == 1
    error_message = "manage_subscription_budget = true must create the subscription-scoped budget (operator/bootstrap path)"
  }
  assert {
    condition     = one(azurerm_consumption_budget_subscription.credit_budget[*].subscription_id) == "/subscriptions/${var.subscription_id}"
    error_message = "the opted-in subscription budget must still target the subscription id it is given"
  }
}

# Daily-cap log search alerts. Rule 1 reads the free Operation table, so its row
# still lands after the cap, and filters on Detail only (the docs disagree on the
# Category).
run "ingestion_cap_reached_log_alert" {
  command = plan

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.name == "meatgeek-v2-dev-ingestion-cap-reached"
    error_message = "ingestion_cap_reached name must be <prefix>-ingestion-cap-reached"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.scopes == tolist([var.log_analytics_workspace_id])
    error_message = "ingestion_cap_reached must be scoped to the Log Analytics workspace id, and to nothing else"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).query, "_LogOperation") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).query, "OverQuota")
    error_message = "ingestion_cap_reached query must read _LogOperation and match OverQuota"
  }
  assert {
    condition     = !strcontains(lower(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).query), "category")
    error_message = "ingestion_cap_reached query must NOT filter on Category (the docs disagree on its value)"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).time_aggregation_method == "Count" && one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).operator == "GreaterThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.criteria).threshold == 0
    error_message = "ingestion_cap_reached criteria must be Count of rows / GreaterThan / 0"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.evaluation_frequency == "PT15M" && azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.window_duration == "PT30M"
    error_message = "ingestion_cap_reached must evaluate every PT15M over a PT30M window"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.severity == 1
    error_message = "ingestion_cap_reached severity must be 1"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.auto_mitigation_enabled == false && azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.mute_actions_after_alert_duration == "PT1H"
    error_message = "ingestion_cap_reached must be stateless with actions muted for PT1H (one email per cap event)"
  }
  assert {
    condition     = length(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.action) == 1 && length(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.action).action_groups) == 1
    error_message = "ingestion_cap_reached must notify exactly one action group (an alert nobody receives is not a control)"
  }
  assert {
    condition     = strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.description, "daily reset") && strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached.description, "45 minutes")
    error_message = "ingestion_cap_reached description must say ingestion resumes at the daily reset, or about 45 minutes after the cap is raised (HAR-180)"
  }
}

# Rule 2 warns when billable ingestion over a trailing 24 hours passes a percent
# of the cap. Usage.Quantity is MB: threshold = cap_gb * 1000 * pct / 100.
run "ingestion_near_cap_log_alert" {
  command = plan

  variables {
    ingestion_cap_gb = 2
  }

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.name == "meatgeek-v2-dev-ingestion-near-cap"
    error_message = "ingestion_near_cap name must be <prefix>-ingestion-near-cap"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.scopes == tolist([var.log_analytics_workspace_id])
    error_message = "ingestion_near_cap must be scoped to the Log Analytics workspace id, and to nothing else"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).query, "Usage") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).query, "IsBillable") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).query, "BillableMB")
    error_message = "ingestion_near_cap query must sum billable Usage into BillableMB"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).time_aggregation_method == "Total" && one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).metric_measure_column == "BillableMB" && one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).operator == "GreaterThan"
    error_message = "ingestion_near_cap criteria must be Total of BillableMB / GreaterThan"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).threshold == 1600
    error_message = "ingestion_near_cap threshold must be 1600 MB for a 2 GB cap at the default 80%"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.evaluation_frequency == "PT1H" && azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.window_duration == "P1D"
    error_message = "ingestion_near_cap must evaluate every PT1H over a trailing P1D window"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.severity == 2
    error_message = "ingestion_near_cap severity must be 2"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.auto_mitigation_enabled == true
    error_message = "ingestion_near_cap must be stateful (auto_mitigation_enabled = true): one email on crossing, one on falling back"
  }
  assert {
    condition     = length(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.action) == 1 && length(one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.action).action_groups) == 1
    error_message = "ingestion_near_cap must notify exactly one action group (an alert nobody receives is not a control)"
  }
  assert {
    condition     = strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.description, "45 minutes after the cap is raised")
    error_message = "ingestion_near_cap description must say logs return about 45 minutes after the cap is raised (HAR-180)"
  }
}

# The warning percent is a real input: 50% of a 2 GB cap = 1000 MB.
run "ingestion_near_cap_threshold_follows_warning_percent" {
  command = plan

  variables {
    ingestion_cap_gb          = 2
    ingestion_warning_percent = 50
  }

  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap.criteria).threshold == 1000
    error_message = "ingestion_near_cap threshold must be 1000 MB for a 2 GB cap at 50%"
  }
}

# The warning percent is validated to 1–99.
run "ingestion_warning_percent_rejects_100" {
  command = plan

  variables {
    ingestion_warning_percent = 100
  }

  expect_failures = [var.ingestion_warning_percent]
}

# No metric alert on the heartbeat signal nothing sends (it could never fire).
# Tests cannot enumerate resources by type, so the module's .tf sources are
# scanned as text for any metric alert; the three known ones are checked by value.
run "no_heartbeat_metric_alert" {
  command = plan

  assert {
    condition = alltrue([
      for f in fileset(path.module, "*.tf") :
      length(regexall("(?i)metric_name\\s*=\\s*\"heartbeat\"", file("${path.module}/${f}"))) == 0
    ])
    error_message = "No azurerm_monitor_metric_alert in the monitoring module may use a heartbeat metric: nothing sends one, so the alert can never fire (HAR-175)"
  }
  assert {
    condition = alltrue([
      for c in concat(
        azurerm_monitor_metric_alert.function_failure_rate.criteria,
        azurerm_monitor_metric_alert.cosmos_429_rate.criteria,
        azurerm_monitor_metric_alert.signalr_connection_failure_rate.criteria,
      ) : lower(c.metric_name) != "heartbeat"
    ])
    error_message = "No metric alert may use a heartbeat metric (HAR-175)"
  }
  assert {
    condition     = !contains(keys(output.alert_ids), "ingestion_cap_reached")
    error_message = "alert_ids must not have an ingestion_cap_reached key: the metric alert was removed; the cap alert is in log_alert_ids (HAR-175)"
  }
  assert {
    condition     = toset(keys(output.alert_ids)) == toset(["function_failure_rate", "cosmos_429_rate", "signalr_connection_failure_rate"])
    error_message = "alert_ids must list exactly the three platform metric alerts"
  }
}

# Device quiet during a Cook (GLOSSARY.md's Device Quiet, #958; not the Device
# Silent Alarm). The marker and field names are a contract with
# apps/api/src/functions/devices/device-quiet.ts, whose spec pins the line.
run "device_silent_during_cook_log_alert" {
  command = plan

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.name == "meatgeek-v2-dev-device-silent-during-cook"
    error_message = "device_silent_during_cook name must stay <prefix>-device-silent-during-cook: name forces a replace of the alert (#958 renames only its display name)"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.display_name == "Device quiet during a Cook"
    error_message = "device_silent_during_cook display_name must be \"Device quiet during a Cook\" (#958)"
  }
  assert {
    condition     = startswith(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.description, "Device quiet during a Cook: ") && strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.description, "not the Owner's Device Silent Alarm")
    error_message = "device_silent_during_cook description must open with its name, Device quiet during a Cook, and say it is not the Device Silent Alarm (#958)"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.scopes == tolist([var.log_analytics_workspace_id])
    error_message = "device_silent_during_cook must be scoped to the Log Analytics workspace id, and to nothing else"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).query, "FunctionAppLogs") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).query, "deviceQuiet ") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).query, "silent=")
    error_message = "device_silent_during_cook query must read the deviceQuiet line's silent= count from FunctionAppLogs"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).metric_measure_column == "SilentDevices" && one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).time_aggregation_method == "Maximum" && one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).operator == "GreaterThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.criteria).threshold == 0
    error_message = "device_silent_during_cook criteria must be Maximum of SilentDevices / GreaterThan / 0"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.evaluation_frequency == "PT5M" && azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.window_duration == "PT10M"
    error_message = "device_silent_during_cook must evaluate every PT5M over a PT10M window (two timer lines)"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.severity == 2 && azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.auto_mitigation_enabled == true
    error_message = "device_silent_during_cook must be severity 2 and stateful (one email when it fires, one when it resolves)"
  }
  assert {
    condition     = length(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.action) == 1 && length(one(azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook.action).action_groups) == 1
    error_message = "device_silent_during_cook must notify exactly one action group"
  }
  assert {
    condition     = contains(keys(output.log_alert_ids), "device_silent_during_cook")
    error_message = "log_alert_ids must include device_silent_during_cook"
  }
}

# User-journey objectives from server-side sources (#433 decision 10, #598).
# Severity 2, to the Owner through the one action group, stateful. The metric
# names and attributes are a contract with apps/api/src/shared/telemetry/metrics.ts
# (API_METRICS) and broadcast-temperature.ts (late: true over READING_TO_SCREEN_MS);
# the recordTargetsReached line with record-targets-reached.spec.ts.
run "api_success_objective_alert" {
  command = plan

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.api_success.name == "meatgeek-v2-dev-api-success"
    error_message = "api_success name must be <prefix>-api-success"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.api_success.scopes == tolist([var.application_insights_id])
    error_message = "api_success must be scoped to Application Insights, where the requests table is"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).query, "requests") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).query, "isnotempty(url)")
    error_message = "api_success must read HTTP requests only (rows with a url)"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).query, "Code !between (400 .. 499)") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).query, "isnull(Code)")
    error_message = "api_success must leave out the User's 4xx and still count a request with no numeric result code"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).metric_measure_column == "SuccessPercent" && one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).operator == "LessThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).threshold == 99
    error_message = "api_success must fire when SuccessPercent is under 99"
  }
  assert {
    condition     = one(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).dimension).name == "Route" && one(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).dimension).values == tolist(["*"]) && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.criteria).query, "by Route = operation_Name")
    error_message = "api_success must judge every route on its own (split by Route)"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.api_success.window_duration == "PT30M" && azurerm_monitor_scheduled_query_rules_alert_v2.api_success.evaluation_frequency == "PT5M"
    error_message = "api_success must cover 30 minutes, evaluated every 5"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.api_success.severity == 2 && azurerm_monitor_scheduled_query_rules_alert_v2.api_success.auto_mitigation_enabled == true
    error_message = "api_success must be severity 2 and stateful"
  }
  assert {
    condition     = length(one(azurerm_monitor_scheduled_query_rules_alert_v2.api_success.action).action_groups) == 1
    error_message = "api_success must notify exactly one action group"
  }
  assert {
    condition     = contains(keys(output.log_alert_ids), "api_success")
    error_message = "log_alert_ids must include api_success"
  }
}

run "lock_screen_activity_updates_objective_alert" {
  command = plan

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.name == "meatgeek-v2-dev-lock-screen-activity-updates"
    error_message = "lock_screen_activity_updates name must be <prefix>-lock-screen-activity-updates"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.scopes == tolist([var.application_insights_id])
    error_message = "lock_screen_activity_updates must be scoped to Application Insights"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "message startswith \"recordTargetsReached \"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "cooks=")
    error_message = "lock_screen_activity_updates must find Readings during an Active Cook from the recordTargetsReached line's cooks="
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "name == \"meatgeek.apns.pushes\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "== \"broadcast\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "== \"liveactivity\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "== \"accepted\"")
    error_message = "lock_screen_activity_updates must count Live Activity broadcasts APNs accepted (meatgeek.apns.pushes)"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "(Minute + 3m)") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).query, "ago(5m)")
    error_message = "lock_screen_activity_updates must allow 2 minutes plus the exporter's minute, and judge only minutes whose count has arrived"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).metric_measure_column == "MissedMinutes" && one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).operator == "GreaterThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.criteria).threshold == 0
    error_message = "lock_screen_activity_updates must fire on any missed minute"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.window_duration == "PT30M" && azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.evaluation_frequency == "PT5M"
    error_message = "lock_screen_activity_updates must read 30 minutes, every 5"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.severity == 2 && azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.auto_mitigation_enabled == true
    error_message = "lock_screen_activity_updates must be severity 2 and stateful"
  }
  assert {
    condition     = length(one(azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates.action).action_groups) == 1
    error_message = "lock_screen_activity_updates must notify exactly one action group"
  }
  assert {
    condition     = contains(keys(output.log_alert_ids), "lock_screen_activity_updates")
    error_message = "log_alert_ids must include lock_screen_activity_updates"
  }
}

# Without browser RUM (prod, or dev before the web-rum resource), Reading to
# screen falls back to the API's push lag: Reading timestamp to SignalR push.
run "reading_to_screen_objective_alert_from_push_lag" {
  command = plan

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.name == "meatgeek-v2-dev-reading-to-screen"
    error_message = "reading_to_screen name must be <prefix>-reading-to-screen"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.scopes == tolist([var.application_insights_id])
    error_message = "without browser RUM, reading_to_screen must be scoped to the API's Application Insights"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "name == \"meatgeek.reading.push_lag_ms\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "customDimensions[\"late\"]) == \"true\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "sum(valueCount)")
    error_message = "without browser RUM, reading_to_screen must count the push lags marked late: true against all push lags"
  }
  assert {
    condition     = strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.description, "push")
    error_message = "without browser RUM, reading_to_screen's description must say it measures the API's push"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).metric_measure_column == "OnTimePercent" && one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).operator == "LessThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).threshold == 95
    error_message = "reading_to_screen must fire when under 95% are on time"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.window_duration == "PT30M" && azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.evaluation_frequency == "PT5M"
    error_message = "reading_to_screen must cover 30 minutes, evaluated every 5"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.severity == 2 && azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.auto_mitigation_enabled == true
    error_message = "reading_to_screen must be severity 2 and stateful"
  }
  assert {
    condition     = length(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.action).action_groups) == 1
    error_message = "reading_to_screen must notify exactly one action group"
  }
  assert {
    condition     = contains(keys(output.log_alert_ids), "reading_to_screen")
    error_message = "log_alert_ids must include reading_to_screen"
  }
  assert {
    condition     = length(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success) == 0 && !contains(keys(output.log_alert_ids), "sign_in_success")
    error_message = "without browser RUM there is no client measurement, so no sign_in_success alert"
  }
}

# With browser RUM (#433 decision 10, #599), Reading to screen is what the web
# app measured: reading_to_screen_ms, Device timestamp to shown on screen.
run "reading_to_screen_objective_alert_from_web_rum" {
  command = plan

  variables {
    browser_rum_enabled                 = true
    browser_rum_application_insights_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/mgv2dev-web-rum"
  }

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.name == "meatgeek-v2-dev-reading-to-screen"
    error_message = "reading_to_screen keeps its name, so switching source updates the rule in place"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.scopes == tolist([var.browser_rum_application_insights_id])
    error_message = "with browser RUM, reading_to_screen must be scoped to the browser RUM resource"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "name == \"reading_to_screen_ms\"") && !strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "push_lag_ms")
    error_message = "with browser RUM, reading_to_screen must read the web app's reading_to_screen_ms, not the push lag"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "Shown = sum(valueCount)") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).query, "Late = sumif(valueCount, value > 10000)")
    error_message = "with browser RUM, reading_to_screen must count the Readings shown over 10 s against all Readings shown"
  }
  assert {
    condition     = !strcontains(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.description, "API's push")
    error_message = "with browser RUM, reading_to_screen's description must not say it measures the API's push"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).metric_measure_column == "OnTimePercent" && one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).operator == "LessThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.criteria).threshold == 95
    error_message = "reading_to_screen must fire when under 95% are on time"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.window_duration == "PT30M" && azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen.evaluation_frequency == "PT5M"
    error_message = "reading_to_screen must cover 30 minutes, evaluated every 5"
  }
}

run "sign_in_success_objective_alert" {
  command = plan

  variables {
    browser_rum_enabled                 = true
    browser_rum_application_insights_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Insights/components/mgv2dev-web-rum"
  }

  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].name == "meatgeek-v2-dev-sign-in-success"
    error_message = "sign_in_success name must be <prefix>-sign-in-success"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].scopes == tolist([var.browser_rum_application_insights_id])
    error_message = "sign_in_success must be scoped to the browser RUM resource"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).query, "name == \"sign_in_success\"") && strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).query, "Attempts = sum(valueCount), Succeeded = sum(valueSum)")
    error_message = "sign_in_success must divide the successes (the sum of the 1s) by the attempts"
  }
  assert {
    condition     = strcontains(one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).query, "tostring(customDimensions[\"errorCode\"]) != \"user_cancelled\"")
    error_message = "sign_in_success must leave out a User's own cancel (user_cancelled), as api_success leaves out the 4xx a User caused"
  }
  assert {
    condition     = one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).metric_measure_column == "SuccessPercent" && one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).operator == "LessThan" && one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].criteria).threshold == 95
    error_message = "sign_in_success must fire when under 95% of sign-ins succeed"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].window_duration == "PT1H" && azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].evaluation_frequency == "PT5M"
    error_message = "sign_in_success must cover 1 hour, evaluated every 5 minutes"
  }
  assert {
    condition     = azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].severity == 2 && azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].auto_mitigation_enabled == true
    error_message = "sign_in_success must be severity 2 and stateful"
  }
  assert {
    condition     = length(one(azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success[0].action).action_groups) == 1
    error_message = "sign_in_success must notify exactly one action group"
  }
  assert {
    condition     = contains(keys(output.log_alert_ids), "sign_in_success")
    error_message = "log_alert_ids must include sign_in_success when browser RUM is on"
  }
}

# The id alone does not turn the client alerts on: count must be known at plan,
# and a web-rum resource created in the same apply has no id until then.
run "browser_rum_needs_its_id" {
  command = plan

  variables {
    browser_rum_enabled = true
  }

  expect_failures = [var.browser_rum_application_insights_id]
}

# The iOS app's sign_in_success and reading_to_screen_ms (#599) go through the
# API's /otlp/v1/metrics to the Azure Monitor workspace, which only PromQL
# reads: a Prometheus rule group there, beside the web app's log search rules.
run "ios_rum_alerts_from_the_workspace" {
  command = plan

  variables {
    client_metrics_enabled      = true
    client_metrics_workspace_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.Monitor/accounts/meatgeek-v2-dev-amw"
  }

  assert {
    condition     = azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].name == "meatgeek-v2-dev-ios-rum" && azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].scopes == tolist([var.client_metrics_workspace_id])
    error_message = "ios_rum must be <prefix>-ios-rum, scoped to the Azure Monitor workspace"
  }
  assert {
    condition     = azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule_group_enabled == true && azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].interval == "PT5M"
    error_message = "ios_rum must be on and evaluated every 5 minutes, as the log search rules are"
  }
  assert {
    condition     = length([for r in azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule : r if r.alert == "ios-sign-in-success" && r.expression == "100 * sum(histogram_sum(sum_over_time({\"sign_in_success\"}[1h]))) / sum(histogram_count(sum_over_time({\"sign_in_success\"}[1h]))) < 95"]) == 1
    error_message = "ios-sign-in-success must divide the successes (the sum of the 1s) by the sign-ins over 1 hour of delta exports, and fire under 95%"
  }
  assert {
    condition     = length([for r in azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule : r if r.alert == "ios-reading-to-screen" && r.expression == "histogram_quantile(0.95, sum by (le) (sum_over_time({\"reading_to_screen_ms\"}[30m]))) > 10000"]) == 1
    error_message = "ios-reading-to-screen must fire when the 95th percentile over 30 minutes is over 10 000 ms (a bucket boundary, so that is under 95% on time)"
  }
  assert {
    condition     = alltrue([for r in azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule : r.severity == 2 && r.enabled == true && one(r.alert_resolution).auto_resolved == true && length(r.action) == 1])
    error_message = "each iOS rule must be severity 2, on, resolve itself, and notify the one action group"
  }
  assert {
    # Azure refuses a rule whose for is under 1 minute (400 "Rules[0].For ...
    # must be greater than or equal to '1'"; the dev apply of #742 failed so).
    condition     = alltrue([for r in azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule : r.for == "PT5M"])
    error_message = "each iOS rule's for must be PT5M: Azure requires at least 1 minute, and 5 is one evaluation interval, so the condition holds on two evaluations in a row"
  }
  assert {
    condition     = alltrue([for r in azurerm_monitor_alert_prometheus_rule_group.ios_rum[0].rule : strcontains(r.annotations["description"], "iOS")])
    error_message = "each iOS rule must say what it means in its description annotation"
  }
  assert {
    condition     = contains(keys(output.prometheus_rule_group_ids), "ios_rum")
    error_message = "prometheus_rule_group_ids must include ios_rum"
  }
}

run "no_ios_rum_alerts_without_the_workspace" {
  command = plan

  assert {
    condition     = length(azurerm_monitor_alert_prometheus_rule_group.ios_rum) == 0 && length(output.prometheus_rule_group_ids) == 0
    error_message = "without client metrics (prod) there is nothing to read, so no ios_rum rule group"
  }
}

run "client_metrics_needs_its_workspace_id" {
  command = plan

  variables {
    client_metrics_enabled = true
  }

  expect_failures = [var.client_metrics_workspace_id]
}
