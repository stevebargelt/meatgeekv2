# The "MeatGeek health" workbook (#433 decision 11, #600): the five User-journey
# objectives with their thresholds, RED per service, and a per-Device panel.
# Every query reads where its alert or its service's telemetry lands:
#
#   api   Application Insights <prefix>-appinsights (requests, traces, customMetrics)
#   web   the browser-only <prefix>-web-rum (browser_rum_enabled)
#   logs  the Log Analytics workspace (FunctionAppLogs)
#   prom  the Azure Monitor workspace <prefix>-amw, in PromQL (client_metrics_enabled):
#         the iOS app's metrics through the API's /otlp/v1/metrics, and the
#         Device's through its collector
#
# A panel whose source is off (prod has neither web-rum nor the workspace) is
# left out. Reading the workspace needs Monitoring Data Reader on it.
#
# Metric and label names in the workspace keep their dots, so a PromQL selector
# quotes them: {"meatgeek.pusher.queue.depth"}, by ("device.id"). The Device's Go
# exporters send cumulative counters and histograms (rate); the iOS app sends
# delta ones (sum_over_time), as the ios_rum alerts read them.

locals {
  workbook_sources = {
    api  = { query_type = 0, resource_type = "microsoft.insights/components", resource = var.application_insights_id }
    web  = { query_type = 0, resource_type = "microsoft.insights/components", resource = var.browser_rum_application_insights_id }
    logs = { query_type = 0, resource_type = "microsoft.operationalinsights/workspaces", resource = var.log_analytics_workspace_id }
    prom = { query_type = 16, resource_type = "microsoft.monitor/accounts", resource = var.client_metrics_workspace_id }
  }

  # One entry per item, in page order. kind: text (markdown in query) or query.
  # prom_type: query_range for a chart over the time range, query for a table of
  # the latest values.
  workbook_panels = [
    {
      kind  = "text", name = "section-objectives", when = true, source = "", visualization = "", prom_type = "", title = ""
      query = "## User-journey objectives\nEach alert in [observability.md](https://github.com/stevebargelt/meatgeekv2/blob/main/docs/monitoring/observability.md#user-journey-objectives-severity-2) pages on one of these. A line under its objective is what a User feels."
    },
    {
      kind  = "query", name = "objective-reading-to-screen-web", when = var.browser_rum_enabled, source = "web", visualization = "timechart", prom_type = ""
      title = "Reading to screen, web: % shown within 10 s (objective: 95% within 10 s over 30 min)"
      query = <<-KQL
        customMetrics
        | where name == "reading_to_screen_ms"
        | summarize Shown = sum(valueCount), Late = sumif(valueCount, value > 10000) by bin(timestamp, 30m)
        | where Shown > 0
        | project timestamp, OnTimePercent = 100.0 * (Shown - Late) / Shown, Objective = 95.0
      KQL
    },
    {
      kind  = "query", name = "objective-reading-to-screen-api", when = !var.browser_rum_enabled, source = "api", visualization = "timechart", prom_type = ""
      title = "Reading to screen, the API's push lag: % pushed within 10 s (objective: 95% within 10 s over 30 min)"
      query = <<-KQL
        customMetrics
        | where name == "meatgeek.reading.push_lag_ms"
        | summarize Pushed = sum(valueCount), Late = sumif(valueCount, tostring(customDimensions["late"]) == "true") by bin(timestamp, 30m)
        | where Pushed > 0
        | project timestamp, OnTimePercent = 100.0 * (Pushed - Late) / Pushed, Objective = 95.0
      KQL
    },
    {
      kind  = "query", name = "objective-reading-to-screen-ios", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "Reading to screen, iOS: 95th percentile, ms (objective: 95% within 10 s over 30 min, so at most 10000)"
      query = "histogram_quantile(0.95, sum by (le) (sum_over_time({\"reading_to_screen_ms\"}[30m])))"
    },
    {
      kind  = "query", name = "objective-api-success", when = true, source = "api", visualization = "timechart", prom_type = ""
      title = "API success per route, % (objective: ≥ 99% over 30 min; 4xx the User caused not counted)"
      query = <<-KQL
        requests
        | where isnotempty(url)
        | extend Code = toint(resultCode)
        | where isnull(Code) or Code !between (400 .. 499)
        | summarize Total = count(), Succeeded = countif(Code between (200 .. 399)) by Route = operation_Name, bin(timestamp, 30m)
        | project timestamp, Route, SuccessPercent = 100.0 * Succeeded / Total
      KQL
    },
    {
      kind  = "query", name = "objective-sign-in-success-web", when = var.browser_rum_enabled, source = "web", visualization = "timechart", prom_type = ""
      title = "Sign-in success, web, % (objective: ≥ 95% over 1 h; a User's own cancel not counted)"
      query = <<-KQL
        customMetrics
        | where name == "sign_in_success" and tostring(customDimensions["errorCode"]) != "user_cancelled"
        | summarize Attempts = sum(valueCount), Succeeded = sum(valueSum) by bin(timestamp, 1h)
        | where Attempts > 0
        | project timestamp, SuccessPercent = 100.0 * Succeeded / Attempts, Objective = 95.0
      KQL
    },
    {
      kind  = "query", name = "objective-sign-in-success-ios", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "Sign-in success, iOS, % (objective: ≥ 95% over 1 h)"
      query = "100 * sum(histogram_sum(sum_over_time({\"sign_in_success\"}[1h]))) / sum(histogram_count(sum_over_time({\"sign_in_success\"}[1h])))"
    },
    {
      kind  = "query", name = "objective-lock-screen-activity-updates", when = true, source = "api", visualization = "timechart", prom_type = ""
      title = "Lock-screen Activity updates: minutes with a Cook's Readings, and those with no update APNs accepted (objective: an update within 2 min of a Reading during an Active Cook, so 0 missed)"
      query = <<-KQL
        let CookReadings = traces
            | where message startswith "recordTargetsReached "
            | where toint(extract(@"\bcooks=(\d+)", 1, message)) > 0
            | summarize by Minute = bin(timestamp, 1m)
            // As the alert does: a minute is judged once its 3 min for an update have passed.
            | where Minute < ago(5m);
        let Accepted = customMetrics
            | where name == "meatgeek.apns.pushes"
            | where tostring(customDimensions["delivery"]) == "broadcast" and tostring(customDimensions["push_type"]) == "liveactivity" and tostring(customDimensions["outcome"]) == "accepted" and valueSum > 0
            | summarize by AcceptedMinute = bin(timestamp, 1m);
        CookReadings
        | extend Key = 1
        | join kind=leftouter (Accepted | extend Key = 1) on Key
        | summarize Updates = countif(AcceptedMinute between ((Minute - 1m) .. (Minute + 3m))) by Minute
        | summarize ReadingMinutes = count(), MissedMinutes = countif(Updates == 0) by bin(Minute, 30m)
      KQL
    },
    {
      kind  = "query", name = "objective-device-silent", when = true, source = "logs", visualization = "timechart", prom_type = ""
      title = "Device Quiet: Devices with an Active Cook and no Reading for 10 min (objective: 0)"
      query = <<-KQL
        FunctionAppLogs
        | where Message startswith "deviceQuiet " or Message startswith "deviceSilence "
        | extend Silent = toint(extract(@"silent=(\d+)", 1, Message)), ActiveCooks = toint(extract(@"activeCooks=(\d+)", 1, Message))
        | summarize Silent = max(Silent), ActiveCooks = max(ActiveCooks) by bin(TimeGenerated, 5m)
      KQL
    },
    {
      kind  = "text", name = "section-red", when = true, source = "", visualization = "", prom_type = "", title = ""
      query = "## RED per service\nRate, errors and duration, for diagnosis: nothing here pages."
    },
    {
      kind  = "query", name = "red-api-http", when = true, source = "api", visualization = "table", prom_type = ""
      title = "API, HTTP: requests, errors (5xx or no result code) and duration per route"
      query = <<-KQL
        requests
        | where isnotempty(url)
        | extend Code = toint(resultCode)
        | summarize Requests = count(), Errors = countif(isnull(Code) or Code >= 500), ClientErrors = countif(Code between (400 .. 499)), P50ms = percentile(duration, 50), P95ms = percentile(duration, 95) by Route = operation_Name
        | order by Requests desc
      KQL
    },
    {
      kind  = "query", name = "red-api-triggers", when = true, source = "api", visualization = "table", prom_type = ""
      title = "API, triggers: invocations, errors and duration per trigger (meatgeek.trigger.*)"
      query = <<-KQL
        customMetrics
        | where name in ("meatgeek.trigger.invocations", "meatgeek.trigger.duration_ms")
        | extend Trigger = tostring(customDimensions["trigger"]), Outcome = tostring(customDimensions["outcome"])
        | summarize Invocations = sumif(valueSum, name == "meatgeek.trigger.invocations"),
                    Errors = sumif(valueSum, name == "meatgeek.trigger.invocations" and Outcome == "error"),
                    DurationSum = sumif(valueSum, name == "meatgeek.trigger.duration_ms"),
                    DurationCount = sumif(valueCount, name == "meatgeek.trigger.duration_ms"),
                    MaxMs = maxif(valueMax, name == "meatgeek.trigger.duration_ms")
            by Trigger
        | project Trigger, Invocations, Errors, MeanMs = iff(DurationCount > 0, DurationSum / DurationCount, real(null)), MaxMs
        | order by Invocations desc
      KQL
    },
    {
      kind  = "query", name = "red-data-pusher-rate", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "data-pusher: polls, publishes and twin applies per second, by outcome"
      query = "sum by (\"device.id\", operation, outcome) (rate({\"meatgeek.pusher.operations\"}[5m]))"
    },
    {
      kind  = "query", name = "red-data-pusher-duration", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "data-pusher: 95th percentile duration per operation, s"
      query = "histogram_quantile(0.95, sum by (\"device.id\", operation, le) (rate({\"meatgeek.pusher.operation.duration\"}[5m])))"
    },
    {
      kind  = "query", name = "red-device-controller-rate", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "device-controller: HTTP requests per second, by route and status class"
      query = "sum by (\"device.id\", route, status_class) (rate({\"meatgeek.controller.http.requests\"}[5m]))"
    },
    {
      kind  = "query", name = "red-device-controller-duration", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "device-controller: 95th percentile HTTP duration per route, ms"
      query = "histogram_quantile(0.95, sum by (\"device.id\", route, le) (rate({\"meatgeek.controller.http.duration_ms\"}[5m])))"
    },
    {
      kind  = "query", name = "red-device-controller-probe-errors", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "device-controller: probe read errors per second, per Port (0 Smoker, 1–4 Food)"
      query = "sum by (\"device.id\", port) (rate({\"meatgeek.controller.probe.reads\", outcome=\"error\"}[5m]))"
    },
    {
      kind  = "text", name = "section-devices", when = true, source = "", visualization = "", prom_type = "", title = ""
      query = "## Devices\nOne row per Device id. The queue and the collector come from the Device's own metrics, which reach Azure only through its collector (meatgeek-otelcol)."
    },
    {
      kind  = "query", name = "device-last-reading", when = true, source = "api", visualization = "table", prom_type = ""
      title = "Last Reading the API received, per Device (broadcastTemperature)"
      query = <<-KQL
        requests
        | where name == "broadcastTemperature reading"
        | summarize LastReading = max(timestamp), Readings = count() by Device = tostring(customDimensions["device.id"])
        | extend MinutesAgo = datetime_diff("minute", now(), LastReading)
        | order by LastReading desc
      KQL
    },
    {
      kind  = "query", name = "device-queue", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "Outbound queue per Device: Readings waiting (meatgeek.pusher.queue.depth)"
      query = "max by (\"device.id\") ({\"meatgeek.pusher.queue.depth\"})"
    },
    {
      kind  = "query", name = "device-queue-oldest", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "Outbound queue per Device: age of the oldest waiting Reading, s (meatgeek.pusher.queue.oldest_age)"
      query = "max by (\"device.id\") ({\"meatgeek.pusher.queue.oldest_age\"})"
    },
    {
      kind  = "query", name = "device-collector", when = var.client_metrics_enabled, source = "prom", visualization = "timechart", prom_type = "query_range"
      title = "Collector health per Device: data-pusher exports its collector delivered in the last 15 min (one a minute, so 15; fewer or a gap means the collector, its certificate or the network is down)"
      query = "max by (\"device.id\") (count_over_time({\"meatgeek.pusher.queue.depth\"}[15m]))"
    },
    {
      kind  = "query", name = "device-iothub-connected", when = var.client_metrics_enabled, source = "prom", visualization = "table", prom_type = "query"
      title = "IoT Hub connection per Device: 1 connected, 0 not (meatgeek.pusher.iothub.connected, latest)"
      query = "min by (\"device.id\") ({\"meatgeek.pusher.iothub.connected\"})"
    },
    {
      kind  = "text", name = "devices-without-workspace", when = !var.client_metrics_enabled, source = "", visualization = "", prom_type = "", title = ""
      query = "This environment has no Azure Monitor workspace (device_metrics_enabled is false), so the iOS objectives, data-pusher's and device-controller's RED, the queue and the collector are not shown."
    },
  ]

  # A text item and a query item have different shapes, which a conditional
  # cannot return as objects, so each is encoded on its own and joined.
  workbook_items = jsondecode(format("[%s]", join(",", [
    for p in local.workbook_panels : p.kind == "text" ? jsonencode({
      type    = 1
      name    = p.name
      content = { json = p.query }
      }) : jsonencode({
      type = 3
      name = p.name
      content = {
        version                  = "KqlItem/1.0"
        title                    = p.title
        query                    = p.source == "prom" ? jsonencode({ version = "PrometheusQueryProvider/1.0", queryText = p.query, type = p.prom_type }) : p.query
        size                     = 0
        timeContextFromParameter = "TimeRange"
        queryType                = local.workbook_sources[p.source].query_type
        resourceType             = local.workbook_sources[p.source].resource_type
        crossComponentResources  = [local.workbook_sources[p.source].resource]
        visualization            = p.visualization
      }
    }) if p.when
  ])))
}

