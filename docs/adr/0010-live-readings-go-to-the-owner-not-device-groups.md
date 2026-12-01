# Live Readings and Cook events go to the Owner's user id through SignalR Serverless

IoT Hub routes every Device message to the `temperature-data` Event Hub. `broadcastTemperature`, an Event Hub trigger on its own consumer group (`api-broadcast`), reads each Device's Owner from the devices container once per batch and sends the Reading to that Owner's SignalR user id. Cook events go to the Cook's Owner the same way. `POST /negotiate` only mints a client token for the caller's User id (`<tid>:<oid>`, [0008](0008-a-user-is-the-entra-tenant-and-object-id.md)) through the SignalR data-plane REST API; it reads no Devices and manages no groups. SignalR runs in Serverless mode: there is no hub server.

A Device nobody owns is pushed to nobody. After a Release, the next batch finds no Owner, so the old Owner receives nothing more.

## Considered Options

- **Clients polling `GET /temperatures/current`.** Every poll costs a request and RU whether or not a new Reading has arrived.
- **Per-Device groups (`device-{id}`), joined at negotiate.** Built first. Each negotiate cost one SignalR REST call per owned Device; with about 100 Devices, two negotiates in a row made the Free tier throttle the whole instance (HTTP 429). Addressing the User costs one point read per Device per batch instead.
- **SignalR Default mode.** Needs a hub server, which MeatGeek does not run.
- **Azure Web PubSub.** Offers nothing this path needs that SignalR lacks.

## Consequences

- A change of Owner takes effect at the next batch.
- Dev runs SignalR `Free_F1` (20 concurrent connections, 20,000 messages a day); prod is sized `Standard_S1`.
- Devices hold no SignalR connection.

History: HAR-55, HAR-57, HAR-60, HAR-81.
