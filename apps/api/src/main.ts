import { app } from '@azure/functions';

// Initialise Azure Monitor OpenTelemetry BEFORE any handler registration so the
// SDK instruments the Functions host from the first invocation. No-op locally /
// in CI when APPLICATIONINSIGHTS_CONNECTION_STRING is unset.
import { initializeTelemetry } from './shared/telemetry/setup';

initializeTelemetry();

// Every HTTP response's X-Request-ID is its trace id (#433 decision 3).
import { stampTraceRequestId } from './shared/telemetry/trace-request-id';

app.hook.postInvocation(stampTraceRequestId);

// #578: every non-HTTP trigger below is wrapped in withTriggerMetrics, so each
// invocation is counted and timed by outcome (meatgeek.trigger.*). HTTP
// requests are already counted by the host's request telemetry.
import { withTriggerMetrics } from './shared/telemetry/metrics';

import { getCookHandler } from './functions/cooks/get-cook';
import {
  recordTargetsReachedHandler,
  TARGETS_RETRY,
} from './functions/cooks/record-targets-reached';
import { getCookChartHandler } from './functions/cooks/get-cook-chart';
import { getCooksHandler } from './functions/cooks/list-cooks';
import { startCookHandler } from './functions/cooks/start-cook';
import { stopCookHandler } from './functions/cooks/stop-cook';
import { ACTIVITY_RESTART_SCHEDULE } from './functions/cooks/lock-screen/lock-screen-activity';
import { restartCookActivitiesHandler } from './functions/cooks/restart-cook-activities';
import { updateCookTargetsHandler } from './functions/cooks/update-cook-targets';
import { acknowledgeMilestoneHandler } from './functions/cooks/acknowledge-milestone';
import { acknowledgeAlarmHandler } from './functions/cooks/acknowledge-alarm';
import {
  ALARM_NOTIFICATIONS_SCHEDULE,
  alarmNotificationsHandler,
} from './functions/cooks/alarm-notifications';
import {
  DEVICE_SILENT_ALARMS_SCHEDULE,
  deviceSilentAlarmsHandler,
} from './functions/cooks/device-silent-alarms';
import {
  updateSmokerRangeHandler,
  updateSmokerTargetHandler,
} from './functions/cooks/update-cook-smoker';
import { negotiateHandler } from './functions/signalr/negotiate';
import { signalROutput } from './functions/signalr/envelope';
import {
  broadcastTemperatureHandler,
  TEMPERATURE_EVENT_HUB,
} from './functions/signalr/broadcast-temperature';
import { getCurrentTemperaturesHandler } from './functions/temperatures/get-current';
import { getTemperatureHistoryHandler } from './functions/temperatures/get-history';
import {
  ROLLUP_TRIGGER_SETTINGS,
  rollupTemperaturesHandler,
} from './functions/temperatures/rollup-temperatures';
import { getDevicesHandler } from './functions/devices/get-devices';
import { getDeviceHandler } from './functions/devices/get-device';
import { claimDeviceHandler } from './functions/devices/claim-device';
import { updateDeviceHandler } from './functions/devices/update-device';
import { deleteDeviceHandler } from './functions/devices/delete-device';
import { getUserProfileHandler } from './functions/users/get-user-profile';
import { putUserProfileHandler } from './functions/users/put-user-profile';
import {
  deletePushTokenHandler,
  listPushTokensHandler,
  registerPushTokenHandler,
} from './functions/users/push-tokens';
import { listRecipesHandler } from './functions/recipes/list-recipes';
import { createRecipeHandler } from './functions/recipes/create-recipe';
import { getRecipeHandler } from './functions/recipes/get-recipe';
import { updateRecipeHandler } from './functions/recipes/update-recipe';
import { deleteRecipeHandler } from './functions/recipes/delete-recipe';
import { apnsHealthHandler } from './functions/health/apns-health';
import { cosmosHealthHandler } from './functions/health/cosmos-health';
import {
  STORAGE_HEARTBEAT_SCHEDULE,
  storageHeartbeatHandler,
} from './functions/health/storage-heartbeat';
import { DEVICE_QUIET_SCHEDULE, deviceQuietHandler } from './functions/devices/device-quiet';
import { otlpMetricsHandler, otlpTracesHandler } from './functions/otlp/otlp-ingest';

app.http('getCooks', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'cooks',
  handler: getCooksHandler,
});