resource "azurerm_application_insights_workbook" "main" {
  # A workbook's name is a GUID; this one is kept so the stub it replaces is
  # updated in place.
  name                = "5a3c1d2e-7b4f-4a0e-9c1a-000000000006"
  resource_group_name = var.resource_group_name
  location            = var.location
  display_name        = "MeatGeek health"

  data_json = jsonencode({
    version = "Notebook/1.0"
    items = concat([
      {
        type = 1
        name = "intro"
        content = {
          json = "# MeatGeek health (${var.resource_prefix})\nThe objectives the alerts hold, RED per service, and each Device. What every metric means: [observability.md](https://github.com/stevebargelt/meatgeekv2/blob/main/docs/monitoring/observability.md)."
        }
      },
      {
        type = 9
        name = "parameters"
        content = {
          version = "KqlParameterItem/1.0"
          parameters = [{
            id         = "8d1f6a52-6f0e-4b0c-9a51-600000000001"
            version    = "KqlParameterItem/1.0"
            name       = "TimeRange"
            label      = "Time range"
            type       = 4
            isRequired = true
            value      = { durationMs = 86400000 }
            typeSettings = {
              selectableValues = [
                { durationMs = 3600000 },
                { durationMs = 14400000 },
                { durationMs = 86400000 },
                { durationMs = 259200000 },
                { durationMs = 604800000 },
              ]
              allowCustom = true
            }
          }]
          style        = "pills"
          queryType    = 0
          resourceType = "microsoft.insights/components"
        }
      },
    ], local.workbook_items)
    isLocked            = false
    fallbackResourceIds = [var.application_insights_id]
  })

  tags = merge(var.tags, {
    Service = "Monitoring"
  })
}
