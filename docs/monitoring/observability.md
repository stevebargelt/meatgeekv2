# Observability

What MeatGeek V2 records about itself today, where it goes, and what to do when an alert fires. This page describes
only what runs; what is not built yet is listed under [Planned](#planned) and specified in
[#433](https://github.com/stevebargelt/meatgeekv2/issues/433). A change that adds or removes telemetry, a query or an
alert updates this page in the same pull request.

## What each part sends today

| Part                                            | What it records                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Where it goes                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api` (Azure Functions)                         | Requests, dependencies, logs, OpenTelemetry spans, three latency histograms and RED metrics for its non-HTTP triggers and APNs pushes, through `@azure/monitor-opentelemetry`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Application Insights `<prefix>-appinsights` (in dev, `meatgeek-v2-dev-appinsights`), workspace-based, in the Log Analytics workspace `<prefix>-logs`                                                                                                                                              |
| Azure resources                                 | Diagnostic logs and metrics from IoT Hub, Cosmos DB, the Function App and SignalR (`modules/monitoring/main.tf`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the same Log Analytics workspace                                                                                                                                                                                                                                                                  |
| `data-pusher`, `device-controller` (the Device) | OpenTelemetry spans and RED metrics: data-pusher's ([below](#data-pusher-metrics), #590) and device-controller's ([below](#device-controller-red-metrics), #591). Dropped on a Device with no `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | the collector on the Pi (`meatgeek-otelcol`, #584), which sends them, and the two units' journald lines as logs, to Azure Monitor; no Pi has been seen sending yet ([The Device](#the-device))                                                                                                    |
| `web`                                           | Sessions, page views, unhandled exceptions, fetch dependencies, Reading-to-screen latency, sign-in outcomes and web vitals, through the Application Insights JavaScript SDK, when `config.json` has a `rumConnectionString` ([web app: Telemetry](../applications/web-app.md#telemetry)); every API call and `POST /negotiate` carries a `traceparent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Application Insights `<prefix>-web-rum` (`meatgeek-v2-dev-web-rum`), browser only, local auth on, in the same workspace ([ADR 0005](../adr/0005-data-service-keys-in-state-are-inert.md)); its connection string is the Terraform output `browser_rum_connection_string`                          |
| iOS app                                         | A client span for every API call and `POST /negotiate` (OpenTelemetry Swift, `OpenTelemetryRequestTracer`), exported as OTLP/HTTP protobuf to the API's `/otlp/v1/traces` with the User's token; each call carries that span's `traceparent` ([iOS app: API client](../../apps/ios/README.md#api-client)), so the API's request joins the app's trace under the trace id it returns as `X-Request-ID`, which the app's problem messages show as "Trace ID". Metrics (`OpenTelemetryAppMetrics`, #597), exported every 30 s with delta temporality (#599) to `/otlp/v1/metrics`: `app_launch_ms`, `app_foreground_ms`, `app_errors` (`meatgeek.operation_id`, `error.type`), `sign_in_success` (1 or 0) and `reading_to_screen_ms` ([iOS app: API client](../../apps/ios/README.md#api-client)). The API's `POST /otlp/v1/traces` and `POST /otlp/v1/metrics` (#595) take a signed-in client's OTLP/HTTP protobuf, cap it at 512 KiB and 30 requests a minute per User (per API instance), set `service.name` to `meatgeek-ios`, keep only the attribute keys allow-listed in `apps/api/src/functions/otlp/otlp-scrub.ts`, and forward it under the Function App's identity; there is no logs route | spans: the native-OTLP DCR into the Log Analytics workspace (OTel tables); metrics: the Azure Monitor workspace `<prefix>-amw`. Only where the Function App has `MEATGEEK_OTLP_TRACES_ENDPOINT` / `MEATGEEK_OTLP_METRICS_ENDPOINT` (dev); elsewhere the routes answer 503 `TELEMETRY_UNAVAILABLE` |

The workspace has a daily ingestion cap (`ingestion_cap_gb`, 2 GB in dev). The two [ingestion alerts](#ingestion-cap-reached-severity-1)
watch it.

## The API

`initializeTelemetry` (`apps/api/src/shared/telemetry/setup.ts`) calls `useAzureMonitor` when
`APPLICATIONINSIGHTS_CONNECTION_STRING` is set, and does nothing when it is not (local runs, CI, unit tests).

- **Sign-in:** Application Insights has `local_authentication_enabled = false`, so the instrumentation key in the
  connection string cannot write. The Function App sets `APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD`,
  and `initializeTelemetry` then gives the exporter the Function App's managed identity, which holds Monitoring
  Metrics Publisher on the resource.
- **Resource attributes:** `service.name=meatgeek-api`, `component=function`, `environment` (from `ENVIRONMENT`,
  default `dev`).
- **Sampling:** parent-based. The Function App's app settings `OTEL_TRACES_SAMPLER=parentbased_trace_id_ratio` and
  `OTEL_TRACES_SAMPLER_ARG` set it; Terraform derives the ratio from `trace_sampling_percentage`: 1 (every trace) in
  dev, 0.5 in prod (`apps/infrastructure/modules/functions/main.tf`). A trace continued from an incoming
  `traceparent` follows that header's sampled flag (the API worker records none of its spans for a `-00` traceparent;
  whether the Functions host still logs its own request row is not yet checked); only a trace the API starts is
  sampled at the ratio. `initializeTelemetry` always makes the sampler parent-based and uses 0.5 when the ratio is
  missing or invalid. The Application Insights resource's `sampling_percentage` is the same percentage (100 in dev,
  50 in prod; `apps/infrastructure/main.tf`). `apps/api/host.json` turns on the Functions host's own adaptive sampling
  with `excludedTypes: Request`, so the host keeps every request row it writes. Metrics are never sampled.
- **Incoming trace context:** an HTTP request's `traceparent` is continued by the Functions host, so its trace id is
  the request's `operation_Id`. The web app sends one on every call, so a browser dependency in `<prefix>-web-rum`
  and the API's request share an `operation_Id` (with RUM on, that is the page view's trace, shared by every call
  in that page view). The iOS app sends one on every call too, each call the root of its own trace.
- **`X-Request-ID` is the trace id:** a post-invocation hook (`stampTraceRequestId` in
  `apps/api/src/shared/telemetry/trace-request-id.ts`, registered in `main.ts`) sets every HTTP response's
  `X-Request-ID` to the request's trace id: the incoming `traceparent`'s when sent, else the new trace's. That is the
  request's `operation_Id` in App Insights. The hook also lists `X-Request-ID` in `Access-Control-Expose-Headers`, so
  the web app can read it cross-origin and show it in its problem messages as "Trace ID". An error body's
  `requestId` is still the caller's `X-Request-ID` or the invocation id, and a handler that throws gets the host's
  500 without the header.

### One span per Reading: `broadcastTemperature`

The IoT Hub receiver `broadcastTemperature` (`apps/api/src/functions/signalr/broadcast-temperature.ts`) starts one
CONSUMER span per valid Reading, `broadcastTemperature reading`. Its parent is the message's `traceparent`
application property, which data-pusher sets (restored by `extractCorrelation` and `remoteParentContext` in
`apps/api/src/shared/telemetry/correlation.ts`), so the span carries the Device's trace id. A missing or malformed
`traceparent` leaves it in the invocation's own trace. The span is zero-length, started and ended before the Owner
lookup and the SignalR push; those stay in the invocation's trace. The span follows the Device trace's sampled flag
(data-pusher samples every trace); one without a `traceparent` is kept in dev and about half the time in prod.

The span carries six attributes, from `getStandardDimensions` in `correlation.ts`:

| Attribute         | Value                                                                            |
| ----------------- | -------------------------------------------------------------------------------- |
| `device.id`       | the Device id IoT Hub stamped on the message                                     |
| `cook.id`         | the Reading's `cookId`, or `none`                                                |
| `correlation.id`  | the message's `correlation.id` property, or the invocation id when there is none |
| `processing.path` | `realtime`                                                                       |
| `component`       | `function`                                                                       |
| `environment`     | `ENVIRONMENT`, default `dev`                                                     |

No other API span or log carries all six; the one other API span that carries `device.id` is `claimDevice`, below.
The storage path (IoT Hub routing Readings into Cosmos DB) runs no Function,
so it records nothing of its own.

The span lands as one `requests` row. The Azure Monitor exporter names a CONSUMER span's row after its
`ai.operation.name` attribute, which the receiver sets (#419):

```kql
requests
| where timestamp > ago(1h)
| where name == "broadcastTemperature reading"
| project timestamp, operation_Id, operation_ParentId, customDimensions
| take 5
```

When the message had a `traceparent`, `operation_Id` is the Device's trace id; `customDimensions` holds the six
attributes above.

### One span per claim: `claimDevice`

`POST /devices/claim` (`apps/api/src/functions/devices/claim-device.ts`) wraps each request in one span,
`claimDevice`, from the `meatgeek-api` tracer. It carries:

| Attribute                | Value                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `meatgeek.claim.outcome` | `unauthenticated`, `invalid`, `refused`, `twin_failed`, `created`, `retried`, `name_conflict` or `store_failed`         |
| `meatgeek.claim.refusal` | on a refusal only: `no_twin`, `no_code`, `wrong_code`, `generation_mismatch`, `expired`, `consumed` or `owned_by_other` |
| `device.id`              | the Device id from the request body, once the body is valid                                                             |

The refusal reason is never returned to the caller (it gets 403 `CLAIM_REFUSED`); the span and the log line
`claimDevice refused: <reason>` are where it shows.

### One dependency per outbound `fetch` (#819)

The distro instruments `node:http`/`node:https` (Cosmos DB, managed-identity tokens) but not Node's global `fetch`.
So every client the API builds on `fetch` takes it from `tracedGlobalFetch` (`apps/api/src/shared/telemetry/traced-fetch.ts`,
the one module that reads the global `fetch`),
which records each call as one CLIENT span in the active request's or trigger's trace. Each lands as one
`dependencies` row of type `HTTP`, with the request's `operation_Id`:

| Caller                                                                         | `target`                        | `name`                                         | When                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| IoT Hub twin read (`shared/iothub/device-twin.ts`)                             | `<hub>.azure-devices.net`       | `GET /twins/<deviceId>`                        | `GET /devices` and `GET /devices/{id}` (connection), claim, release, active-Cook sync |
| IoT Hub twin write                                                             | the same                        | `PATCH /twins/<deviceId>`                      | claim, release, active-Cook sync                                                      |
| SignalR management (`shared/signalr/signalr-management.ts`)                    | `<service>.service.signalr.net` | `POST /api/hubs/temperatureHub/:generateToken` | `POST /negotiate`                                                                     |
| Key Vault sign for the APNs provider token (`shared/apns/key-vault-signer.ts`) | `<vault>.vault.azure.net`       | `POST /keys/<key>//sign`                       | when the provider token is minted                                                     |
| OTLP forward (`functions/otlp/otlp-ingest.ts`)                                 | the ingestion endpoint's host   | `POST <path>`                                  | `POST /otlp/v1/{traces,metrics}`                                                      |

`resultCode` is the HTTP status (`0` when no answer came: a network failure, or the 10 s timeout of the twin, SignalR
and Key Vault clients; the OTLP forward has none; with `error.type` in `customDimensions`). `success` is false on a
throw or any status of 400 or more, including the ones the caller handles: a twin read's `404` (no such Device) and a
twin write's `412` (etag conflict) are failed rows too. Each attempt is its own row, so a SignalR call retried on `429`
or `503` makes one row per attempt. Readings reach the web app through the Functions SignalR output binding, which the
host sends, so a Reading push makes no row here.

`GET /devices` and `GET /devices/{id}` give their twin reads 3 s together (#806, `CONNECTION_LOOKUP_BUDGET_MS` in
`functions/devices/device-connection.ts`); a device still unread then is `unknown`. Each failed or timed-out read logs
one warning, `<getDevices|getDevice> connection lookup failed device=<id> code=<DeviceTwinError code|timeout>`, never
the error's text; the info lines `getDevices connections <counts>` and `getDevice connection <counts>` carry the counts.
Each Device's state then comes from its latest Reading (#297, `functions/devices/device-liveness.ts`): one
single-partition Cosmos query per Device, at most 8 at once, and a failed query makes that Device unknown without
failing the request. The info lines `getDevices liveness live=<n> online=<n> offline=<n> unknown=<n>` and
`getDevice liveness <the same counts>` carry the result; nothing is logged per Device.

What a row carries: method, host, a non-default port, the URL without its query, the status. Never a header (so no
`Authorization`), never the query (the SignalR `userId`, the `api-version`), never an error message. A SignalR path
segment after `users/`, `groups/` or `connections/` is recorded as `{userId}`, `{group}` or `{connectionId}` (in `data`;
the exporter rebuilds `name` from the URL, so there it reads `%7BuserId%7D`). Today the API's only SignalR management
call is `:generateToken`, whose `userId` is in the query, so no row has such a segment yet. A Device
id may appear in a twin path, as it does in the API's log lines.

```kql
dependencies
| where timestamp > ago(1h)
| where target has 'azure-devices' or target has 'service.signalr.net'
| project timestamp, name, target, resultCode, success, duration, operation_Id
| order by timestamp desc
```

Twin read latency and failures per hour:

```kql
dependencies
| where timestamp > ago(24h) and target has 'azure-devices' and name startswith 'GET /twins/'
| summarize calls = count(), failed = countif(success == false), p50 = percentile(duration, 50),
    p95 = percentile(duration, 95), statuses = make_set(resultCode) by bin(timestamp, 1h)
```

### Failure log lines

Besides the lines named in their own sections, each API failure writes one warning or error to `traces`. Each is
a fixed prefix and a code, never a token; only `getCooks failed` carries an identifier, the invocation id:

| Line                                                                                                                            | Level | Where (`apps/api/src/`)                                             |
| ------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------- |
| `<operation> failed: <code>`: a handler answered 500 (recipes, devices, `getCook`, `getCookChart`, users, temperatures)         | error | `shared/http/json-http.ts` (`serverError`)                          |
| `<operation> failed: <class>`: `stopCook` (`cosmos_stop_failed`), acknowledge, target and smoker edits (`cosmos_update_failed`) | error | `functions/cooks/owner-cook-command.ts`                             |
| `startCook device twin update failed: <reason>`, `stopCook device twin update failed: <reason>`                                 | error | `functions/cooks/device-twin-step.ts`                               |
| `Error in startCook (dependency status <n>)`                                                                                    | error | `functions/cooks/start-cook.ts`                                     |
| `startCook: the Owner's default Smoker Range could not be read; using ±<n> °F`                                                  | warn  | `functions/cooks/start-cook.ts`                                     |
| `stopCook: lock-screen activity not ended`                                                                                      | warn  | `functions/cooks/stop-cook.ts`                                      |
| `getCooks failed (requestId=<id>)`                                                                                              | error | `functions/cooks/list-cooks.ts`                                     |
| `claimDevice device twin failed: <reason>`, `deleteDevice device twin failed: <reason>`                                         | error | `functions/devices/claim-device.ts`, `delete-device.ts`             |
| `deviceUnitTwin failed: <reason>` (`cosmos_device_read_failed`, `device_unit_twin_contended`, a twin failure)                   | warn  | `functions/devices/device-unit-step.ts`                             |
| `negotiate failed: <reason>`                                                                                                    | error | `functions/signalr/negotiate.ts`                                    |
| `otlp <signal> refused: <code>` (`rate_limited` among them), `otlp <signal> refused by Azure Monitor: status <n>`               | warn  | `functions/otlp/otlp-ingest.ts`                                     |
| `otlp <signal> not forwarded: <setting> is not set`, `otlp <signal> not forwarded: <reason>`                                    | error | `functions/otlp/otlp-ingest.ts`                                     |
| `activity-restart: the due cooks could not be listed; retried next minute`                                                      | warn  | `functions/cooks/restart-cook-activities.ts`                        |
| `device-silent-alarms: …` and `alarm-notifications: the cooks could not be listed; retried in 30 seconds`                       | warn  | `functions/cooks/device-silent-alarms.ts`, `alarm-notifications.ts` |
| `rollupTemperatures failed: <code> documents=<n> buckets=<n> requestCharge=<n>`                                                 | error | `functions/temperatures/rollup-temperatures.ts`                     |
| `APNs health check failed: <error> [(<reason>)] [(status <n>)]`, `Cosmos health check failed: <error> [(status <n>)]`           | error | `functions/health/apns-health.ts`, `cosmos-health.ts`               |

```kql
traces
| where timestamp > ago(24h) and severityLevel >= 2 and cloud_RoleName startswith 'meatgeek'
| summarize count() by message = extract(@'^[^:(=]*', 0, message) | order by count_ desc
```

The query groups each line by its text up to the first `:`, `(` or `=`, so a line that carries an id (`getCooks
failed (requestId=…)`, `connection lookup failed device=…`) still counts as one row.

### Metrics

Recorded through the meter `meatgeek-api` and exported to `customMetrics`, pre-aggregated per minute (one
count/sum/min/max row per metric and attribute set). None carries a Device, User or Cook id.

| Metric                           | Unit           | Recorded by                                                                                                                                                                           | Value                                                                 | Attributes                                                                                                                                                                                                                                                  |
| -------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meatgeek.reading.push_lag_ms`   | ms             | `broadcastTemperature`, per Reading pushed to an Owner                                                                                                                                | push time − the Reading's timestamp (Device clock)                    | none; `negative: true` when the Reading is ahead of the push time (recorded as 0); `late: true` when the lag is over 10 s (`READING_TO_SCREEN_MS`), for the [`reading-to-screen`](#reading-to-screen-severity-2) alert where there is no browser RUM (#598) |
| `meatgeek.reading.hub_lag_ms`    | ms             | `broadcastTemperature`, per Reading pushed to an Owner that carries `iothub-enqueuedtime`                                                                                             | `iothub-enqueuedtime` − the Reading's timestamp                       | none, or `negative: true` when the Reading is ahead of the hub time (recorded as 0)                                                                                                                                                                         |
| `meatgeek.alert.accept_lag_ms`   | ms             | `recordTargetsReached`, in `notifyOwner` (`apps/api/src/functions/cooks/notifications/notifications.ts`), per Smoker Ready or Milestone Notification APNs accepted (never an Alarm's) | APNs acceptance time − the time the target was reached (Device clock) | none, or `late: true` when that is over 2 minutes (`isLate` in `notifications/wording.ts`); a negative lag is recorded as 0                                                                                                                                 |
| `meatgeek.trigger.invocations`   | `{invocation}` | every non-HTTP trigger, per invocation (#578)                                                                                                                                         | 1                                                                     | `trigger` (the Function name), `outcome`: `success` or `error` (the handler threw; a handler that catches its own failures, like `broadcastTemperature`, always reports `success`)                                                                          |
| `meatgeek.trigger.duration_ms`   | ms             | the same, except an invocation whose start the clock could not read                                                                                                                   | the invocation's duration                                             | the same                                                                                                                                                                                                                                                    |
| `meatgeek.apns.pushes`           | `{push}`       | each APNs push: a target alert, a Smoker alarm, a Live Activity start or a broadcast to a Live Activity channel (#578); not the `apnsHealth` probe                                    | 1                                                                     | `delivery` (`device` or `broadcast`), `push_type`, `outcome` (`accepted`, `rejected`, `error` when Apple never answered or no provider token), and on `rejected` Apple's `status` and `reason`                                                              |
| `meatgeek.apns.push_duration_ms` | ms             | the same                                                                                                                                                                              | from starting the push (provider token included) to Apple's answer    | the same                                                                                                                                                                                                                                                    |

The names, units and attribute keys are listed once in code, in `apps/api/src/shared/telemetry/metrics.ts`
(`API_METRICS`); its spec reads them back through an in-memory OpenTelemetry reader. HTTP routes are not in this list:
the host's request telemetry (`requests`, which the host never samples out) counts and times them. None of these metrics
carries a device-token or channel attribute either.

The non-HTTP triggers are `broadcastTemperature`, `recordTargetsReached`, `rollupTemperatures`, `deviceQuiet`,
`storageHeartbeat`, `restartCookActivities`, `alarmNotifications` and `deviceSilentAlarms`. Rate, errors and duration per trigger and per
APNs outcome, in App Insights → Logs:

```kusto
customMetrics
| where timestamp > ago(1h)
| where name startswith "meatgeek.trigger." or name startswith "meatgeek.apns."
| extend trigger = tostring(customDimensions["trigger"]),
         delivery = tostring(customDimensions["delivery"]),
         outcome = tostring(customDimensions["outcome"]),
         status = tostring(customDimensions["status"]),
         reason = tostring(customDimensions["reason"])
| summarize total = sum(valueSum), samples = sum(valueCount)
    by name, trigger, delivery, outcome, status, reason
| extend avg_ms = iff(name endswith "_ms", total / samples, real(null))
| order by name asc, trigger asc, outcome asc
```

For a counter, `total` is the number of invocations or pushes; for a `*_ms` histogram, `avg_ms` is the mean duration.

The queries for the three lag histograms are in [the device runbook](../devices/runbook.md#measuring-latency). The pusher's side of
the Cook round trip is a log field, not a metric: `applyLagMs` on its `iothub twin: applied and reported desired properties` line,
in journald on the Pi.

## The Device

Both Go services run an OpenTelemetry tracer provider that samples every span and sets W3C Trace Context as the
propagator (`apps/data-pusher/internal/telemetry/tracing.go`, `apps/device-controller/internal/telemetry/setup.go`).
They export over OTLP/HTTP only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; otherwise a no-op exporter drops every
span. Onboarding (#584) sets it to `http://127.0.0.1:4318` in both units and installs the telemetry collector
(`meatgeek-otelcol`, [apps/collector](../../apps/collector/README.md)) that listens there and sends to Azure Monitor
signed in as the device-telemetry app with the Device's own RSA certificate. A Pi onboarded before #584 exports
nothing until onboarding is run on it again; no span from a Pi has been seen in Azure Monitor yet.

What the trace context does today: data-pusher puts a `traceparent` (from its publish span) on every Reading it sends
to IoT Hub, and a `correlation.id` on those taken during a Cook (`Properties` in
`apps/data-pusher/internal/publish/publish.go`), and its poll of
device-controller sends a `traceparent` header that device-controller continues (`internal/httptrace`). Only the
first of these reaches Azure: it is what makes `broadcastTemperature reading` join the Device's trace id. `simdevice`
does the same for its own Readings.

Spans created (and dropped): data-pusher `collector.poll`, `collector.fetchDeviceStatus`, `reading.enqueue`,
`publisher.publish` (service `meatgeek-pusher`); device-controller `device-controller <method> <path>` (service
`device-controller`); simdevice `simdevice.publish`.

### data-pusher metrics

data-pusher records rate, errors and duration of its work (#590, #433 decision 7) through the meter
`meatgeek-pusher`, with the same resource as its spans, and sends them to the collector's metrics pipeline every 60 s
over OTLP/HTTP (`/v1/metrics`); without `OTEL_EXPORTER_OTLP_ENDPOINT` the meter is a no-op. The collector forwards
them to the Azure Monitor workspace (`device_metrics_otlp_endpoint`). Every data point carries `device.id`.

| Metric                               | Unit          | Recorded                                                                                                                                                                      | Attributes                                                                                   |
| ------------------------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `meatgeek.pusher.operations`         | `{operation}` | counter: each poll of device-controller, each publish attempt to IoT Hub (a retry counts again), each twin apply (the GET on connect or a desired patch, stored and reported) | `device.id`, `operation` (`poll`, `publish`, `twin_apply`), `outcome` (`success` or `error`) |
| `meatgeek.pusher.operation.duration` | s             | histogram: the same operations' durations                                                                                                                                     | the same                                                                                     |
| `meatgeek.pusher.queue.depth`        | `{reading}`   | gauge: Readings waiting in the outbound queue                                                                                                                                 | `device.id`                                                                                  |
| `meatgeek.pusher.queue.oldest_age`   | s             | gauge: age of the oldest waiting Reading (now − its timestamp); 0 when the queue is empty                                                                                     | `device.id`                                                                                  |
| `meatgeek.pusher.iothub.connected`   | 1             | gauge: 1 while the IoT Hub connection is up, else 0 (always 1 under `--mock-iot`)                                                                                             | `device.id`                                                                                  |

The names, units and attribute keys are listed once in code, in `apps/data-pusher/internal/telemetry/metrics.go`; its
tests and the callers' read them back through an in-memory OpenTelemetry reader.

### device-controller RED metrics

device-controller (`internal/redmetrics`, #591) counts and times each HTTP request it serves and each probe read,
on the meter `device-controller`, and exports them over OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` every 30 s
(`internal/telemetry`); with the variable unset or blank nothing is exported. Every point carries `device.id` (the
Device id, `MEATGEEK_DEVICE_ID` from `/etc/meatgeek-controller/env`, which onboarding writes; `meatgeek3` without
it) as one of the resource's six dimensions, with `cook.id=none`, `correlation.id=none`, `processing.path=device`,
`component=device` and `environment`, besides `service.name=device-controller`. Through the collector they are meant for the Azure Monitor workspace
(`modules/device-metrics`); no Pi has been seen sending them yet.

| Metric                                       | Unit        | Per                                                        | Attributes                                                                                                                               |
| -------------------------------------------- | ----------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `meatgeek.controller.http.requests`          | `{request}` | HTTP request served, a 500 from a recovered panic included | `device.id`, `route` (`/api/robots/MeatGeekBot/commands/get_status`, `…/get_temps`, or `other`), `status_class` (`2xx`, `4xx`, `5xx`, …) |
| `meatgeek.controller.http.duration_ms`       | ms          | the same                                                   | the same                                                                                                                                 |
| `meatgeek.controller.probe.reads`            | `{read}`    | ADC read of one Port (every 10 ms per Port)                | `device.id`, `port` (0 Smoker, 1–4 Food), `outcome` (`ok` or `error`); probe read errors per Port are `outcome="error"`                  |
| `meatgeek.controller.probe.read_duration_ms` | ms          | the same                                                   | the same; buckets from 0.05 to 100 ms                                                                                                    |

The Device's logs are in journald on the Pi: `journalctl -u meatgeek-pusher` and `journalctl -u meatgeek-controller`.
The collector reads only those two units and sends their lines as logs; `journalctl -u meatgeek-otelcol` shows the
collector's own. See [the device runbook](../devices/runbook.md).

Both services write one JSON object per line, with the same keys: `time` (RFC 3339), `level` (`debug`, `info`,
`warning`, `error`), `msg`, an error (when the line has one) under `error`, then the line's fields. A line written inside a span also has `trace_id` and `span_id`
(32 and 16 lowercase hex), the ids of that span, so it joins its trace: the line is the log record's body, and those
two fields match the span's trace id and span id. Which lines are inside a span:

- data-pusher: a failed poll (`Poll failed`, inside `collector.poll`), every line the Reading outbox's `Add` writes for a Reading
  (`out_of_range` and the drop errors, inside `reading.enqueue`), a refused publish (`publisher: PublishTelemetry
failed, will retry`, inside `publisher.publish`) and the IoT Hub client's lines under it: `iothub: publish failed,
retrying once`, and `iothub: hub assigned` and `iothub: connected` when that publish finds the hub or connects.
  The same two lines from the connection loop, and the lines from the twin and startup, are outside any span and
  have neither field.
- device-controller: `deviceapi: request` and `deviceapi: recovered panic`, inside `device-controller <method>
<path>`. gobot runs a command with no request context, so the two `marshal failed` lines from `get_status` and
  `get_temps` (which cannot happen: `Temps` encodes NaN as null) have neither field; nor have the hardware loop's
  `probe window` and `ADC read failed` lines, which no span covers.

## Lock-screen activity: refused APNs channel calls (#329)

Each cook's lock-screen activity is fed through one APNs broadcast channel (`apps/api/src/functions/cooks/lock-screen/cook-activity.ts`). The API makes three channel calls: `create` (at `startCook`, on the first reading of a cook that has none, and at the 8-hour restart), `broadcast` (each update and the end), and `delete` (after the end). When Apple refuses one, or it gets no answer, the API logs one warning that starts with `activity channel call failed`:

```
activity channel call failed op=create cookId=<cook id> status=400 reason=BroadcastFeatureNotEnabled
```

`status` is Apple's HTTP status, or `none` when there was no answer. `reason` is Apple's `reason` word when Apple answered (`none` if Apple gave none, `no-channel-id` for a create Apple accepted without a channel id). When there was no answer: `apns_unreachable` when the connection failed or Apple did not answer within 10 seconds, the error's code word (such as `ECONNRESET`) for another error that has one, and `error` for anything else, such as a provider token that could not be signed (check `GET /api/health/apns` and the signing key in Key Vault). The warning never carries a provider token, a signing key, a phone token or a channel id. Nothing else changes: the cook still starts, and a failed update is due again with the next reading.

Query in App Insights (Logs):

```kusto
traces
| where timestamp > ago(1d)
| where message startswith "activity channel call failed"
| parse message with "activity channel call failed op=" op " cookId=" cookId " status=" status " reason=" reason
| summarize calls = count(), cooks = dcount(cookId), lastSeen = max(timestamp) by op, status, reason
| order by calls desc
```

What the common reasons mean:

- **`BroadcastFeatureNotEnabled`** (400, on `create`): the App ID has no Broadcast capability yet. In the Apple Developer portal, open Certificates, Identifiers & Profiles → Identifiers → `com.meatgeek.ios`, turn on Push Notifications → Broadcast, and save. It can take a while to reach APNs; the next cook start or reading tries again. Seen on dev on 2026-11-28.
- **`ExpiredChannel`, `BadChannelId`, or a 410** (on `broadcast`): the channel is gone. The API forgets it and the next reading makes a new one.
- **`InvalidProviderToken`, `ExpiredProviderToken`** (403): the signing key or its key id or team id is wrong; check `GET /api/health/apns` (`apps/api/src/functions/health/apns-health.ts`).
- **`TooManyRequests`** (429): too many channel calls; Apple limits how many channels an app may hold.
- **`apns_unreachable` on every `delete`**, while creates and broadcasts work: before #510 the API's HTTP/2 transport wrote an empty body after Node had already ended the `DELETE` request with its headers. The write failed locally ("write after end") and was reported as `apns_unreachable`, but no delete reached Apple. Seen on dev on 2026-12-01.

## Lock-screen activity: every channel call (#510)

The warnings above show only failures. Every channel call, answered or not, is also one info line starting `activity channel call op=`:

```
activity channel call op=create cookId=<cook id> status=201 channel=created
activity channel call op=broadcast cookId=<cook id> status=200 event=update priority=5 apnsId=<Apple's apns-id>
activity channel call op=broadcast cookId=<cook id> status=200 event=end priority=10 apnsId=<Apple's apns-id>
activity channel call op=delete cookId=<cook id> status=204
```

`status` is `none` when Apple did not answer (the warning then gives the reason). `channel=none` is a create that made no channel. `event=update` at `priority=5` is the minute update; at `priority=10`, a target reached since the last one. `event=end` is the stop's end, or the 8-hour restart's end of the old activity. `apnsId` is Apple's `apns-id` for that push (`none` if Apple sent none), to quote to Apple or match in the phone's Console. The line never carries a channel id, a token or a key.

A due update that fails before any channel call is one warning, `activity update failed cookId=<cook id> step=<unit|write> reason=<code>` from the reading stream (the device's unit could not be read, or the cook write after the send failed), or `activity update failed cookId=<cook id> reason=<APNS_..._missing>` when an APNs setting is missing. An update that is not due yet (the last accepted one is under a minute old) logs nothing. Since #829, a start's `create`, its #334 `delete` and the stop's end each log one warning when an APNs setting is missing, `activity channel call failed op=<create|delete|broadcast> cookId=<cook id> status=none reason=<APNS_..._missing>`, with no `activity channel call op=` line, because no call was made.

Did a cook's minute updates go out, and what did Apple answer:

```kusto
traces
| where timestamp > ago(1h)
| where message startswith "activity channel call op=" or message startswith "activity update failed"
| where message has "cookId=<cook id>"
| project timestamp, message
| order by timestamp asc
```

About one `op=broadcast … status=200 event=update` a minute while readings arrive means the server sends and Apple accepts; if the lock screen still does not move, the phone's activity is not subscribed to that channel (it was started without it, or on an earlier one). No broadcast lines at all, with readings arriving, means the server is not sending: look for `activity update failed` and for the cook's `liveActivityChannelId`. Info traces are sampled with the rest of App Insights' telemetry (`host.json`), so under load a minute may be missing from the query without being missing from Apple.

## iOS crashes and hangs (Sentry)

The iOS app sends crashes, app hangs and watchdog terminations to Sentry (#223): one organization for every app, the
project `meatgeek-ios`, on the free Developer plan. It is on only in a build from a Mac holding the gitignored
`apps/ios/Config/Sentry.local.xcconfig` (the DSN and the organization and project slugs); CI's builds and every test
run have Sentry off. Sentry sends no traces, no `sentry-trace` or `baggage` header and no session replay, screenshots,
view hierarchy or PII: OpenTelemetry stays the app's tracing (above).

Each API call the app makes adds a breadcrumb (category `api`) with its method, path, status (or `no answer`) and
`trace_id`, the W3C trace id its `traceparent` carried. To find a crashed session's calls in App Insights, take a
breadcrumb's `trace_id` and query `requests | where operation_Id == "<trace_id>"` in `meatgeek-v2-dev-appinsights`.

The `MeatGeekWidgets` extension (the lock-screen activity) sends its crashes to the same project (#845). It makes the
same decision as the app (a DSN, and not a test) when WidgetKit first builds its widget bundle, once per process; it
sees only its own environment, not the app's, so a live-proof or verify run of a build with the DSN starts Sentry in
the extension while the app's stays off (UI tests use fake activities and never start the extension). Its
events carry the app's release (`com.meatgeek.ios@<version>+<build>`) and the tag `process: widgets` (the app's carry
`process: app`); search `process:widgets` in `meatgeek-ios` to see only the extension's. It reports crashes only:
Sentry turns app hang tracking off in widgets (its hangs are misreported there), and watchdog termination tracking is
off because an extension has no app lifecycle to infer one from.

The build uploads the app's dSYMs with the `sentry` CLI (token in `~/.sentryclirc`), so a report's frames show the
function, file and line; the widget extension's dSYM is in the same folder and goes in the same upload.

Two deliberate tests, both in Debug builds only (Release builds compile neither):

- **The app's crash test.** Launch with `-MeatGeekCrashTest`: one API call, then a crash in `meatGeekCrashTest()`.
- **The widget extension's test event.** A widget gets no launch arguments, so a build setting asks for it: add
  `MEATGEEK_WIDGETS_SENTRY_TEST_EVENT = YES` to `apps/ios/Config/Sentry.local.xcconfig` and build. Each time the
  extension's process starts (the lock-screen activity appears), it sends one message event, "MeatGeek widgets test
  event", whose stack trace shows `meatGeekWidgetsTestEvent()` in `WidgetsCrashReports.swift`. Remove the line after.

Setup and both tests step by step: [iOS app: Crash and hang reports](../../apps/ios/README.md#crash-and-hang-reports-sentry).

## The MeatGeek health workbook

One workbook, **MeatGeek health**, shows how MeatGeek is doing on one page (#600). Open it in the portal: Monitor →
Workbooks, or the resource group `meatgeek-v2-dev-rg` → `MeatGeek health`. Terraform manages it in
`apps/infrastructure/modules/monitoring/workbook.tf`; its queries are written there, and a change made in the portal
is overwritten on the next apply. One time range (default 24 hours) applies to every panel.

| Section                 | Panels                                                                                                                                                                                                                                                                                                                                                                                                           | Reads                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| User-journey objectives | each of the [five objectives](#user-journey-objectives-severity-2), its threshold in the title: Reading to screen (web, or the API's push lag without browser RUM; iOS), API success per route, Sign-in success (web; iOS), Lock-screen Activity updates (minutes with a Cook's Readings, and those with no accepted update), Device Quiet (`silent=` of the `deviceQuiet` line, or `deviceSilence` before #958) | the same tables and metrics as the alerts                          |
| RED per service         | API HTTP per route (requests, 5xx, 4xx, p50 and p95 duration); API triggers (`meatgeek.trigger.*`); [data-pusher](#data-pusher-metrics) (operations per second by outcome, p95 duration); [device-controller](#device-controller-red-metrics) (HTTP requests per second, p95 duration, probe read errors per Port)                                                                                               | App Insights; the Azure Monitor workspace in PromQL for the Device |
| Devices                 | per Device id: the last Reading the API received (`broadcastTemperature reading`), the outbound queue's depth and oldest age, collector health (how many of data-pusher's once-a-minute exports its collector delivered in each 15 minutes: 15 when healthy, fewer or a gap when the collector, its certificate or the network is down), the IoT Hub connection                                                  | App Insights; the Azure Monitor workspace                          |

A panel whose data is not in the environment is left out: without browser RUM (`browser_rum_enabled`) the web panels,
without the Azure Monitor workspace (`device_metrics_enabled`) the iOS, data-pusher, device-controller, queue,
collector and IoT Hub connection panels. The Prometheus panels need **Monitoring Data Reader** on `<prefix>-amw` for whoever opens the
workbook (reading the workspace is a data-plane action, which Owner and Contributor do not include); without it those
panels cannot load. The KQL panels need only read access to App Insights and the Log Analytics workspace.

## Live alerts: what each one means and what to do

These are the alerts live in dev today. All of them except the subscription budget are Terraform-managed in `apps/infrastructure/modules/monitoring/main.tf`; the subscription budget is created by an operator script, see [Budgets](#budgets). Every alert emails the action group `<prefix>-alerts` (in dev, `meatgeek-v2-dev-alerts`), except the resource-group budget, which emails the same address (`admin_email`) directly. The conditions below are copied from `main.tf`.

**Proof of the email route (#847):** every rule emails through the one action group, `meatgeek-v2-dev-alerts`. On 2026-12-09, two `logalertv2` test notifications sent through it (about 15:21Z and 15:25Z) reached the receiver, and so did the real `sign-in-success` alert email of 15:35Z; the owner confirmed all three.

| Alert (`<prefix>-…`)                                             | Terraform resource                                                                                                                  | Kind                                                                         | Severity |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------- |
| `function-failure-rate`                                          | `azurerm_monitor_metric_alert.function_failure_rate`                                                                                | metric, App Insights                                                         | 2        |
| `cosmos-429-rate`                                                | `azurerm_monitor_metric_alert.cosmos_429_rate`                                                                                      | metric, Cosmos DB                                                            | 2        |
| `signalr-connection-failure-rate`                                | `azurerm_monitor_metric_alert.signalr_connection_failure_rate`                                                                      | metric, SignalR                                                              | 2        |
| `ingestion-cap-reached`                                          | `azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_cap_reached`                                                              | log search, workspace                                                        | 1        |
| `ingestion-near-cap`                                             | `azurerm_monitor_scheduled_query_rules_alert_v2.ingestion_near_cap`                                                                 | log search, workspace                                                        | 2        |
| `device-silent-during-cook`                                      | `azurerm_monitor_scheduled_query_rules_alert_v2.device_silent_during_cook`                                                          | log search, workspace                                                        | 2        |
| `api-success`                                                    | `azurerm_monitor_scheduled_query_rules_alert_v2.api_success`                                                                        | log search, App Insights                                                     | 2        |
| `lock-screen-activity-updates`                                   | `azurerm_monitor_scheduled_query_rules_alert_v2.lock_screen_activity_updates`                                                       | log search, App Insights                                                     | 2        |
| `reading-to-screen`                                              | `azurerm_monitor_scheduled_query_rules_alert_v2.reading_to_screen`                                                                  | log search, App Insights (`<prefix>-web-rum`; the API's without browser RUM) | 2        |
| `sign-in-success`                                                | `azurerm_monitor_scheduled_query_rules_alert_v2.sign_in_success` (only with `browser_rum_enabled`)                                  | log search, App Insights `<prefix>-web-rum`                                  | 2        |
| `ios-rum` (rules `ios-sign-in-success`, `ios-reading-to-screen`) | `azurerm_monitor_alert_prometheus_rule_group.ios_rum` (only with `device_metrics_enabled`)                                          | Prometheus rule group, Azure Monitor workspace `<prefix>-amw`                | 2        |
| `role-assignment-write`                                          | `azurerm_monitor_activity_log_alert.role_assignment_write`                                                                          | activity log                                                                 | —        |
| `user-assigned-identity-write`                                   | `azurerm_monitor_activity_log_alert.user_assigned_identity_write`                                                                   | activity log                                                                 | —        |
| `cosmos-sql-role-assignment-write`                               | `azurerm_monitor_activity_log_alert.cosmos_sql_role_assignment_write`                                                               | activity log                                                                 | —        |
| `budget`                                                         | `azurerm_consumption_budget_resource_group.main`                                                                                    | budget, resource group                                                       | —        |
| `credit-budget`                                                  | none: `scripts/subscription-spend-alert.sh` creates it (`credit_budget` has `count = 0` while `manage_subscription_budget = false`) | budget, subscription                                                         | —        |

### `cosmos-429-rate` (severity 2)

- **Condition:** Cosmos `TotalRequests` with `StatusCode` = `429`, `Count` > `50` over a 15-minute window (`PT15M`), checked every 5 minutes (`PT5M`).
- **Means:** throttling is sustained, beyond the brief bursts a deploy's live acceptance suite causes, which the SDK retries. Dev runs on the Cosmos free tier with a 1,000 RU/s shared offer (#844), and single 429s there are normal: a one-second burst can still pass it.
- **Do:** check `NormalizedRUConsumption`, and the 429s split by collection and operation (`TotalRequests` split by `CollectionName` and `OperationType`, filtered to `StatusCode` 429). Check `function-failure-rate` for requests that failed after retries. Find the caller that is hot. Do not raise dev throughput: its offer is already the whole free-tier grant and the account cap.
- **Tuning evidence (HAR-155):** over 2026-11-16 to 2026-11-23, the old rule (any 429 in 5 minutes) would have fired 59 times and the new rule 0 times. The worst 15-minute window had 6 throttles.
- **Proof (#847):** the old rule (any 429 in 5 minutes) fired 59 times between 2026-11-19 and 2026-11-23, on dev's real throttles, so the metric, the rule and its email work. The current threshold (> 50 in 15 minutes) has not fired on dev.

### `function-failure-rate` (severity 2)

- **Condition:** App Insights `requests/failed`, `Count` > `5` over a 5-minute window (`PT5M`), checked every minute (`PT1M`).
- **Means:** the API is failing requests (5xx, or 4xx that App Insights counts as failed).
- **Do:** App Insights → Failures, grouped by operation name and result code. Check whether a deploy was running at the time: `gh run list --workflow "Deploy Dev App"`.
- **Proof (#847):** real failures. It fired at 2026-11-20T03:53Z and resolved at 04:00Z: 90 failed requests in 5 minutes against a threshold of 5. They were `broadcastTemperature` invocations failing with `HttpRequestException` from the SignalR output.

### `signalr-connection-failure-rate` (severity 2)

- **Condition:** SignalR `SystemErrors` (a percentage), `Maximum` > `5` over a 5-minute window (`PT5M`), checked every minute (`PT1M`).
- **Means:** the SignalR service itself is erroring, so live updates to the web app stop.
- **Do:** check the SignalR resource's Resource health, and its `allLogs` diagnostic logs in the Log Analytics workspace.
- **Proof (#847):** it cannot be triggered from outside the service: `SystemErrors` is a metric of the SignalR service's own errors, and no client action raises it. What is shown: the rule is enabled and evaluates every minute (`Maximum > 5` over 5 minutes), and over the 30 days to 2026-12-09 `SystemErrors` was 0 on every day while 1,800 connections opened. It has never fired, so its firing and its email are not shown on this rule; the email route is the same action group as every other rule's.

### `ingestion-cap-reached` (severity 1)

- **Condition:** log search alert on the workspace. Query `_LogOperation | where Detail contains "OverQuota"`, row count > `0` over a 30-minute window (`PT30M`), evaluated every 15 minutes (`PT15M`). Stateless (it does not auto-resolve), and its actions are muted for 1 hour (`PT1H`) after it fires.
- **Means:** the workspace hit its daily ingestion cap (`ingestion_cap_gb`, 2 GB in dev) and Azure has stopped storing billable data: App Insights telemetry, Function App logs and diagnostic logs. Data sent while capped is lost, not delayed.
- **Why a log query still works after the cap:** the cap stops billable data only. The `Operation` table behind `_LogOperation` is free of ingestion charges ([Excluded tables](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/cost-logs)), so the cap row is still ingested after the cap. Microsoft documents this query as its cap alert ([daily cap](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/daily-cap)).
- **Do:** find the table that grew, `Usage | where TimeGenerated > ago(1d) | where IsBillable | summarize MB=sum(Quantity) by DataType | order by MB desc`, then fix the source. Raising the cap costs money and is the owner's decision. Raising it does bring ingestion back before the daily reset, but not at once (HAR-180): the cap went from 0.1 GB back to 2 GB at 2026-11-25T11:19:56Z, `_LogOperation` logged "Data collection started due to quota increased" in the same second, and the first billable row arrived at 12:03:50Z, 43 min 55 s later. All nine billable tables were back by 12:09:40Z. Nothing is logged when data actually resumes, so a gap under an hour after raising the cap is not a failure. Without a cap change, ingestion resumes at the workspace's daily reset (02:00 UTC in dev).
- **Proof (HAR-179):** with the dev cap temporarily at 0.1 GB, the cap row arrived at 2026-11-25T09:43:35Z (Category `Ingestion`, Level `Warning`, Detail `Data collection stopped due to daily limit of free data reached. Ingestion status = OverQuota`). All billable ingestion stopped by 09:45:41Z. The alert fired at 09:56:40Z, 13 minutes after the row.
- **Cost:** $0.50 per rule per month, $1.00 for this rule and `ingestion-near-cap` together (Azure Retail Prices API, westus2, meter "Alerts System Log Monitored at 15 Minute Frequency").

### `ingestion-near-cap` (severity 2)

- **Condition:** log search alert on the workspace. Billable `Usage` (`IsBillable`), sum of `Quantity` in MB over a trailing 24 hours (`P1D`), evaluated every hour (`PT1H`), > `ingestion_cap_gb × 1000 × ingestion_warning_percent / 100`, which is `1600` MB in dev (80% of 2 GB).
- **Means:** billable ingestion is heading for the cap. The window is a trailing 24 hours because the cap's day starts at a reset hour Azure picks per workspace (02:00 UTC in dev, from `workspaceCapping.quotaNextResetTime`), and Terraform cannot set it. A normal dev day is about 360 MB billable (18% of the cap), since a step-up on 2026-11-23.
- **Do:** run the same `Usage` query as for `ingestion-cap-reached` to find the table that grew, and fix the source before the cap stops ingestion.
- **Proof (HAR-179):** with the dev cap temporarily at 0.1 GB, it fired at 2026-11-25T03:29:23Z (349 MB > 80 MB).

### `device-silent-during-cook`: Device quiet during a Cook (severity 2)

Its display name is "Device quiet during a Cook" ([GLOSSARY.md](../../GLOSSARY.md)'s **Device Quiet**, #958). It is the operator's 10-minute alert, not the Owner's **Device Silent** Alarm (2 minutes, with the claim bound). Its resource name keeps `device-silent`, because a new name would replace the alert.

- **Quiet means:** the device holds a cook whose status is `active` and its newest Reading is 10 or more minutes old, or it has none (#427). The IoT Hub twin is not read. A device that stays connected while sending no Readings (the pusher runs, the probe board or collector is stuck) is quiet; a disconnected device whose newest Reading is under 10 minutes old is a blip the pusher reconnects from (its queue sends what it buffered) and is not. A device that is off between cooks holds no active cook, so it is never counted.
- **Signal:** each device's newest Reading in the `temperatures` container, from the query `GET /devices/{id}/temperatures/current` uses (`getLatestReading` in `apps/api/src/shared/cosmos/temperatures-repository.ts`: newest `iothub-enqueuedtime` first, one single-partition query per device), but without that route's claim-time bound, so a Reading from before the device's current claim counts. Its age is measured from the Reading's `timestamp`: the device clock, or the hub's enqueued time when the body carries none. The API timer `deviceQuiet` (`apps/api/src/functions/devices/device-quiet.ts`) runs every 5 minutes, lists the active cooks' devices from Cosmos (one cross-partition query) and logs one line to `FunctionAppLogs`: the counts, then the ids of the silent devices (#345), for example `deviceQuiet activeCooks=2 silent=1 reporting=1 unknown=0 silentDevices=meatgeek-dev-simulated-smoker`. `silentDevices=` is empty when none is silent. It names no reporting device, and no cook or user id. The alert reads only `silent=`; the ids tell whoever gets the email which device to check (a test device's leftover cook, or the Pi).
- **Condition:** log search alert on the workspace. Query `FunctionAppLogs | where Message startswith "deviceQuiet "` (`"deviceSilence "` before #958; the health workbook's tile reads both), the largest `silent=` in a 10-minute window (`PT10M`, two timer lines), evaluated every 5 minutes (`PT5M`), > `0`. Stateful (auto-mitigation on): one email when it fires, one when it resolves.
- **Means:** a cook is running and its device has stopped sending readings: the Pi lost power or network, the pusher stopped, or the probe board or collector is stuck while the pusher stays connected. The alert fires about 15 to 25 minutes after the last Reading: 10 minutes before the device counts as silent, up to 5 more for the next timer line, then the next evaluation and the `FunctionAppLogs` ingestion delay.
- **Do:** open the app (or `GET /devices`) to see whether the device is connected. If it is disconnected, check the Pi's power and network, then `sudo systemctl status meatgeek-pusher` on it. If it is connected, the pusher runs but sends nothing: check the probe board and the pusher's journal (`journalctl -u meatgeek-pusher`). If the cook is over and the Pi was switched off, stop the cook in the app; the alert resolves once the `silent=1` lines have left the 10-minute window and Azure's later evaluations see no breach, so allow up to about 30 minutes. A forgotten active cook on a Pi that is off keeps this alert fired until the cook is stopped. If the line shows `unknown=` above 0, the API could not read those devices' Readings from Cosmos; they are not counted as silent.
- **Blind spots:** the alert reads only lines that exist. If the timer stops running, or every run fails (`deviceQuiet failed: active cooks not listed` in `FunctionAppLogs`), or the Readings can't be read (`unknown=`), there is no `silent=` above 0 and a fired alert resolves. Nothing alerts on a missing line today; the `storageHeartbeat` line is the check that the timers run.
- **Assumes a set device clock:** a Reading's age comes from its `timestamp`, which the device stamps when its body carries one. A device clock 10 or more minutes behind makes a device that is sending count as silent; one ahead delays the alarm by as much. While the pusher drains a queue it buffered through a long drop, the newest Reading the hub enqueued can carry an old `timestamp`, so a run in that window can count the device as silent once.
- **Why not the IoT Hub `Connections` log:** it has every disconnect, but a Pi switched off after a cook disconnects the same way, and the workspace cannot tell which devices have a cook running.
- **Proof (#847):** it fired on real Cooks with no Readings 10 times between 2026-11-29 and 2026-12-08. The latest fired at 2026-12-08T14:56Z and resolved at 15:12Z, for a simulator Cook on `meatgeek-dev-verify` with no device sending.

### User-journey objectives (severity 2)

Alerts on what a User sees, not on internal errors ([#433](https://github.com/stevebargelt/meatgeekv2/issues/433)
decision 10, #598, #599). Each, except `ios-rum` below, is a log search rule on Application Insights, in its classic tables, evaluated every 5
minutes over 30 minutes (sign-in success: 1 hour), stateful (one email when the objective breaks, one when it holds
again). Sign-in success and Reading to screen read the web app's RUM (`<prefix>-web-rum`) where `browser_rum_enabled`
is true (dev). The iOS app's `sign_in_success` and `reading_to_screen_ms` go to the Azure Monitor workspace, which a
log search rule cannot read, so the same two objectives for iOS are Prometheus rules there
([`ios-rum`](#ios-rum-severity-2)).

#### `api-success` (severity 2)

- **Condition:** per route (`operation_Name`, the alert's `Route` dimension), HTTP `requests` (rows with a `url`) that succeeded (result code 200–399) over all of them except 4xx, < `99`% over 30 minutes. Every 4xx the contract declares (400, 401, 403, 404, 409, 422) is the User's, so it counts neither way; a 5xx or a request with no numeric code is a failure. A route with no requests is not judged. So a misconfiguration that answers 401 (or any 4xx) to everyone is not seen by this alert.
- **Do:** App Insights → Failures, filtered to the route the alert names, grouped by result code; check `function-failure-rate` and whether a deploy was running (`gh run list --workflow "Deploy Dev App"`).
- **Proof (#847):** a real incident. It fired at 2026-12-07T01:05Z and resolved at 03:06Z, during the IoT Hub `504000` stall: twin reads hung, so Start and Stop answered 503.

#### `lock-screen-activity-updates` (severity 2)

- **Condition:** a minute, 5 to 20 minutes old, with a `recordTargetsReached` line whose `cooks=` is above 0 (Readings counted for an Active Cook), and no `meatgeek.apns.pushes` count with `delivery=broadcast`, `push_type=liveactivity`, `outcome=accepted` from the minute before it to 3 minutes after (2 minutes, plus up to a minute before the exporter sends the count). Fires on one such minute. Fleet-wide: neither the line nor the counter names a Cook, so with two Cooks running, an accepted update for one covers a miss on the other; and a gap of up to about 4 minutes between updates is not seen, only updates that stop.
- **Do:** run the cook's query in [every channel call](#lock-screen-activity-every-channel-call-510) for the cook that was running: an `activity channel call failed` warning gives Apple's reason ([refused calls](#lock-screen-activity-refused-apns-channel-calls-329) says what each means), and `activity update failed` means the update failed before reaching Apple; check `GET /api/health/apns`. The `traces` it reads are sampled like the rest of App Insights, so a missing line can hide a minute; it can never invent one.
- **Proof (#847):** a deliberate break on 2026-12-09. A Cook ran on `meatgeek-dev-verify` (simdevice), and Apple accepted its broadcasts. At 18:19:43Z dev's `APNS_KEY_ID` was set wrong, and all 72 broadcasts from then until the fix were rejected. The alert fired at 18:26:42Z, 7 minutes after the break. The key was restored at 18:28:08Z, and broadcasts were accepted again from 18:30Z. The alert resolved at 18:57:45Z, once the missed minutes had left its window.

#### `reading-to-screen` (severity 2)

- **Condition, with browser RUM (dev):** of the web app's `reading_to_screen_ms` rows in `<prefix>-web-rum` over 30 minutes (one per pushed Reading the live panel shows: the Device's timestamp to on screen), the share at or under 10 000 ms is < `95`%. A negative value (the Device's clock ahead of the browser's) counts as on time. No open live panel, no rows, no judgement.
- **Condition, without browser RUM (prod):** of the `meatgeek.reading.push_lag_ms` measurements in 30 minutes (the API's push to the Owner), the share not marked `late: true` (over 10 s) is < `95`%. The exporter sends no percentiles, so `broadcastTemperature` marks each late lag and the rule counts them.
- **Do:** in `<prefix>-web-rum`, `customMetrics | where name == "reading_to_screen_ms" | summarize count(), percentile(value, 95) by bin(timestamp, 5m)` shows when it went late. If the API's `push_lag_ms` is low over the same time, the delay is after the push: SignalR (`signalr-connection-failure-rate`) or the browser. Otherwise split the lag with the [latency query](../devices/runbook.md#measuring-latency): a high `hub_lag_ms` is the Device or its network (or a Pi sending Readings it buffered while offline, or a wrong Pi clock), a low `hub_lag_ms` with a high `push_lag_ms` is the API's IoT Hub receiver (look at `meatgeek.trigger.duration_ms` for `broadcastTemperature`).
- **Proof (#847):** it fired 29 times between 2026-12-02 and 2026-12-07, on test replay bursts (Readings replayed late), not on a User's latency. This shows the rule and its email work.

#### `sign-in-success` (severity 2)

- **Condition:** of the web app's `sign_in_success` rows in `<prefix>-web-rum` over 1 hour (one per interactive sign-in: 1 for success, 0 for failure; silent renewals and a second redirect while one is under way are not counted, see `apps/web/src/auth/msal.ts`), the sum over the count is < `95`%. A User's own cancel (MSAL's `user_cancelled`) is left out, as `api-success` leaves out the 4xx a User caused. No sign-in in the hour, no judgement. Only where `browser_rum_enabled` is true.
- **Do:** in `<prefix>-web-rum`, `customEvents | where name == "sign_in" and tostring(customDimensions.outcome) == "failure" | summarize count() by tostring(customDimensions.errorCode)` names MSAL's error. Then Entra's sign-in logs for the web app's registration, and the web build's `config.json` (client id, authority, redirect URI).
- **Proof:** the query, shown going red on dev's own rows (#599 review): over a day of `meatgeek-v2-dev-web-rum` it returned `Attempts 14, Succeeded 14, SuccessPercent 100`; with one of those rows' `valueSum` set to 0 it returned `14, 13, 92.86`, under the threshold. Then on a real failure (#847), on 2026-12-09: at 15:28Z three web sign-ins were answered with Entra's `access_denied`, and web RUM recorded three `sign_in_success` = 0 with `errorCode=access_denied`. The alert fired at 15:35:27Z and resolved at 16:46:27Z, once the failures had left the 1-hour window.

#### `ios-rum` (severity 2)

A Prometheus rule group on the Azure Monitor workspace `<prefix>-amw`, evaluated every 5 minutes. A rule fires when its
condition holds for 5 minutes (`for` = `PT5M`, two evaluations in a row; Azure refuses less than 1 minute) and resolves
itself 10 minutes after its condition stops holding. Only where `device_metrics_enabled` is true (dev): the workspace
exists only there. The iOS app records both metrics as OTLP explicit histograms and exports them every 30 s with delta
temporality (`OpenTelemetryAppMetrics.swift`); the API forwards them. Azure stores such a histogram under its base name
(no `_count`, `_sum` or `_bucket` series) and reads it with `histogram_count`, `histogram_sum` and `histogram_quantile`;
delta samples are summed over the window (`sum_over_time`), not `rate()`.

- **Condition, `ios-sign-in-success`:** `100 * sum(histogram_sum(sum_over_time({"sign_in_success"}[1h]))) / sum(histogram_count(sum_over_time({"sign_in_success"}[1h]))) < 95`: the 1s over all interactive sign-ins in the hour. A cancel records nothing, so it is not counted. No sign-in in the hour, no result, no judgement.
- **Condition, `ios-reading-to-screen`:** `histogram_quantile(0.95, sum by (le) (sum_over_time({"reading_to_screen_ms"}[30m]))) > 10000`. 10 000 ms is one of the app's buckets, so the 95th percentile is over it exactly when under 95% of the Readings the live panel showed were on screen within 10 s.
- **Do:** sign-in: the app records no span for a sign-in, so Entra's sign-in logs for the iOS app's registration name the error, and the app shows it after "Sign-in failed.". Reading to screen: as for `reading-to-screen` above, with the phone in place of the browser.
- **Proof, `ios-reading-to-screen` (#847):** it fired at 2026-12-05T22:06Z and resolved at 22:41Z: `histogram_quantile(0.95, …reading_to_screen_ms…)` evaluated to 18 000 ms against the threshold of 10 000. This also shows that Azure's Prometheus rules evaluate `histogram_quantile` over `sum_over_time` on the app's delta histograms, so the functions above do read them.
- **Proof, `ios-sign-in-success` (#847):** it evaluates on real iOS data: in the 7 days to 2026-12-09, 5 hours had sign-ins, all at 100%. Not yet shown red: that needs an iOS sign-in that Entra refuses. The steps: in the iOS app signed in to dev, make Entra answer one interactive sign-in with an error (for example `access_denied`), so `sign_in_success` records 0; within about 15 minutes the email arrives; the resolved email follows once the failure has left the 1-hour window.

### `role-assignment-write`, `user-assigned-identity-write`, `cosmos-sql-role-assignment-write` (activity log)

- **Condition:** an `Administrative` activity-log event in the workload resource group for, respectively, `Microsoft.Authorization/roleAssignments/write`, `Microsoft.ManagedIdentity/userAssignedIdentities/write`, and `Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments/write`.
- **Means:** an RBAC role assignment, a user-assigned identity, or a Cosmos data-plane role assignment was written in the resource group. These are expected when a Terraform apply adds one, and when the owner grants one by hand.
- **Do:** match the event's caller and time to an `Apply Dev Infrastructure` run (`gh run list --workflow "Apply Dev Infrastructure"`) or to a known manual grant. Anything else is out-of-band persistence; see the MG-23 context in [CI/CD — Dev infrastructure (MG-23)](../development/ci-cd.md#dev-infrastructure--automated-gitops-reconciliation-mg-23).

### Budgets

Two budgets, with different owners and scopes:

| Budget                                       | Scope                                           | Owner                                                                      | Amount                                                                  | Notifies                                                                                     |
| -------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `<prefix>-budget` (`meatgeek-v2-dev-budget`) | the dev resource group only                     | Terraform, `modules/monitoring/main.tf`                                    | `budget_limit`, 50 in dev                                               | `admin_email` directly, Actual > 80% and > 100%                                              |
| `meatgeek-v2-dev-credit-budget`              | the whole subscription, other projects included | operator, `apps/infrastructure/scripts/subscription-spend-alert.sh ensure` | `MONTHLY_CREDIT` (default 200: the "$200 Azure credit" in `dev.tfvars`) | the action group `meatgeek-v2-dev-alerts`, Actual > 50%, > 80%, > 100% and Forecasted > 100% |

The subscription budget is the one that sees the credit run out. The credit is shared by everything in the subscription, so the resource-group budget cannot. Terraform does not own it: `manage_subscription_budget = false`, because the CI apply identity is scoped to `meatgeek-v2-dev-rg`. Its notifications go only to the action group, whose email `ingestion-cap-reached` proved (HAR-179), so there is one delivery path. A budget triggering that action group is a different trigger from a scheduled-query alert; it counts as proven once the forced breach below has delivered and been recorded on #225's pull request. The action group emails `admin_email`; the email names the budget and the threshold.

Cost data reaches budgets several hours late, and Azure evaluates them a few times a day, so an Actual alert can arrive after the spend that triggered it. That is why the 50% and Forecasted 100% thresholds exist: they arrive while there is still credit left.

- **Set up or change:** run as a subscription Owner, after the dev stack is applied (the action group must exist):
  `MONTHLY_CREDIT=<credit> bash apps/infrastructure/scripts/subscription-spend-alert.sh ensure`. It creates or updates the budget (adopting the one Terraform used to own, same name, and keeping an existing budget's start date, which Azure will not change), reads it back, and exits 1 if Azure stored anything else, an email recipient left on an adopted budget included. Rerun it when the credit changes. Find the monthly credit in the portal under Cost Management → Credits, or on the subscription's Overview page.
- **Prove it fires:** `MONTHLY_CREDIT=1 bash apps/infrastructure/scripts/subscription-spend-alert.sh ensure` (any subscription that has spent more than 1 this month is over every threshold), wait for the email from the action group (it can take up to a day), record when it arrived, then rerun `ensure` with the real credit. To test the action group alone, without the budget, use Monitor → Alerts → Action groups → `meatgeek-v2-dev-alerts` → Test.
- **Check the subscription is still enabled:** `bash apps/infrastructure/scripts/subscription-spend-alert.sh check-state`. It asks ARM now (`GET /subscriptions/<id>`); `az account show` prints the state cached at `az login`, which still says `Enabled` after Azure disables the subscription. Exit 0 means `Enabled`; exit 3 means anything else (`Disabled`, `Warned`, `PastDue`, `Deleted`), and it prints the state and the spending limit.
- **Do, when the subscription budget fires:** Cost Management → Cost analysis at subscription scope, grouped by resource group, then by resource: the spend may be in another project's resource group. At 100%, or Forecasted 100%, the credit is about to run out; with a spending limit on, Azure disables the subscription when it does, and every API call then returns 403. Stop or delete what is spending, or remove the spending limit (the owner's decision: it moves the cost to the card on file).
- **Do, when the subscription is disabled (`check-state` exits 3):** with a spending limit, it stays disabled until the credit resets at the start of the next billing period, unless the owner removes the limit (portal: Subscriptions → the subscription → Remove spending limit). After it is re-enabled, rerun `check-state`.
- **Do, when the resource-group budget fires:** Cost Management → Cost analysis, cost by resource, in `meatgeek-v2-dev-rg`.

## Planned

[#433](https://github.com/stevebargelt/meatgeekv2/issues/433) specifies the rest and splits it into tickets. In
short, the pieces are built but no Device has been seen sending through them yet:

- Device traces, metrics and logs in Azure Monitor, through a collector on the Pi
  ([ADR 0022](../adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md)). In dev, `modules/native-otlp`
  already accepts traces and logs over OTLP (a DCE and a DCR into the workspace; the `otlp_traces_endpoint` and
  `otlp_logs_endpoint` outputs), and `modules/device-metrics` accepts metrics (below), from the device-telemetry app
  and the Function App only. Onboarding installs the collector on the Pi (#584), but no Pi has been seen sending to
  them yet. `apps/infrastructure/otel-collector/` holds the config of an
  earlier, Container App design that Terraform no longer deploys.

Already in dev, with nothing seen arriving yet: the metrics end of the Device path. `modules/device-metrics` (#582)
takes OTLP metrics at the `device_metrics_otlp_endpoint` output into the Azure Monitor workspace
`meatgeek-v2-dev-amw` (query with PromQL at `device_metrics_query_endpoint`). The Function App's identity and the
device-telemetry app (`device_telemetry_principal_object_id` in `dev.tfvars`) may write.
