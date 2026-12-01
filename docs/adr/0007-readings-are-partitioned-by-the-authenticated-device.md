# A Reading is partitioned by the Device IoT Hub authenticated, never by the payload

The `temperatures` container is partitioned on `/deviceId`. IoT Hub stores each Device message nested under `Body`, with no top-level device id, so its Cosmos routing endpoint stamps one: `partition_key_name = "deviceId"` and `partition_key_template = "{deviceid}"`. `{deviceid}` is the identity the hub authenticated on that connection (the `iothub-connection-device-id` system property).

`Body.deviceId` is written by the Device, so partitioning on it would let any authenticated Device write into another Device's partition by editing its own message. The template grammar is closed (`{iothub}`, `{deviceid}`, date tokens and literal text) and cannot reference the body, which is why this mechanism was chosen and why the token stands alone.

## Consequences

- Every reader of a Reading uses the same rule: `broadcastTemperature`, the rollup trigger and the temperature routes take the Device from the hub-stamped id, never from `Body.deviceId`.
- The partition key is create-only. Changing it means a new container.

History: MG-73.