app.http('startCook', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'cooks',
  extraOutputs: [signalROutput],
  handler: startCookHandler,
});

// HAR-75: one of the caller's cooks. A point read in the caller's partition,
// so another user's cook and an absent one are the same 404.
app.http('getCook', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}',
  handler: getCookHandler,
});

// HAR-86: the whole cook as at most 720 points, read from the rollup documents
// rollupTemperatures (below) writes. Ownership is the cook point read, as for
// getCook: another user's cook is a 404.
app.http('getCookChart', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/chart',
  handler: getCookChartHandler,
});

app.http('stopCook', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/stop',
  extraOutputs: [signalROutput],
  handler: stopCookHandler,
});

// #240: set, change and clear the targets of one of the caller's running
// cooks. A changed target re-arms its channel. #760: every Active Cook write
// the Owner sees sends cook_changed (active-cook/active-cook-write.ts).
app.http('updateCookTargets', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/targets',
  extraOutputs: [signalROutput],
  handler: updateCookTargetsHandler,
});

// #294: the Owner acknowledges a reached Milestone; one carrying a Smoker
// Target applies it. #734, #760: the acknowledge that changed it sends cook_changed.
app.http('acknowledgeMilestone', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/milestones/{milestoneId}/acknowledge',
  extraOutputs: [signalROutput],
  handler: acknowledgeMilestoneHandler,
});

// #296: the Owner acknowledges an Alarm, which stops its Notification repeating.
app.http('acknowledgeAlarm', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/alarms/{alarmId}/acknowledge',
  extraOutputs: [signalROutput],
  handler: acknowledgeAlarmHandler,
});

// #369: the Owner changes the Smoker Target (it joins the history and makes
// Smoker Ready pending again) or the Smoker Range of a running cook. Each
// sends cook_changed, as updateCookTargets does (#760).
app.http('updateSmokerTarget', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/smoker-target',
  extraOutputs: [signalROutput],
  handler: updateSmokerTargetHandler,
});

app.http('updateSmokerRange', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'cooks/{cookId}/smoker-range',
  extraOutputs: [signalROutput],
  handler: updateSmokerRangeHandler,
});

// SignalR client negotiate endpoint.
//
// AC4: authLevel stays 'anonymous' at the Functions runtime ON PURPOSE. The
// MG-24 platform layer (Easy Auth / auth_settings_v2 with
// require_authentication=true and unauthenticated_action=Return401) validates
// the Entra bearer token BEFORE any function executes, so negotiate is NOT
// anonymous end-to-end. Adding a per-function key here would be a competing,
// redundant auth gate — do NOT do it.
//
// DEC-4 (HAR-57, MG-30): a negotiated connection is scoped to the caller, not
// to a device the caller names. The handler takes the userId from the Easy Auth
// principal ("<tid>:<oid>"), mints the client token for that userId through the
// SignalR data-plane REST API (managed identity; the SignalR connection-info
// input binding cannot express this userId). It makes no other SignalR call: every
// message is addressed to a userId (HAR-81). Any `deviceId` query parameter is
// ignored. Cook events (startCook, stopCook) are sent to the owning user's userId;
// device readings go to the device owner's userId.
app.http('negotiate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'negotiate',
  handler: negotiateHandler,
});

// HAR-60: live readings by push. IoT Hub routes every device message to the
// temperature-data event hub; this trigger reads it on the API's own consumer
// group and sends each reading to its device's owner, by userId, after one point
// read of the device per batch (HAR-81). The connection is identity-based
// (IOTHUB_EVENTS__fullyQualifiedNamespace; the app identity holds Azure Event
// Hubs Data Receiver), so no Event Hub key is in app settings.
app.eventHub('broadcastTemperature', {
  connection: 'IOTHUB_EVENTS',
  eventHubName: TEMPERATURE_EVENT_HUB,
  consumerGroup: '%TEMPERATURE_BROADCAST_CONSUMER_GROUP%',
  cardinality: 'many',
  extraOutputs: [signalROutput],
  handler: withTriggerMetrics('broadcastTemperature', broadcastTemperatureHandler),
});

