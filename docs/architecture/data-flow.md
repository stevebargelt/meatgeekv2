# Data Flow Architecture

## Overview

MeatGeek V2 uses a **parallel processing architecture** where temperature telemetry follows two independent paths for optimal resilience, performance, and cost efficiency.

## High-Level Flow

The [`ingest`](https://stevebargelt.github.io/meatgeekv2/#/view/ingest/) and [`telemetry`](https://stevebargelt.github.io/meatgeekv2/#/view/telemetry/) views show this flow: IoT Hub routes each message both directly to Cosmos DB (storage) and to an Event Hub (real-time).

The real-time leg (Event Hub → Function → SignalR) is **on `main` since HAR-60**: `broadcastTemperature` in `apps/api` consumes the Event Hub and pushes each reading to the device owner's SignalR user (`userId`, HAR-81). Its live clients are the web app's live panel (HAR-71), the iOS app's live panel (HAR-167) and the acceptance proofs.

## Detailed Data Flow

### 1. Device Layer Processing

The [`edge`](https://stevebargelt.github.io/meatgeekv2/#/view/edge/) view shows the device layer: 5 RTD readings, averaged in the Device Controller, enriched with the cookId by the Data Pusher, sent to IoT Hub.

**Device Controller (Enhanced)**:

- Reads 5 RTD sensors every 10ms
- Maintains 100-sample averaging queues
- Writes a startup banner to the 20x4 LCD, then every 5 s rewrites it with the four probes, the Smoker Probe, and the time
- Provides HTTP API for Data Pusher

**Data Pusher Service (New)**:

- Polls Device Controller every 5 seconds
- **Maintains active cook session state**
- Enriches temperature data with cookId
- Sends enriched telemetry to IoT Hub

**Temperature Message Structure**:

```json
{
  "messageType": "temperature",
  "deviceId": "meatgeek3",
  "cookId": "cook-abc123",
  "timestamp": "2025-01-26T10:05:00Z",
  "smokerTemp": 225.5,
  "food1Temp": 160.2,
  "food2Temp": 145.8,
  "food3Temp": null,
  "food4Temp": 200.1
}
```

### 2. IoT Hub Parallel Routing

IoT Hub routes each message to **two destinations simultaneously**:

#### **Route 1: Storage Path (Direct)**

```yaml
route_name: 'TemperatureStorage'
source: 'DeviceMessages'
condition: "messageType = 'temperature'"
endpoint_type: 'cosmosdb'
endpoint: 'meatgeek-temperatures'
```

**Benefits**:

- ✅ **Guaranteed storage** - IoT Hub handles retries automatically
- ✅ **No Function overhead** - Direct path, lowest latency
- ✅ **Cost efficient** - No Function execution costs for storage
- ✅ **Always available** - Even if Functions are down

#### **Route 2: Real-time Path (Event Hub)**

**On `main` since HAR-60.** The `eventhub-realtime-route` and the `temperature-data` Event Hub are defined in `apps/infrastructure/modules/iot-hub/main.tf`; the API's `broadcastTemperature` consumes them (see [§4](#4-real-time-path-details)).

```yaml
route_name: 'eventhub-realtime-route'
source: 'DeviceMessages'
condition: 'true'
endpoint_type: 'eventhub'
endpoint: 'eventhub-realtime' # -> temperature-data
```

**Benefits**:

- ✅ **Batch processing** - Function processes multiple messages
- ✅ **Lightweight** - No database operations in Function
- ✅ **Fast execution** - Only SignalR broadcasting
- ✅ **Scalable** - Event Hub handles high throughput

### 3. Storage Path Details

See the [`data`](https://stevebargelt.github.io/meatgeekv2/#/view/data/) view. IoT Hub's `cosmos-storage-route` writes into the `temperatures` container, partitioned on `/deviceId` with the value stamped from `{deviceid}`. Every reading expires 7 days after it is written, in a cook or not, as [ADR 0001](../adr/0001-readings-are-short-lived-charts-are-permanent.md) decides: the container's `default_ttl` is 604800 s in every environment (`readings_default_ttl_seconds` in the `cosmos-db` module). No reading carries its own `ttl`: the endpoint nests the device's message under `Body` (below), and Cosmos reads a per-item `ttl` only at the top level. Cosmos counts from the write (`_ts`), so a reading buffered offline and sent late expires 7 days after it arrives.

**Data Organization**: IoT Hub stores its message envelope, not the bare device payload. The endpoint stamps a top-level `deviceId` from the authenticated device id (`partition_key_template = "{deviceid}"`):

```json
{
  "id": "…",
  "deviceId": "meatgeek3",
  "iothub_name": "…",
  "Body": {
    "deviceId": "meatgeek3",
    "cookId": "cook-abc123",
    "timestamp": "2025-01-26T10:05:00Z",
    "smokerTemp": 225.5,
    "food1Temp": 160.2
    // ... all temperature readings, in the data-pusher wire shape
  },
  "Properties": { "messageId": "…", "correlation.id": "corr-xyz", "traceparent": "00-…" },
  "SystemProperties": {
    "iothub-connection-device-id": "meatgeek3",
    "iothub-content-type": "application/json",
    "iothub-content-encoding": "utf-8",
    "iothub-enqueuedtime": "2025-01-26T10:05:00.123Z"
  },
  "_ts": 1737876300
}
```

`Body` is a JSON object only because the data-pusher sets the content type `application/json` and content encoding `utf-8` system properties on every message (`$.ct` / `$.ce` in the MQTT topic, MG-68). Without both, IoT Hub stores `Body` as a base64 string and the API skips the document.

The dev simulated device (`meatgeek-dev-simulated-smoker`, sent by `simdevice` from the dev acceptance job through the data-pusher's own publish code) takes this same route, with the same payload and properties.

The API only reads this container. A reading's device is `SystemProperties["iothub-connection-device-id"]`, never `Body.deviceId`, because `Body` is whatever the device chose to send.

**Partitioning Strategy**:

- **Partition Key**: `/deviceId`
- **Benefits**: All readings for one device are co-located, and the partition value comes from the hub, not the device payload
- **Queries**: Per device, single-partition: the current reading is the newest by `iothub-enqueuedtime` (`GET /temperatures/current/{deviceId}`); history is one page per request ordered by `iothub-enqueuedtime`, paged by continuation token (no `COUNT`, no `OFFSET`), with an optional time window and `cookId` as a tag filter on `Body.cookId` (`GET /temperatures/history`)
- **Ownership**: Both routes first point-read the device in `devices`; a device the caller does not own, or that does not exist, is a 404

### 4. Real-time Path Details

**On `main` since HAR-60:** `broadcastTemperature`, an Event Hub trigger on `temperature-data` (consumer group `api-broadcast`, `cardinality: 'many'`, identity-based `IOTHUB_EVENTS` connection), sends each reading to its device's owner through the SignalR output binding on `temperatureHub`, addressed by `userId` (HAR-81). The web app's live panel receives it in production (HAR-71), and so does the iOS app's cook screen (HAR-167). No message goes to a SignalR group.

The [`telemetry`](https://stevebargelt.github.io/meatgeekv2/#/view/telemetry/) view shows this path, and [`watchCook`](https://stevebargelt.github.io/meatgeekv2/#/view/watchCook/) follows it into the browser and the iOS app.

**Measured live delay** (single dev samples): reading to browser, `METRIC web-push-ms 510` (run 44837747351, the `web-acceptance` job); tap on Start to a pushed reading in the iOS app in a simulator, `METRIC ios-push-ms 10918` (run 45429145737, the live iOS proof's `ios-acceptance` job, then in Deploy Dev App, now the daily `ios-live-proof.yml`; it includes starting the cook); send to an acceptance-proof client on a cold start, `METRIC signalr-delivery-ms 18424` (run 44673261258).

**What is sent** (`apps/api/src/functions/signalr/broadcast-temperature.ts`):

- One message per event: target `temperature`, `userId` = the `userId` stored on the device, one argument — the `TemperatureReading` plus `enqueuedTimeUtc` (the Event Hub enqueued time, ISO 8601).
- The owner is read once per distinct device per batch (a point read on `devices`, partition key = device id), so a change of owner takes effect at the next reading. A device with no stored owner is not pushed (`unowned`); a failed owner read drops that device's readings from the batch's push (`lookupFailed`). The readings are stored either way.
- The device is the hub-stamped `iothub-connection-device-id` system property, never `Body.deviceId`.
- The reading is `toTemperatureReading` of the event shaped as the stored IoT Hub document, so it equals what `GET /temperatures/current` returns for the same message.
- An event with no device id, a non-JSON body or no timestamp is skipped and counted, never thrown; each batch logs `broadcastTemperature sent=<n> skipped=<m> unowned=<u> lookupFailed=<f>`.
- `POST /negotiate` only mints a client token for the caller's `userId`; it reads no devices and manages no groups. Before HAR-81, readings went to `device-{deviceId}` groups that negotiate refilled on every call, one SignalR REST call per owned device, which tripped the Free_F1 service's throttling.

### 5. Chart read model

A cook's chart is never read from the raw readings. The `rollupTemperatures` Function, a Cosmos DB change-feed trigger on `temperatures` (identity-based, `startFromBeginning`, its checkpoints in the Terraform-owned `leases` container), folds each batch in memory into per-device, per-hour documents in `temperature-rollups` (partition `/deviceId`, id `<deviceId>:<yyyy-mm-ddThh>`, up to 60 minute slots of `{n, min, max, sum}` per Probe Line, no TTL so a chart outlives the readings), then does one etag read-merge-replace per document (a 412 re-reads and merges again).

`GET /cooks/{cookId}/chart` point-reads the cook, then runs one single-partition query over the hours the cook covers and returns at most 720 points. The chart of a 12-hour cook costs **6.19 RU** (`METRIC chart-ru-12h`, `volume-cook-chart.proof.ts`, budget 40), against about 400 RU to read its 8,640 raw readings.

The change feed is **at-least-once**: a batch written but not checkpointed (a host crash between the two) is folded again, which double-counts `n` and `sum` for those readings and skews one or a few minutes of one chart; `min` and `max` are unaffected. This is accepted: exact-once would need a write per reading. See `apps/api/src/shared/cosmos/temperature-rollups-repository.ts`.

### 6. Target rule

`recordTargetsReached` (`apps/api/src/functions/cooks/record-targets-reached.ts`; the Smoker Ready rule in `active-cook/smoker-rule.ts` and the Food Probes' in the Milestone rule, `active-cook/milestone-rule.ts`, run in order by the Active Cook module, `active-cook/active-cook.ts`, which reads each rule's state from the cook document and builds the write) is a second Event Hub trigger on `temperature-data`, on its own consumer group, `api-targets` (`TARGETS_CONSUMER_GROUP`). It is a separate invocation from `broadcastTemperature`, with its own checkpoints, so it can never delay or drop a live push.

- **One writer (#667).** Every write to a running cook's stored fields is decided by the Active Cook module (`active-cook/active-cook.ts`). The readings, the Owner's commands, and the record of what was sent (alerts notified, an Alarm notified, the Live Activity updated or restarted onto the channel it used) are its events (`changeOn`), handed to `CooksRepository.updateActiveCook`. A stop goes through `CooksRepository.stopCook`, which asks the module for the fields that clear the open Alarms. The repository imports no Cook rule: `getCooksRepository` (`apps/api/src/functions/cooks/get-cooks-repository.ts`) passes it the module's `storedCookRules`, which give the fields a returned Cook derives from its stored document and the fields a stop writes for its open Alarms.
- **Which cook (#586).** Membership is by time, as GLOSSARY.md's **Reading** says: a reading counts for the cook that was **Active** on its device when it was taken, that is the cook on the reading's device whose `[startTime, endTime)` holds the reading's `timestamp` (`readingsOfCook`), and only while that cook is still running when the batch is handled. The rule point-reads the device's lock (`active-device:<deviceId>`, in the device owner's partition) for the running cook, then that cook as it writes. The `cookId` the device stamps from its twin is not used: it is missing for a few seconds after a start and stale for a few seconds after a stop, so it stays on the wire as a hint and for diagnostics. A reading taken before the cook started, or arriving after the stop, changes nothing.
- **Cuts and Milestones (#355, #362).** The cook document stores its Cuts (`cuts`), each on a Food Port with its Milestones, and the Milestone rule's state (`milestonesPending`, `milestonesSeen`, `milestonesAlerted`, stored and never returned). The API returns `cuts`, each Milestone with its `state` (`pending`, `reached`, `acknowledged`), and the Smoker Target as `smokerTarget` (stored as `targetTemps.grill`). A cook stored before Cuts has probe targets in `targetTemps` instead: each stands for one Cut on that Food Port with one Milestone, id `probeN`, at the target, keeping a probe already reached, its alert and its watermark (`targetsSeen.probeN` becomes `milestonesSeen.probeN`). On the lock screen, `targetTemps.probeN` is the Cut's next pending Milestone or, when none is pending, its reached one, so the reach mark still shows.
- **Reached.** A pending Milestone of a Cut is reached when its probe reads at or above the temperature on two readings in a row, at the second reading's own timestamp, so a late (buffered) reading records when it was reached. One reading does not count. A reached Milestone has `state: reached` and its `reachedAt`.
- **Smoker Target, Smoker Range and Smoker Ready (#368).** Stored only for now (`toCook` does not return them; the contract has `smokerTarget` alone). `smokerTargets` is the Smoker Target history (`temperature`, `setAt` at the server's clock), its last value the one in `targetTemps.grill`; `smokerRange` is ±°F, set at `POST /cooks` from the Owner's `preferences.defaultSmokerRange`, else ±25 °F; `smokerReady` is `pending`, or `ready` with `readyAt` and `temperature`. Smoker Ready is reached when the Smoker Probe reads inside Smoker Target ± Smoker Range on two readings in a row, once per Smoker Target: a new Smoker Target makes it pending again, so warm-up after a raise is not ready. `smokerReadyStored` holds a first reading inside the range and the newest reading time looked at, so a redelivered or late reading never counts. While the cook has no Smoker Target, readings only advance that newest time, and setting one again, even the last value, adds it to the history and makes Smoker Ready pending. It replaces #237's smoker reach (`targetsReached.grill`, `targetsPending`, `targetsSeen`, `targetsAlerted`), which the next write of the readings, a targets change or an acknowledge drops. A cook stored before #368 starts its history from its `targetTemps.grill` at its start time, and is ready when #237 had already reached that target, with #237's alert carried into `smokerReadyAlerted`, so it is not notified twice.
- **No re-arm by falling.** A reached Milestone stays reached while the Cut cools; moving the probe to other meat is an edit of the Cut. Smoker Ready stays ready for its Smoker Target when the lid is lifted.
- **State.** The cook document holds it: the Milestones' states on `cuts` (returned), the Milestones' `milestonesPending`, a first reading at or above, and the Smoker fields above, stored and never returned. So it holds across batches, restarts and instances. The write is a replace under If-Match on the ETag read, retried on 412, so it never undoes a concurrent stop. It writes only when a channel's state changes.
- **Order and repeats.** A batch's readings for a cook are applied oldest first. A reading no newer than a Milestone's pending or reached time, or than Smoker Ready's newest-seen time, is ignored, so a batch delivered again does not count one reading twice. The data-pusher drains its offline queue oldest first, ahead of new readings.
- **Notifications (#244).** After the rule, Smoker Ready whose `readyAt` is not yet in `smokerReadyAlerted`, and every reached Milestone whose `reachedAt` is not yet in `milestonesAlerted` under its id (both stored, never returned), is sent as a notification to each phone the cook's owner registered with `POST /users/me/push-tokens`, by the Notifications module (`notifications/notifications.ts`, #705), the one place that words and pushes a Notification of any kind (Smoker Ready, a Milestone or an Alarm). It goes to Apple through the same APNs client and provider-token cache as `GET /health/apns`: a normal notification at the Time Sensitive interruption level, title `<Cut> reached 165 °F` (a Milestone) in the device's temperature unit (converted from °F as the live panel converts it) and body the cook's name and its action label (`Brisket: Wrap`), or, for the Smoker Ready Notification, title `<Cook>: Smoker ready at 228 °F` (the Smoker Probe on the reading that made it ready) and no body, `thread-id` and `cookId` the cook's id. A Milestone's alert also carries `aps.category` `MILESTONE_REACHED` and a top-level `milestoneId`, which the iPhone app's Acknowledge action on the alert uses (#357). When it is sent more than 2 minutes after the reach (a late reading), the title ends with a duration, `… 40 minutes ago`. Each reach is its own notification: a Milestone made pending by an edit and reached again notifies again; Smoker Ready notifies once per Smoker Target. A cook that is not running sends nothing.
- **Recorded on an answer.** A reach is recorded in `smokerReadyAlerted` or `milestonesAlerted` only once every phone's push had an answer from Apple: accepted (`200`), the token is dead (`410`, or `400 BadDeviceToken`) and is deleted, or refused for another reason, which keeps the token. A refusal is final: the same push would be refused again, and resending it would repeat the alert on every phone that accepted it with each batch. No answer (a network failure, a `5xx`, a `429`) makes the batch throw, so the host retries and sends again. A rare duplicate is accepted; a missed alert is not. When the device's temperature unit cannot be read, the notification is worded in °F and sent (#705: on time beats late). Missing APNs settings do not throw, since a retry cannot fix them and would hold up the rule for every cook on the partition: the reach stays due and is sent with the cook's next batch once the settings are in place. A user with no phones has nothing to send, and the reach is recorded so a phone registered later gets no old alert. The histogram `meatgeek.alert.accept_lag_ms` records the time from the reach (the reading's timestamp) to Apple accepting the alert, with `late: true` on a late reach; the aim is under 30 s.
- **Phones.** One document per user in the `users` container, id `push-tokens:<userId>`, at most 10 tokens. A token is in the POST body only: it is never returned, never in a URL and never logged; every route and log names it by its id, the token's SHA-256. A token belongs to one user: a document `push-token-owner:<tokenId>` names who registered it last, and registering a token another user holds moves it to the caller (#278). A signed-out iOS app deletes its token and unregisters from APNs, so Apple answers `410 Unregistered` for it and the alert path removes it.
- **Failures.** A failed owner read, device lock read or cook write, or a notification with no answer from Apple, makes the invocation throw after the rest of the batch is handled; the host retries the batch (exponential backoff, 8 retries). While it retries, only this consumer group waits: the live push on `api-broadcast` carries on. Each batch logs `recordTargetsReached cooks=<n> updated=<u> failed=<f> noCook=<c> untagged=<t> tagMismatch=<m> skipped=<s> unowned=<o> lookupFailed=<l> alertsAccepted=<a> alertsUnanswered=<u> alertsRefused=<r> deadTokens=<d> alertsUnconfigured=<x> activityUpdates=<v>`, counts only: `noCook` is the readings counted for no cook, `untagged` the readings with no device `cookId`, `tagMismatch` the counted readings whose device `cookId` names another cook.
- **Open Cook pages (#734, #760).** When a batch's write changed something the owner sees of the cook (a Milestone reached, an Alarm raised or cleared, Smoker Ready), `cook_changed` goes to the cook's owner over SignalR, its payload the cook as stored. The Active Cook write (`apps/api/src/functions/cooks/active-cook/active-cook-write.ts`) compares the public Cook before and after every write, so the acknowledge routes, the Smoker Target, Smoker Range and Cuts edits and the `deviceSilentAlarms` timer send it the same way; Notification and Lock-screen bookkeeping never does. The web Cook page reads the cook again on it. A batch that changes nothing the owner sees sends nothing. The host delivers no output of a batch that throws, and its retry finds the change already written, so a retry (`retryContext.retryCount` above 0) sends `cook_changed` for every running cook of the batch. Only a batch whose last retry fails too loses it; the page shows the Milestone on its next read. The rule's message carries the invocation id as `correlation.id`, the acknowledge's the request's correlation id.
- **Not read:** the user's and the device's notification preference fields.
- **Changing targets** (#240, #362). `PUT /cooks/{cookId}/targets` (`update-cook-targets.ts`, the Active Cook module's Cuts edited event in `active-cook/active-cook.ts`) replaces a running cook's Cuts and Smoker Target (`{ cuts, smokerTarget? }`), with the rules of `POST /cooks`; the last save wins. A new Smoker Target joins the history and makes Smoker Ready pending again (`smokerTargetChange` in `active-cook.ts`); a save without one clears it and keeps the history. `editCuts` in `milestone-rule.ts` makes a Milestone whose temperature or Cut's Food Port changes pending again, so a new target that is already met is reached on the next two readings. The newest reading time it had counted stays in `smokerReadyStored.seen` or `milestonesSeen` (stored, never returned), so a redelivered batch already counted under the old target does not count again under the new one. A save that changes nothing writes nothing. The write goes through the same If-Match replace as the rule's, so neither undoes the other. A cook that is not running is 409 `COOK_NOT_ACTIVE`. A save that changes the cook sends `cook_changed` to its owner (#760), so an open web Cook page, the one that saved included, reads the cook again; the iOS app does not subscribe to it yet (#737) and sees the change when it reads the cook again after its next pushed reading. No twin change: the device does not use targets.
- **Acknowledging a Milestone** (#362). `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge` (`acknowledge-milestone.ts`, the module's Milestone acknowledged event) makes a reached Milestone of a running cook `acknowledged` at the server's clock; one that carries a Smoker Target adds it to the history and makes it the cook's, making Smoker Ready pending again as a PUT would. A pending or already acknowledged Milestone changes nothing and answers 200, so a retry is safe; a Milestone the cook does not have is 404, a cook that is not running 409 `COOK_NOT_ACTIVE`.
- **Changing the Smoker Target or Smoker Range** (#369). `PUT /cooks/{cookId}/smoker-target` and `PUT /cooks/{cookId}/smoker-range` (`update-cook-smoker.ts`, the module's Smoker Target set and Smoker Range set events) change one value on a running cook. A new Smoker Target joins `smokerTargets` at the server's clock and makes `smokerReady` pending again; a new Smoker Range keeps Smoker Ready. The value already set writes nothing. Every returned Cook carries `smokerTarget` (current), `smokerTargets` (history), `smokerRange` and `smokerReady`; the Owner's `preferences.defaultSmokerRange` (PUT /users/me, above 0 and at most 200) is the range a Cook starts with.

### 7. Lock screen kept current (#250)

The lock-screen activity (the iOS Live Activity of one running cook on one iPhone) is kept current by the server, so it updates with the app closed. The code is the Lock-screen Activity module, `apps/api/src/functions/cooks/lock-screen/` (#829): `lockScreenActivity` in `lock-screen-activity.ts` answers `prepare`, `settleStart`, `update`, `restart` and `end`, and `defaultLockScreenActivity` in the same file wires it to APNs, the push tokens, the Device's unit and the clock. `POST /cooks` uses `prepare` and `settleStart`, `POST /cooks/{cookId}/stop` uses `end`, `recordTargetsReached` uses `update` and the restart timer uses `restart` (#830); `update` and `restart` hand back the Active Cook event the caller records. `lock-screen-activity.ts` is the module's interface file: nothing outside the folder imports the mechanics in `cook-activity.ts`, `cook-activity-start.ts` and `cook-activity-restart.ts` (`lock-screen-boundary.spec.ts`; the contract spec, which validates their payloads, is the one named exception).

- **Broadcast channels, not a token per activity.** The owner's trials on his iPhone (#249, [the trials](../applications/ios-live-activity-trials.md#what-the-results-mean)) decided it. T4: the update token of an activity started by push was not shown to reach the server while the app was swiped away, so a token per activity could leave a restarted activity unupdatable. T5: APNs answers `200` for an ended activity's token, so the server would have to expire tokens itself. With an iOS 18 broadcast channel per cook, the server sends each update once, to the channel, and holds no per-activity token.
- **The channel.** `POST /cooks` asks APNs to create a channel (no message storage) and stores its id on the cook as `liveActivityChannelId`, so the app that started the cook starts its activity subscribed to it (`pushType: .channel`). If the channel cannot be made then, the start still succeeds and the cook's first reading makes it. When Apple answers `410` or `400 BadChannelId` for a channel, the cook forgets it and the next update makes a new one. An activity only takes its channel when it starts, so in either case the update that makes the new channel marks the cook `activityResubscribe`, and the restart timer (below) restarts its activities on it within a minute; a channel write lands only while the cook still holds the channel the update used. If the system refuses an activity with a channel, the app starts a local one instead. When the cook stops, the channel is deleted, as a dead phone token is.
- **Rate.** `recordTargetsReached` sends each running cook about one update a minute (`ACTIVITY_UPDATE_INTERVAL_MS`), at low priority (`apns-priority: 5`), which does not count against iOS's update budget. It never sends one per reading: the cook stores `activityUpdatedAt`, the time of the last update Apple accepted, and the next goes when that is a minute old.
- **Reached.** When a probe has a reach the last accepted update did not carry (compared with the stored `activityState`, not by time, since `reachedAt` is the reading's time and readings arrive late), an update goes at once at high priority (`10`). It carries no notification: the normal notification (§6, Notifications) is the notification. The Smoker Probe is never marked reached on the lock screen.
- **Smoker Range (#371).** With a Smoker Target (`targetTemps.grill`), each update carries the cook's Smoker Range as `smokerRange` (± °F; ±25 for a cook stored before #368), and the activity shows it after the target (`224° / 225° ±25°`). A changed range reaches the lock screen with the next minute's update. An iOS build from before #371 cannot decode a content state with it, so it drops those pushes until the app is updated.
- **Alarm (#296).** Each update carries the cook's open Alarm, if any, as `alarm` (`kind`, `raisedAt`, `temperature` in °F, and `acknowledgedAt` once acknowledged), and the activity shows it above the readings. When the open Alarm differs from the one the last accepted update carried (raised, or cleared, compared by `raisedAt` with the stored `activityState`), an update goes at once at high priority (`10`), with no notification of its own: the Alarm's own Notification repeats on its timer. An acknowledgement alone waits for the next minute's update. A cook running when this deployed has no `alarm` in its stored `activityState`, so its open Alarm goes at once with its next Reading. An iOS build from before this cannot decode a content state with `alarm`, so it drops those pushes until the app is updated.
- **Stale.** Every update sets `stale-date` three minutes ahead (`ACTIVITY_STALE_AFTER_MS`), so the activity shows "as of" its last update by itself when updates stop.
- **End.** When the stop route ends a cook, an `end` event goes at once at high priority with the last temperatures the activity was sent (the stored `activityState`, or none in the device's unit when no update was accepted) without its `alarm` (stopping clears it, #296), `ended: true`, `endedAt`, and a `dismissal-date` 15 minutes later; then the channel is deleted, even when the end got no answer. The end runs alongside the device twin update, not before it, so a slow APNs never delays the Device learning the cook stopped; the stop answers once both are done (#831). A retried stop sends nothing again.
- **Shape.** Every `content-state` is the spec's `CookActivityContentState` (`libs/api-specs/spec/components/schemas/live-activity.yaml`), the same type the app's ActivityKit content state is generated from; the contract tests (`apps/api/src/contract/contract.spec.ts`) validate what the server sends against it.
- **Never in the way.** The updates run after the notifications in the same invocation, on `api-targets`, so they never delay a notification or the live SignalR push on `api-broadcast`. A failure in them never throws and never makes the batch retry: it costs that update, which is due again with the next batch. A failure to end the activity never fails the stop; the activity then goes stale on its own. The batch log line adds `activityUpdates=<n>`.
- **Which cooks appear, and when (#251).** Every running cook appears on every iPhone the Owner is signed in on, however it was started:
  - _Started elsewhere_ (the web, another phone): when `POST /cooks` creates the cook, the server sends a push-to-start (`apps/api/src/functions/cooks/lock-screen/cook-activity-start.ts`) to each of the owner's phones that registered an ActivityKit push-to-start token (`activityStartToken` on `POST /users/me/push-tokens`). The activity is subscribed to the cook's channel (`input-push-channel`), so the updates above reach it. The banner says "Cook started: <name>" and makes no sound. Every start push carries `alert.title` **and** `alert.body`: iOS drops a start whose alert has no body ("Received start without an alert configuration"), and APNs still answers `200`, so the server would never see the failure (#249's trials). A retried start (`200` replay) sends nothing again; a failed push never fails the start (the log line says `activityStarts=<n> accepted=<n>`).
  - _Started in the app:_ the phone starts its own activity, and names itself with `X-Push-Token-Id` (its push token's id), so the server sends it no second one.
  - _Missing_ (a push-to-start that did not arrive, a phone that had no push-to-start token yet, Live Activities turned on later): each time the app opens, it lists the running cooks (`GET /cooks?status=active`) and starts an activity for any that has none on this phone. One already shown, started by push or by the app, is taken over, never doubled; two running cooks on two devices are two activities.
  - _Signing out_ takes every activity off that phone's lock screen at once, and the phone's push token, with its push-to-start token, is removed from the server.
- **A long cook stays on the lock screen (#252).** iOS ends a Live Activity 8 hours after it starts, so a 14-hour brisket would drop off. The timer `restartCookActivities` (`apps/api/src/functions/cooks/restart-cook-activities.ts`, every minute) restarts each running cook's activity 7.5 hours after it started (`activityStartedAt`, the last restart; the cook's `startTime` until then). A timer and not the readings, so it is on time when no readings arrive. For each due cook (`apps/api/src/functions/cooks/lock-screen/cook-activity-restart.ts`):
  1. A new broadcast channel is made, so the end in step 4 reaches only the old activities.
  2. A push-to-start goes to each of the owner's phones with a push-to-start token, subscribed to the new channel, with the same attributes (so the fresh activity shows the same cook, its elapsed time still counted from the cook's `startTime`), the last temperatures it was sent, and the banner "Still cooking: <name>" with no sound.
  3. The cook stores the new channel and `activityStartedAt`, so the next restart is 7.5 hours later. The write lands only while the cook still runs on the channel the restart replaces. If it does not land (the cook stopped, or a reading stored another channel, in between) or fails, the fresh activities are ended on the new channel with a `dismissal-date` of now, the new channel is deleted, and the old channel is left as it is, so a stop's end still reaches the old activities.
  4. An `end` goes to the old channel with those temperatures, `replaced: true` and no `dismissal-date`, so iOS keeps it on the lock screen up to 4 hours. Then the old channel is deleted.

  **When a phone does not restart** (the push-to-start was dropped, the phone had no push-to-start token, Live Activities are off): its old activity ends showing the last temperatures and "Open MeatGeek to resume". Opening the app starts a new one (the app drops any activity it was following that is no longer running, lists running cooks and starts an activity for any that has none running on the phone). That holds whether iOS had closed the app or only suspended it. The restart is recorded whether or not a phone took it, so the phones that did are not rung again a minute later. On a phone that did restart, the replaced one also stays until iOS clears it, below the fresh one. If no new channel can be made, nothing is sent and the restart is due again on the next tick. **Notifications are unaffected:** they go to the phones' device tokens (§6), not through the activity.

  **Channel changed.** A cook marked `activityResubscribe` (above) is due at once, whatever its age, and the restart clears the mark. Its old activities, local or on a dead channel, hear no end and go stale. When the app next becomes active it keeps whichever of a cook's two activities was updated last (the fresh one) and ends the other.

  **Dev only, to watch it:** the app setting `LIVE_ACTIVITY_RESTART_AFTER_MINUTES` (Terraform `live_activity_restart_after_minutes`, refused outside dev) shortens the interval to that many minutes; the API ignores it unless `MEATGEEK_ENVIRONMENT` is `dev`. The log line is `activity-restart: due=<n> restarted=<n> activityStarts=<n> accepted=<n>`, written only when a cook was due.

## Provisioning and claiming

Before a device sends anything it is enrolled in the Device Provisioning Service with the X.509 certificate it generated, registers with DPS, and connects to IoT Hub with that certificate; its readings carry no owner until a user claims it with the claim code it minted. The [`onboardDevice`](https://stevebargelt.github.io/meatgeekv2/#/view/onboardDevice/) view shows onboarding, [`claimDevice`](https://stevebargelt.github.io/meatgeekv2/#/view/claimDevice/) shows claim and release (readings from before `claimedAt` are never returned to the new owner), and [`revokeDevice`](https://stevebargelt.github.io/meatgeekv2/#/view/revokeDevice/) shows revoking a lost device. See [`docs/devices/runbook.md`](../devices/runbook.md).

## Cook Session Management Flow

### Starting a Cook

The [`cookStart`](https://stevebargelt.github.io/meatgeekv2/#/view/cookStart/) view shows this sequence.

**Sequence**:

1. A client (the web app's start form, the iOS app's start sheet, or an acceptance proof) calls `POST /cooks` with a `deviceId`. Both apps send a client-generated cook id, one per intent, so a retried submit starts the cook once
2. The API resolves the caller from the Easy Auth principal, `"<tid>:<oid>"`
3. The API point-reads the device in the `devices` container. A device owned by someone else, or not claimed by anyone, gets **403 `DEVICE_NOT_OWNED`**: no write, no SignalR event
4. For an owned device, the API creates the cook record in the `cooks` container, partitioned on the caller's `userId`:
   ```json
   {
     "id": "cook-abc123",
     "deviceId": "meatgeek3",
     "userId": "<tid>:<oid>",
     "status": "active",
     "startTime": "2025-01-26T10:00:00Z",
     "name": "Saturday Brisket"
   }
   ```
5. After the write, the API emits `cook_started` on the `temperatureHub` SignalR hub to the owning user's `userId` (`"<tid>:<oid>"`), never to the device (MG-30). It reaches the owner's client connections; the Pi does not receive it
6. After the write, the API sets the device twin's desired `activeCookId` and `correlationId`, synced to the Cosmos device lock under the twin etag (HAR-66). If that fails, the answer is **503 `DEVICE_TWIN_UPDATE_FAILED`**: the cook stays written, and retrying the same request heals the twin
7. The Data Pusher learns the active cook from the device twin's desired properties: a full read on every connect and a patch on every change, so a Pi that was offline when the cook started gets it when it reconnects (HAR-58). It persists the cook in `cooksession` and reports `activeCookId`, `correlationId` and `appliedDesiredVersion` back as reported properties
8. All subsequent temperature messages include cookId and the cook-scoped `correlation.id`

### During Active Cook

Every 5 seconds the Data Pusher sends a reading enriched with the cached cookId; IoT Hub stores it in Cosmos DB, `broadcastTemperature` pushes it to the device owner's SignalR `userId`, and `recordTargetsReached` records on the cook any channel that has reached its target (see [Target rule](#6-target-rule)); the cook as the API returns it carries each Milestone's `state`. See the [`telemetry`](https://stevebargelt.github.io/meatgeekv2/#/view/telemetry/) view.

### Ending a Cook

Stopping goes through the same ownership read: `POST /cooks/{cookId}/stop` on a device the caller does not own is a 403 `DEVICE_NOT_OWNED`.

For an owned device the API marks the cook completed, clears the device twin's desired `activeCookId` and `correlationId` (a failed sync is the same 503 `DEVICE_TWIN_UPDATE_FAILED`, healed by a retry), and emits `cook_stopped` on `temperatureHub` to the owning user's `userId`, like `cook_started`. The Pi does not receive the SignalR event; it learns the cook has ended from the twin, on change or on its next connect, and reports the cleared state back. The path has the same shape as starting a cook; see the [`cookStart`](https://stevebargelt.github.io/meatgeekv2/#/view/cookStart/) view.

## Cook-Temperature Association Strategy

### Option 1: Device-Managed (Chosen Approach)

- **Device tracks active cook** in Data Pusher service
- **Includes cookId** in all temperature messages
- **Benefits**: Simple, reliable, single source of truth
- **Source**: the IoT Hub device twin's desired properties, read on every connect and patched on change (HAR-58); the device reports what it applied
- **Recovery**: `cooksession.json` caches the last applied cook across a restart; the twin read on the next connect overwrites it

**Implementation**: `apps/data-pusher/internal/iothub/twin.go` applies the twin to `internal/cooksession` (`cooksession.Store`), and the Reading outbox (`internal/outbox`) stamps each reading with the cook id and correlation id from one `cooksession` snapshot. The decision and its alternatives are recorded in [`docs/adr/0009-the-active-cook-reaches-the-device-through-its-twin.md`](../../docs/adr/0009-the-active-cook-reaches-the-device-through-its-twin.md).

### Alternative Approaches (Not Chosen)

#### Option 2: Server-Side Association

- Store raw temps without cookId
- Use Change Feed to enrich with cookId
- More complex, eventual consistency

#### Option 3: Client-Side Join

- Query temps and cooks separately
- Join data in client applications
- More client complexity, multiple queries

## Error Handling & Resilience

### Storage Path Resilience

- **IoT Hub retries** failed deliveries automatically
- **Dead letter queue** for permanent failures
- **Monitoring** via IoT Hub metrics

### Real-time Path Resilience

- **Event Hub buffering** handles temporary Function outages
- **Function retries** for transient failures
- **Graceful degradation** - storage continues even if real-time fails

### Device Resilience

- **Local buffering** in Data Pusher for network outages
- **State recovery** on restart (`cooksession.json`, then the device twin on connect)
- **Fallback behavior** if cook association fails

## Performance Characteristics

### Throughput

- **Storage Path**: Direct routing, no processing overhead
- **Real-time Path**: Batch processing in Functions
- **Combined**: Parallel processing maximizes throughput

### Latency

- **Storage**: ~1.2 s from send to readable through the API, measured in dev by `apps/api/acceptance/proofs/telemetry-roundtrip.proof.ts` (`METRIC roundtrip-ms`): 1211 ms (run 44603121177) and 1235 ms (run 44612029684). It times one `simdevice` reading from send, through IoT Hub's `cosmos-storage-route`, until `GET /temperatures/current/{deviceId}` returns it. Single dev samples, not targets; each `Deploy Dev App` run's summary carries the current value.
- **Real-time push**: ~18.4 s from send to a SignalR client, measured in dev by `apps/api/acceptance/proofs/signalr-live-temperature.proof.ts` (`METRIC signalr-delivery-ms`): 18424 ms (run 44673261258). It times one `simdevice` reading from send, through the Event Hub and `broadcastTemperature`, until the owner's SignalR client receives it. A single dev sample, not a target, and a cold start. The apps receive the pushes too: `METRIC web-push-ms 510` in the browser and `METRIC ios-push-ms 10918` in the iOS app (measured from the tap on Start).

### History read cost

Before HAR-75, history paged by `OFFSET` and every request also paid a `COUNT(1)` over the device's partition for `total`. Measured in dev by `apps/api/acceptance/proofs/telemetry-volume.proof.ts` (run 44612029684) on the simulated device holding 8700 readings:

| Request (before HAR-75)                                             | Request charge |
| ------------------------------------------------------------------- | -------------- |
| `GET /temperatures/history`, limit 100, offset 0                    | 11.95 RU       |
| `GET /temperatures/history`, limit 100, offset 8600                 | 24.12 RU       |
| `GET /temperatures/history`, 12 h window, limit 5000, 5000 readings | 238.26 RU      |

`OFFSET` cost grows with the skip: the same 100-reading page cost twice as much at offset 8,600. Since HAR-75 history pages by continuation token (`maxItemCount` = `limit`, at most 1,000) with no `COUNT`, so a deep page costs what the first does. The volume proof walks the device 1,000 readings a page and fails unless the last page costs at most 1.5 × the first; each `Deploy Dev App` run's summary carries `history-ru-first-page`, `history-ru-last-page` and `history-pages`.

### Cost Optimization

- **Reduced Function executions** (no storage operations)
- **Consumption plan viable** for real-time Function
- **Direct routing** eliminates compute costs for storage

## Monitoring & Observability

### Key Metrics

- **Storage success rate**: IoT Hub → CosmosDB delivery
- **Real-time latency**: Event Hub → SignalR broadcast time
- **Cook association rate**: Percentage of messages with cookId
- **Function execution time**: Real-time processing performance

### Tracing Strategy

- **End-to-end traces** from device to client
- **Separate spans** for storage and real-time paths
- **Cook correlation** in all telemetry
- **Custom metrics** for BBQ-specific KPIs

---

This parallel architecture provides the reliability of direct storage with the responsiveness of real-time updates, while maintaining cost efficiency and operational simplicity.
