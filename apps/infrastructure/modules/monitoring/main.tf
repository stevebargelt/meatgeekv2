# Monitoring module: action group, budgets, diagnostic settings, platform-metric
# alerts, daily-cap and Device Silent log search alerts, activity-log alerts, and
# the workbook. No alert on a metric nothing emits: an alert that cannot fire is
# worse than none.

# Captured once at apply and kept in state, so the budget start date never moves
# (wall-clock time would change on every plan).
resource "time_static" "budget_anchor" {}

locals {
  # First-of-month budget start, derived from the persisted anchor (stable across
  # plans — see the time_static note above).
  budget_start_date = formatdate("YYYY-MM-01'T'00:00:00'Z'", time_static.budget_anchor.rfc3339)

  # Azure fills an omitted end_date with start + 10 years and reports it back, so
  # an omitted one replaces the budget on every plan. Declared at the same horizon,
  # from the persisted anchor.
  budget_end_date = format(
    "%04d-%s-01T00:00:00Z",
    tonumber(formatdate("YYYY", time_static.budget_anchor.rfc3339)) + 10,
    formatdate("MM", time_static.budget_anchor.rfc3339),
  )
}

resource "azurerm_monitor_action_group" "main" {
  name                = "${var.resource_prefix}-alerts"
  resource_group_name = var.resource_group_name
  short_name          = "meatgeek"

  email_receiver {
    name          = "admin"
    email_address = var.admin_email
  }

  tags = var.tags
}

resource "azurerm_consumption_budget_resource_group" "main" {
  name = "${var.resource_prefix}-budget"
  # The id the module receives, not one rebuilt from azurerm_client_config: that
  # data source is unknown at plan time under OIDC, and this argument is ForceNew.
  resource_group_id = var.resource_group_id

  amount     = var.budget_limit
  time_grain = "Monthly"

  time_period {
    start_date = local.budget_start_date
    end_date   = local.budget_end_date
  }

  notification {
    enabled   = true
    threshold = 80
    operator  = "GreaterThan"

    contact_emails = [
      var.admin_email
    ]
  }

  notification {
    enabled   = true
    threshold = 100
    operator  = "GreaterThan"

    contact_emails = [
      var.admin_email
    ]
  }
}

data "azurerm_client_config" "current" {}

# -----------------------------------------------------------------------------
# Diagnostic settings to the workspace. Only the categories the alerts and
# troubleshooting use: verbose ones would eat the daily cap.
# -----------------------------------------------------------------------------

resource "azurerm_monitor_diagnostic_setting" "iot_hub" {
  name                       = "${var.resource_prefix}-iothub-diag"
  target_resource_id         = var.iot_hub_id
  log_analytics_workspace_id = var.log_analytics_workspace_id

  enabled_log {
    category = "Connections"
  }
  enabled_log {
    category = "DeviceTelemetry"
  }
  enabled_log {
    category = "Routes"
  }
  enabled_log {
    category = "C2DCommands"
  }

  enabled_metric {
    category = "AllMetrics"
  }
}

resource "azurerm_monitor_diagnostic_setting" "cosmos_db" {
  name                       = "${var.resource_prefix}-cosmos-diag"
  target_resource_id         = var.cosmos_db_id
  log_analytics_workspace_id = var.log_analytics_workspace_id

  enabled_log {
    category = "DataPlaneRequests"
  }
  enabled_log {
    category = "QueryRuntimeStatistics"
  }

  # Azure expands AllMetrics on a Cosmos account into Requests and SLI and reports
  # those, so declare them to avoid drift. The other settings keep AllMetrics.
  enabled_metric {
    category = "Requests"
  }
  enabled_metric {
    category = "SLI"
  }
}

resource "azurerm_monitor_diagnostic_setting" "function_app" {
  name                       = "${var.resource_prefix}-functions-diag"
  target_resource_id         = var.function_app_id
  log_analytics_workspace_id = var.log_analytics_workspace_id

  enabled_log {
    category = "FunctionAppLogs"
  }

  enabled_metric {
    category = "AllMetrics"
  }
}