// The target rule: records on each running cook which channels have reached
// their target, and (#244) sends an alert for each reach to every phone the
// cook's owner registered, through APNs. It reads the same readings on its OWN consumer group
// (TARGETS_CONSUMER_GROUP, `api-targets`), so it is a separate invocation from
// broadcastTemperature and can never delay or drop a live push. Its only
// SignalR output is cook_changed (#734). A batch whose cook write failed throws and is retried by the
// host (TARGETS_RETRY); the rule ignores readings it has already counted.
app.eventHub('recordTargetsReached', {
  connection: 'IOTHUB_EVENTS',
  eventHubName: TEMPERATURE_EVENT_HUB,
  consumerGroup: '%TARGETS_CONSUMER_GROUP%',
  cardinality: 'many',
  retry: TARGETS_RETRY,
  // #734: cook_changed when a batch reaches a Milestone.
  extraOutputs: [signalROutput],
  handler: withTriggerMetrics('recordTargetsReached', recordTargetsReachedHandler),
});

// HAR-86: the cook chart's read model. A change-feed trigger on `temperatures`
// folds each batch of stored readings into per-device, per-hour documents in
// `temperature-rollups`. Identity-based (COSMOSDB__accountEndpoint; the app
// identity holds Cosmos DB Built-in Data Contributor at account scope). The
// `leases` container is Terraform's (HAR-74): data-plane RBAC cannot create
// containers, so createLeaseContainerIfNotExists is false. startFromBeginning
// rolls up the readings already stored when the lease is first created. The
// batch size and poll delay are explained at ROLLUP_TRIGGER_SETTINGS. The change
// feed is at-least-once; see temperature-rollups-repository.ts.
app.cosmosDB('rollupTemperatures', {
  connection: 'COSMOSDB',
  databaseName: '%COSMOSDB_DATABASE_NAME%',
  containerName: '%COSMOSDB_TEMPERATURES_CONTAINER_NAME%',
  leaseContainerName: '%COSMOSDB_LEASES_CONTAINER_NAME%',
  createLeaseContainerIfNotExists: false,
  startFromBeginning: true,
  maxItemsPerInvocation: ROLLUP_TRIGGER_SETTINGS.maxItemsPerInvocation,
  feedPollDelay: ROLLUP_TRIGGER_SETTINGS.feedPollDelay,
  handler: withTriggerMetrics('rollupTemperatures', rollupTemperaturesHandler),
});

app.http('getCurrentTemperatures', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'temperatures/current/{deviceId}',
  handler: getCurrentTemperaturesHandler,
});

// HAR-35 (MG-79 part 2): a page of an owned device's readings. The query
// parameters carry the filter; there is no {deviceId} in the route.
app.http('getTemperatureHistory', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'temperatures/history',
  handler: getTemperatureHistoryHandler,
});

app.http('getDevices', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices',
  handler: getDevicesHandler,
});

// HAR-145: there is no POST on `devices`. The first-come route that let any
// caller take any unused id is removed; a device is owned only by claiming it
// below. The Functions host answers a POST to `devices` itself.

// HAR-130: claim a device with the claim code the device itself published in
// its twin's reported properties. The literal `devices/claim` cannot be taken
// by `devices/{id}`: no `devices/{id}` registration accepts POST, and the
// Functions host's ASP.NET routing ranks a literal segment above a parameter in
// any case. A GET of `devices/claim` is getDevice with id "claim" (a 404).
app.http('claimDevice', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'devices/claim',
  handler: claimDeviceHandler,
});

app.http('getDevice', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices/{id}',
  handler: getDeviceHandler,
});

app.http('updateDevice', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'devices/{id}',
  handler: updateDeviceHandler,
});

// HAR-85, HAR-136: release one of the caller's devices (409 while a cook is
// active; bumps the twin's claimGeneration so the next claim needs a fresh
// code). Its cooks and readings stay.
app.http('deleteDevice', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'devices/{id}',
  handler: deleteDeviceHandler,
});

// HAR-27 (MG-81): the caller's own profile. Identity is the Easy Auth
// principal; there is no {id} in the route.
app.http('getUserProfile', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'users/me',
  handler: getUserProfileHandler,
});

app.http('putUserProfile', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'users/me',
  handler: putUserProfileHandler,
});

// #244: the caller's phones, by their APNs device token. The token travels in
// the POST body only; GET and DELETE use its id (the token's SHA-256), so no
// token is ever in a URL or a request log.
app.http('listPushTokens', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'users/me/push-tokens',
  handler: listPushTokensHandler,
});

app.http('registerPushToken', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'users/me/push-tokens',
  handler: registerPushTokenHandler,
});

