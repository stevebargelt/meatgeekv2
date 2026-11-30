# The Active Cook reaches the Device through its IoT Hub device twin

The API writes the Device's Active Cook into the twin's desired properties: `activeCookId`, `correlationId`, and `cookUpdatedAt` (when the API wrote them). The data-pusher reads the whole twin on every connect, applies each desired patch in `$version` order, and reports `activeCookId`, `correlationId` and `appliedDesiredVersion` back. The twin shares the telemetry MQTT connection, because IoT Hub allows one connection per Device. `cooksession` on the Device is only a restart cache of the last twin it applied.

A twin persists. A Device that is offline when a Cook starts gets it when it reconnects, without anyone resending it, and the reported properties show which version it applied.

Start and stop write Cosmos first, then bring the twin in line with what Cosmos holds (`apps/api/src/shared/iothub/device-twin-sync.ts`): read the twin and its etag, read the Device's active Cook, patch with `If-Match`, then read the Cook again. The twin is always a projection of the active Cook in Cosmos, never of the request that triggered the sync.

## Considered Options

- **A SignalR message to the Device.** Lost while the Device is offline, and nothing acknowledges it.
- **A cloud-to-device message.** Kept only until its TTL, and it is a message, not current state.
- **A direct method.** Needs the Device online when the Cook starts.
- **The Device polling `GET /cooks`.** Needs a User credential on the Device, which it does not have.

## Consequences

- A failed sync answers `503 DEVICE_TWIN_UPDATE_FAILED`. The Cook stays written; retrying the same request heals the twin.
- The Function App's identity needs IoT Hub Twin Contributor on the hub (`api_device_twin_writer_enabled`).
- The cook id the Device stamps on a Reading can lag the twin by a moment after a start or stop. Which Cook a Reading belongs to is decided by time (GLOSSARY.md, **Reading**; #428).

History: HAR-55, HAR-58, HAR-66, HAR-152.