resource "azurerm_monitor_diagnostic_setting" "signalr" {
  name                       = "${var.resource_prefix}-signalr-diag"
  target_resource_id         = var.signalr_id
  log_analytics_workspace_id = var.log_analytics_workspace_id

  # Free_F1 SignalR exposes only the `allLogs` category GROUP — no individual
  # ConnectivityLogs/MessagingLogs/HttpRequestLogs categories on this tier.
  enabled_log {
    category_group = "allLogs"
  }

  enabled_metric {
    category = "AllMetrics"
  }
}

# -----------------------------------------------------------------------------
# Platform-metric alerts, to the action group. The daily cap is watched by the
# two log search rules further down.
# -----------------------------------------------------------------------------

resource "azurerm_monitor_metric_alert" "function_failure_rate" {
  name                = "${var.resource_prefix}-function-failure-rate"
  resource_group_name = var.resource_group_name
  scopes              = [var.application_insights_id]
  description         = "App Insights failed requests > 5 over a 5m window (Flex Function App has no platform failure metric; failures are detected via telemetry)"
  severity            = 2
  frequency           = "PT1M"
  window_size         = "PT5M"

  criteria {
    metric_namespace = "microsoft.insights/components"
    metric_name      = "requests/failed"
    aggregation      = "Count"
    operator         = "GreaterThan"
    threshold        = 5
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

# Cosmos throttling fires only when sustained: more than 50 429s in 15 minutes.
# Single 429s are expected on the 400 RU/s free tier (the SDK retries them), and
# 50 in 15 minutes is 8x the worst 15-minute window seen across a week of deploys.
resource "azurerm_monitor_metric_alert" "cosmos_429_rate" {
  name                = "${var.resource_prefix}-cosmos-429-rate"
  resource_group_name = var.resource_group_name
  scopes              = [var.cosmos_db_id]
  description         = "Cosmos DB refused more than 50 requests with 429 (throttled: over the provisioned RU/s) in 15 minutes. Brief throttling during deploys is normal and the SDK retries it. This much, sustained, means users see slow or failed reads and writes. Check NormalizedRUConsumption and which collection and operation are throttled; also check function-failure-rate for requests that failed after retries."
  severity            = 2
  frequency           = "PT5M"
  window_size         = "PT15M"

  criteria {
    metric_namespace = "Microsoft.DocumentDB/databaseAccounts"
    metric_name      = "TotalRequests"
    aggregation      = "Count"
    operator         = "GreaterThan"
    threshold        = 50

    dimension {
      name     = "StatusCode"
      operator = "Include"
      values   = ["429"]
    }
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

resource "azurerm_monitor_metric_alert" "signalr_connection_failure_rate" {
  name                = "${var.resource_prefix}-signalr-connection-failure-rate"
  resource_group_name = var.resource_group_name
  scopes              = [var.signalr_id]
  description         = "SignalR system errors > 5 over a 5m window"
  severity            = 2
  frequency           = "PT1M"
  window_size         = "PT5M"

  criteria {
    metric_namespace = "Microsoft.SignalRService/SignalR"
    metric_name      = "SystemErrors"
    aggregation      = "Maximum"
    operator         = "GreaterThan"
    threshold        = 5
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Daily-cap alerts as log search rules on the workspace. A rule reading the
# workspace it watches still works at the cap, because the cap stops billable
# data only and both tables these rules read (Operation, Usage) are free
# (https://learn.microsoft.com/en-us/azure/azure-monitor/logs/daily-cap,
# https://learn.microsoft.com/en-us/azure/azure-monitor/logs/cost-logs). Proven
# live: with a 0.1 GB cap, the cap row was ingested after ingestion stopped and
# this alert fired.
# -----------------------------------------------------------------------------

# Rule 1 — the cap was reached and ingestion has stopped. Filters on Detail only:
# Microsoft's docs disagree on the Category (LogManagement vs Ingestion).
# Every 15 minutes over a 30-minute window, so the window covers the event row's
# ingestion latency. Stateless, muted for an hour: one email per cap event.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "ingestion_cap_reached" {
  name                = "${var.resource_prefix}-ingestion-cap-reached"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.log_analytics_workspace_id]
  description         = "Workspace ${var.log_analytics_workspace_name} reached its daily ingestion cap of ${var.ingestion_cap_gb} GB. Azure has stopped storing billable logs and telemetry (App Insights, Function App logs, diagnostic logs), and everything sent while capped is lost, not delayed. Ingestion resumes by itself at the workspace's daily reset hour. Raising the cap brings it back sooner, but not at once: in the 2026-11-25 test, data returned about 45 minutes after the cap was raised. Raising the cap costs money and is the owner's decision. Find which tables grew with: Usage | where IsBillable | summarize sum(Quantity) by DataType. Then fix the source."
  severity            = 1

  evaluation_frequency              = "PT15M"
  window_duration                   = "PT30M"
  auto_mitigation_enabled           = false
  mute_actions_after_alert_duration = "PT1H"

  criteria {
    query                   = "_LogOperation | where Detail contains \"OverQuota\""
    time_aggregation_method = "Count"
    operator                = "GreaterThan"
    threshold               = 0
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# Rule 2 — billable ingestion is near the cap: billable MB over a trailing 24 hours
# (Usage.Quantity is MB), hourly, against cap_gb * 1000 * pct / 100 (1600 MB for
# dev's 2 GB at 80%). Trailing 24 hours because the cap's reset hour is not
# exposed. Stateful: one email when it crosses, one when it falls back.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "ingestion_near_cap" {
  name                = "${var.resource_prefix}-ingestion-near-cap"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.log_analytics_workspace_id]
  description         = "Billable ingestion into workspace ${var.log_analytics_workspace_name} over the last 24 hours passed ${var.ingestion_warning_percent}% of the ${var.ingestion_cap_gb} GB daily cap. If it keeps growing, the cap will stop ingestion, and logs sent while capped are lost until the daily reset, or until about 45 minutes after the cap is raised. The cap's day starts at a reset hour Azure picks per workspace, so this rule measures a trailing 24 hours instead. Find which tables grew with: Usage | where IsBillable | summarize sum(Quantity) by DataType."
  severity            = 2

  evaluation_frequency    = "PT1H"
  window_duration         = "P1D"
  auto_mitigation_enabled = true

  criteria {
    query                   = "Usage | where IsBillable == true | summarize BillableMB = sum(Quantity)"
    time_aggregation_method = "Total"
    metric_measure_column   = "BillableMB"
    operator                = "GreaterThan"
    threshold               = var.ingestion_cap_gb * 1000 * var.ingestion_warning_percent / 100
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Device Silent during an Active Cook. The API's deviceSilence timer
# (apps/api/src/functions/devices/device-silence.ts) joins active Cooks (Cosmos)
# with each Device's newest Reading (#427) every 5 minutes and logs one line of
# counts, e.g.
#   deviceSilence activeCooks=1 silent=1 reporting=0 unknown=0 silentDevices=<id>
# This fires when the largest silent= in the last 10 minutes is above 0.
# Stateful. The IoT Hub Connections log cannot tell which Devices have a Cook.
# -----------------------------------------------------------------------------
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "device_silent_during_cook" {
  name                = "${var.resource_prefix}-device-silent-during-cook"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.log_analytics_workspace_id]
  description         = "A device with an active cook has sent no reading for 10 minutes or more, connected to IoT Hub or not. Check the device: power, network, the probe board, and the meatgeek-pusher service (systemctl status meatgeek-pusher). If the cook is over, stop it in the app; the alert resolves after the next evaluations see silent=0 (up to about 30 minutes). The deviceSilence line in FunctionAppLogs has the counts and, in silentDevices=, the ids of the silent devices."
  severity            = 2

  evaluation_frequency    = "PT5M"
  window_duration         = "PT10M"
  auto_mitigation_enabled = true

  criteria {
    query                   = "FunctionAppLogs | where Message startswith \"deviceSilence \" | extend SilentDevices = toint(extract(@\"silent=(\\d+)\", 1, Message)) | summarize SilentDevices = max(SilentDevices)"
    time_aggregation_method = "Maximum"
    metric_measure_column   = "SilentDevices"
    operator                = "GreaterThan"
    threshold               = 0
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# -----------------------------------------------------------------------------
# User-journey objectives, measured server-side (#433 decision 10, #598). Log
# search rules on Application Insights, in its classic tables (requests,
# customMetrics, traces), every 5 minutes, severity 2, stateful: one email when
# an objective breaks, one when it holds again. customMetrics is never sampled;
# requests and traces are, like the rest of App Insights.
# -----------------------------------------------------------------------------

# API success >= 99% over 30 minutes, for every route. A 4xx is the User's (bad
# input, not signed in, not theirs, not found, conflict: 400, 401, 403, 404, 409
# and 422, every 4xx the contract declares), so it counts neither way. So a
# misconfiguration that answers 401 to everyone is not seen here. Any other result is a failure: a 5xx, or
# a request with no numeric result code. Only HTTP rows have a url, so trigger
# invocations and the per-Reading span rows are left out. Split by route
# (operation_Name), so a quiet route that fails cannot hide behind a busy one.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "api_success" {
  name                = "${var.resource_prefix}-api-success"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.application_insights_id]
  description         = "A route of the API answered under 99% of its requests successfully over the last 30 minutes (4xx the User caused not counted). Users see errors there. The alert names the route (Route). In App Insights, Failures, filter to that operation and group by result code; check whether a deploy was running: gh run list --workflow \"Deploy Dev App\"."
  severity            = 2

  evaluation_frequency    = "PT5M"
  window_duration         = "PT30M"
  auto_mitigation_enabled = true

  criteria {
    query                   = "requests | where isnotempty(url) | extend Code = toint(resultCode) | where isnull(Code) or Code !between (400 .. 499) | summarize Total = count(), Succeeded = countif(Code between (200 .. 399)) by Route = operation_Name | where Total > 0 | extend SuccessPercent = 100.0 * Succeeded / Total"
    time_aggregation_method = "Minimum"
    metric_measure_column   = "SuccessPercent"
    operator                = "LessThan"
    threshold               = 99

    dimension {
      name     = "Route"
      operator = "Include"
      values   = ["*"]
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# Lock-screen Activity updates: during an Active Cook, an update APNs accepted
# within 2 minutes of each Reading. The Readings: recordTargetsReached's line
# (apps/api/src/functions/cooks/record-targets-reached.ts) with cooks= above 0,
# one per batch that counted Readings for a running Cook. The updates:
# meatgeek.apns.pushes with delivery=broadcast, push_type=liveactivity,
# outcome=accepted (#578). Per minute: a minute with such a Reading misses when
# no accepted update is counted from the minute before to 3 minutes after (the
# exporter sends a count up to a minute after the push). Only minutes 5 to 20
# minutes old are judged, so a count still in flight is not taken for a miss.
# Fleet-wide: neither the line nor the counter names a Cook, so with two Cooks
# running, an accepted update for one covers a miss on the other.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "lock_screen_activity_updates" {
  name                = "${var.resource_prefix}-lock-screen-activity-updates"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.application_insights_id]
  description         = "A Cook is running and its Readings arrive, but APNs accepted no Live Activity update within 2 minutes of them: the lock screen stops moving. Query the activity channel lines for the cook (docs/monitoring/observability.md, Lock-screen activity): an 'activity channel call failed' warning names Apple's reason; 'activity update failed' means the update failed before reaching Apple. Check GET /api/health/apns."
  severity            = 2

  evaluation_frequency    = "PT5M"
  window_duration         = "PT30M"
  auto_mitigation_enabled = true

  criteria {
    query                   = "let CookReadings = traces | where message startswith \"recordTargetsReached \" | where toint(extract(@\"\\bcooks=(\\d+)\", 1, message)) > 0 | summarize by Minute = bin(timestamp, 1m) | where Minute between (ago(20m) .. ago(5m)); let Accepted = customMetrics | where name == \"meatgeek.apns.pushes\" | where tostring(customDimensions[\"delivery\"]) == \"broadcast\" and tostring(customDimensions[\"push_type\"]) == \"liveactivity\" and tostring(customDimensions[\"outcome\"]) == \"accepted\" and valueSum > 0 | summarize by AcceptedMinute = bin(timestamp, 1m); CookReadings | extend Key = 1 | join kind=leftouter (Accepted | extend Key = 1) on Key | summarize Updates = countif(AcceptedMinute between ((Minute - 1m) .. (Minute + 3m))) by Minute | summarize MissedMinutes = countif(Updates == 0)"
    time_aggregation_method = "Maximum"
    metric_measure_column   = "MissedMinutes"
    operator                = "GreaterThan"
    threshold               = 0
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# Reading to screen: 95% of Readings within 10 s over 30 minutes. Two sources,
# one rule (same name, so switching source updates it in place):
#
# - With browser RUM (#599): the web app's reading_to_screen_ms, from the
#   Reading's Device timestamp to the live panel showing it
#   (apps/web/src/live/live-panel.tsx). The SDK sends one row per Reading
#   shown (valueCount 1, value the latency), so a row over 10 000 ms is late.
#   A negative value (Device clock ahead of the browser's) counts as on time.
# - Without it (prod today): the API's push lag, Reading timestamp to the
#   SignalR push. The exporter sends a histogram as count, sum, min and max per
#   minute, so a percentile cannot be read back; broadcastTemperature marks
#   each push lag over 10 s (READING_TO_SCREEN_MS) late: true, and this counts
#   them.
#
# The iOS app's reading_to_screen_ms goes to the Azure Monitor workspace
# (PromQL), which a log search rule cannot read; it is not counted here.
locals {
  reading_to_screen = var.browser_rum_enabled ? {
    scope       = var.browser_rum_application_insights_id
    description = "Under 95% of Readings were shown in the web app within 10 seconds of the Device's timestamp over the last 30 minutes (reading_to_screen_ms, browser RUM): the screen lags the smoker. In the web-rum resource, customMetrics | where name == \"reading_to_screen_ms\" shows each Reading's latency. If the API's meatgeek.reading.push_lag_ms is also high, split it with meatgeek.reading.hub_lag_ms (docs/devices/runbook.md, Measuring latency); if the push lag is low, the delay is SignalR or the browser. A Device that was offline and sends its buffered Readings, or a Device clock that is wrong, also shows here."
    query       = "customMetrics | where name == \"reading_to_screen_ms\" | summarize Shown = sum(valueCount), Late = sumif(valueCount, value > 10000) | where Shown > 0 | extend OnTimePercent = 100.0 * (Shown - Late) / Shown"
    } : {
    scope       = var.application_insights_id
    description = "Under 95% of Readings reached the API's push to the Owner within 10 seconds of the Device's timestamp over the last 30 minutes: the screen lags the smoker. Split the lag with meatgeek.reading.hub_lag_ms (Device to IoT Hub) against meatgeek.reading.push_lag_ms (the queries are in docs/devices/runbook.md, Measuring latency). A Device that was offline and sends its buffered Readings, or a Device clock that is wrong, also shows here."
    query       = "customMetrics | where name == \"meatgeek.reading.push_lag_ms\" | summarize Pushed = sum(valueCount), Late = sumif(valueCount, tostring(customDimensions[\"late\"]) == \"true\") | where Pushed > 0 | extend OnTimePercent = 100.0 * (Pushed - Late) / Pushed"
  }
}

resource "azurerm_monitor_scheduled_query_rules_alert_v2" "reading_to_screen" {
  name                = "${var.resource_prefix}-reading-to-screen"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [local.reading_to_screen.scope]
  description         = local.reading_to_screen.description
  severity            = 2

  evaluation_frequency    = "PT5M"
  window_duration         = "PT30M"
  auto_mitigation_enabled = true

  criteria {
    query                   = local.reading_to_screen.query
    time_aggregation_method = "Minimum"
    metric_measure_column   = "OnTimePercent"
    operator                = "LessThan"
    threshold               = 95
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# Sign-in success >= 95% over 1 hour, from browser RUM (#433 decision 10,
# #599). The web app records sign_in_success, 1 or 0, for each interactive
# sign-in (apps/web/src/auth/msal.ts: success, or failure with MSAL's
# errorCode; silent renewals and a second redirect while one is under way are
# not counted), one row each. The sum of the values is the successes, the
# count the attempts. A User's own cancel (errorCode user_cancelled: the
# popup closed, the flow backed out of) is left out, as API success leaves
# out the 4xx a User caused. Only with browser RUM: without it nothing measures
# sign-in. The iOS app's sign_in_success goes to the Azure Monitor workspace
# (PromQL), which a log search rule cannot read; it is not counted here.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "sign_in_success" {
  count = var.browser_rum_enabled ? 1 : 0

  name                = "${var.resource_prefix}-sign-in-success"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.browser_rum_application_insights_id]
  description         = "Under 95% of the web app's sign-ins succeeded over the last hour (sign_in_success, browser RUM; a User's own cancel is not counted): Users cannot get in. In the web-rum resource, customEvents | where name == \"sign_in\" and customDimensions.outcome == \"failure\" | summarize count() by tostring(customDimensions.errorCode) names MSAL's error. Then check Entra's sign-in logs for the web app's registration and the web build's config.json (clientId, authority, redirect URI)."
  severity            = 2

  evaluation_frequency    = "PT5M"
  window_duration         = "PT1H"
  auto_mitigation_enabled = true

  criteria {
    query                   = "customMetrics | where name == \"sign_in_success\" and tostring(customDimensions[\"errorCode\"]) != \"user_cancelled\" | summarize Attempts = sum(valueCount), Succeeded = sum(valueSum) | where Attempts > 0 | extend SuccessPercent = 100.0 * Succeeded / Attempts"
    time_aggregation_method = "Minimum"
    metric_measure_column   = "SuccessPercent"
    operator                = "LessThan"
    threshold               = 95
  }

  action {
    action_groups = [azurerm_monitor_action_group.main.id]
  }

  tags = var.tags
}

# Sign-in success and Reading to screen from the iOS app (#433 decision 10,
# #599). The app records sign_in_success (1 or 0 per interactive sign-in; a
# cancel records nothing) and reading_to_screen_ms (buckets up to 60 000 ms,
# 10 000 among them) as OTLP explicit histograms, exported every 30 s with
# delta temporality (OpenTelemetryAppMetrics.swift) to the API, which forwards
# them to the Azure Monitor workspace. Only PromQL reads that workspace, so
# these are Prometheus rules beside the web app's log search rules above.
#
# Azure stores an OTLP explicit histogram under its base name (no _count, _sum
# or _bucket series) and reads it with histogram_count, histogram_sum and
# histogram_quantile (le is a query-time label); see Microsoft's "PromQL best
# practices for OpenTelemetry metrics". Delta samples are each export's own
# counts, so a window is their sum_over_time, not rate() or increase().
# - Sign-in: the sum of the 1s over the count is the success rate.
# - Reading to screen: histogram_fraction does not work on explicit
#   histograms, but 10 000 is a bucket boundary, so the 95th percentile is
#   over 10 000 exactly when under 95% were within 10 s.
# No sign-in or no Reading shown in the window: an empty result, no alert.
# Azure refuses a rule whose for is under 1 minute, so each rule waits one
# interval (PT5M): its condition must hold on two evaluations in a row.
resource "azurerm_monitor_alert_prometheus_rule_group" "ios_rum" {
  count = var.client_metrics_enabled ? 1 : 0

  name                = "${var.resource_prefix}-ios-rum"
  resource_group_name = var.resource_group_name
  location            = var.location
  scopes              = [var.client_metrics_workspace_id]
  description         = "Sign-in success and Reading to screen from the iOS app's RUM (#599)."
  rule_group_enabled  = true
  interval            = "PT5M"
  tags                = var.tags

  rule {
    alert      = "ios-sign-in-success"
    enabled    = true
    expression = "100 * sum(histogram_sum(sum_over_time({\"sign_in_success\"}[1h]))) / sum(histogram_count(sum_over_time({\"sign_in_success\"}[1h]))) < 95"
    for        = "PT5M"
    severity   = 2
    annotations = {
      description = "Under 95% of the iOS app's sign-ins succeeded over the last hour (sign_in_success): Users cannot get in on iPhone. The app records no span for a sign-in: Entra's sign-in logs for the iOS app's registration name the error, and the app shows it after \"Sign-in failed.\"."
    }
    action {
      action_group_id = azurerm_monitor_action_group.main.id
    }
    alert_resolution {
      auto_resolved   = true
      time_to_resolve = "PT10M"
    }
  }

  rule {
    alert      = "ios-reading-to-screen"
    enabled    = true
    expression = "histogram_quantile(0.95, sum by (le) (sum_over_time({\"reading_to_screen_ms\"}[30m]))) > 10000"
    for        = "PT5M"
    severity   = 2
    annotations = {
      description = "Under 95% of Readings were shown in the iOS app within 10 seconds of the Device's timestamp over the last 30 minutes (reading_to_screen_ms): the screen lags the smoker. If the API's meatgeek.reading.push_lag_ms is also high, split it with meatgeek.reading.hub_lag_ms (docs/devices/runbook.md, Measuring latency); if the push lag is low, the delay is SignalR or the phone. A Device that was offline and sends its buffered Readings, or a wrong Device clock, also shows here."
    }
    action {
      action_group_id = azurerm_monitor_action_group.main.id
    }
    alert_resolution {
      auto_resolved   = true
      time_to_resolve = "PT10M"
    }
  }
}

# Subscription-scope budget, a warning before the Azure credit runs out.
# Count-guarded, off by default: it is the one resource outside the resource
# group, and the CI apply identity has no subscription scope
# (docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md).
# scripts/subscription-spend-alert.sh owns it instead; the RG budget is primary.
resource "azurerm_consumption_budget_subscription" "credit_budget" {
  count = var.manage_subscription_budget ? 1 : 0

  name            = "${var.resource_prefix}-credit-budget"
  subscription_id = "/subscriptions/${var.subscription_id}"

  amount     = var.secondary_budget_limit
  time_grain = "Monthly"

  time_period {
    start_date = local.budget_start_date
    end_date   = local.budget_end_date
  }

  notification {
    enabled   = true
    threshold = 80
    operator  = "GreaterThan"

    contact_emails = [
      var.admin_email
    ]
  }

  notification {
    enabled   = true
    threshold = 100
    operator  = "GreaterThan"

    contact_emails = [
      var.admin_email
    ]
  }
}

# -----------------------------------------------------------------------------
# Detective controls for changes the final drift plan cannot see, because they
# are outside the Terraform graph. Activity-log alerts on the resource group:
#   1. roleAssignments/write — the apply identity's ABAC condition limits which
#      role and principal type, but not scope.
#   2. userAssignedIdentities/write — a new identity is a durable foothold.
#   3. Cosmos sqlRoleAssignments/write — data-plane grants that plain Contributor
#      can make, invisible to the ABAC condition, and open to User principals.
# They fire after the write; detection, not prevention. See
# docs/adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md.
# -----------------------------------------------------------------------------

resource "azurerm_monitor_activity_log_alert" "role_assignment_write" {
  name                = "${var.resource_prefix}-role-assignment-write"
  resource_group_name = var.resource_group_name
  location            = "global"
  scopes              = [var.resource_group_id]
  description         = "A role assignment was written inside ${var.resource_group_name}. Expected only from the Terraform-managed graph; anything else is out-of-band RBAC persistence the final drift plan cannot see (MG-23 F4/F5)."

  criteria {
    category       = "Administrative"
    operation_name = "Microsoft.Authorization/roleAssignments/write"
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

resource "azurerm_monitor_activity_log_alert" "user_assigned_identity_write" {
  name                = "${var.resource_prefix}-user-assigned-identity-write"
  resource_group_name = var.resource_group_name
  location            = "global"
  scopes              = [var.resource_group_id]
  description         = "A user-assigned managed identity was written inside ${var.resource_group_name} — a durable foothold that is invisible to the MG-23 final drift plan unless it is in the Terraform graph (MG-23 F5)."

  criteria {
    category       = "Administrative"
    operation_name = "Microsoft.ManagedIdentity/userAssignedIdentities/write"
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

resource "azurerm_monitor_activity_log_alert" "cosmos_sql_role_assignment_write" {
  name                = "${var.resource_prefix}-cosmos-sql-role-assignment-write"
  resource_group_name = var.resource_group_name
  location            = "global"
  scopes              = [var.resource_group_id]
  description         = "A Cosmos DB DATA-PLANE (sqlRoleAssignments) role assignment was written inside ${var.resource_group_name}. Granted by plain Contributor, invisible to a Microsoft.Authorization ABAC condition, and accepts USER principals — the accepted MG-23 residual F6. Detection is the control."

  criteria {
    category       = "Administrative"
    operation_name = "Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments/write"
  }

  action {
    action_group_id = azurerm_monitor_action_group.main.id
  }

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Workbook stub — content lands in ticket #6.
# -----------------------------------------------------------------------------
resource "azurerm_application_insights_workbook" "main" {
  name                = "5a3c1d2e-7b4f-4a0e-9c1a-000000000006"
  resource_group_name = var.resource_group_name
  location            = var.location
  display_name        = "${var.resource_prefix}-observability"

  data_json = jsonencode({
    version = "Notebook/1.0"
    items = [
      {
        type = 1
        content = {
          json = "Populated in ticket #6"
        }
      }
    ]
    isLocked = false
    fallbackResourceIds = [
      "Azure Monitor"
    ]
  })

  tags = merge(var.tags, {
    Service = "Monitoring"
  })
}