app.http('deletePushToken', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'users/me/push-tokens/{tokenId}',
  handler: deletePushTokenHandler,
});

// HAR-36 (MG-82): the caller's recipes, private to the owner. The recipes
// container is partitioned on /userId, so every call stays in the caller's
// partition.
app.http('listRecipes', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'recipes',
  handler: listRecipesHandler,
});

app.http('createRecipe', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'recipes',
  handler: createRecipeHandler,
});

app.http('getRecipe', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'recipes/{id}',
  handler: getRecipeHandler,
});

app.http('updateRecipe', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'recipes/{id}',
  handler: updateRecipeHandler,
});

app.http('deleteRecipe', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'recipes/{id}',
  handler: deleteRecipeHandler,
});

// Cosmos health probe (MG-51). Registered alongside the business endpoints on
// purpose: it must run inside the deployed app, with the app's own settings and
// managed identity, or it proves nothing about the API's path to Cosmos.
//
// authLevel stays 'anonymous' for the same reason as the endpoints above — the
// platform-layer Easy Auth gate (auth_settings_v2) validates the bearer token
// before any function executes, so this is not anonymous end-to-end.
app.http('cosmosHealth', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'health/cosmos',
  handler: cosmosHealthHandler,
});

// APNs health probe (#243): signs a provider token through Key Vault and sends
// one push to a made-up device token; Apple answering BadDeviceToken proves it
// accepted the token. Same platform-layer auth as the routes above.
app.http('apnsHealth', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'health/apns',
  handler: apnsHealthHandler,
});

// #595: OTLP/HTTP export for signed-in clients (the iOS app), scrubbed and
// forwarded to Azure Monitor under the app's identity. Traces and metrics
// only: there is no otlp/v1/logs route, so a client's logs get a 404.
app.http('exportTraces', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'otlp/v1/traces',
  handler: otlpTracesHandler,
});

app.http('exportMetrics', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'otlp/v1/metrics',
  handler: otlpMetricsHandler,
});

// Host-storage heartbeat (MG-58). Once the only timer in this app: the host keeps
// this timer's schedule status and singleton lease in the host storage account,
// so the invocation itself is the proof that host storage authenticates. When it
// was added, every other registration was an HTTP trigger, which needs no host
// storage — which is why the host sat Unhealthy for weeks while all of them
// answered 200. Since HAR-60, broadcastTemperature also uses host storage (Event
// Hub partition leases and checkpoints); the heartbeat stays the dedicated proof.
app.timer('storageHeartbeat', {
  schedule: STORAGE_HEARTBEAT_SCHEDULE,
  handler: withTriggerMetrics('storageHeartbeat', storageHeartbeatHandler),
});

// Device Quiet (#231, #427, #958; GLOSSARY.md): every 5 minutes, counts the devices with an active
// cook whose newest Reading is 10 minutes old or more. The Device quiet during a Cook
// log search alert reads its line from FunctionAppLogs.
app.timer('deviceQuiet', {
  schedule: DEVICE_QUIET_SCHEDULE,
  handler: withTriggerMetrics('deviceQuiet', deviceQuietHandler),
});

// #252: restarts each long cook's lock-screen activity before iOS's 8 hours,
// on a timer so it is on time when no readings arrive.
app.timer('restartCookActivities', {
  schedule: ACTIVITY_RESTART_SCHEDULE,
  handler: withTriggerMetrics('restartCookActivities', restartCookActivitiesHandler),
});

// #296: sends each open Alarm's Notification and repeats it every 2 minutes
// until it is acknowledged or cleared, on a timer so no Reading is needed.
app.timer('alarmNotifications', {
  schedule: ALARM_NOTIFICATIONS_SCHEDULE,
  handler: withTriggerMetrics('alarmNotifications', alarmNotificationsHandler),
});

// #297: raises the Device Silent Alarm on a running cook whose Device has not
// been Live for 2 minutes, on a timer because a silent Device sends nothing.
// #760: a raised Alarm sends cook_changed to the cook's owner.
app.timer('deviceSilentAlarms', {
  schedule: DEVICE_SILENT_ALARMS_SCHEDULE,
  extraOutputs: [signalROutput],
  handler: withTriggerMetrics('deviceSilentAlarms', deviceSilentAlarmsHandler),
});

console.log('MeatGeek V2 API Functions registered successfully');
