# Device telemetry goes through a collector on the Pi, signed in to Azure Monitor with its own certificate

The Go services on the Device (`device-controller`, `data-pusher`) export OpenTelemetry over OTLP to a slim OpenTelemetry Collector running on the same Pi. That collector (an OCB build with the otlp and journald receivers, batch, memory_limiter, file_storage, the `otlphttp` exporter and the `azure_auth` extension) keeps a disk-backed queue, so telemetry survives an outage of the network or of Azure, and exports traces, metrics and logs straight to Azure Monitor's native OTLP ingestion: a Data Collection Endpoint (DCE) and Data Collection Rules (DCR) with trace, log and metric streams. Nothing on the way is ours to run: there is no public endpoint, and the collector Container App in `modules/native-otlp` goes away.

The collector signs in to Entra as one app for all Devices, `meatgeek-v2-<env>-device-telemetry`, which holds Monitoring Metrics Publisher on the DCRs. Its credential is a **second, RSA** key and certificate that the Device generates itself; like the DPS key ([0011](0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md)), only the certificate leaves the Device. No instrumentation key or connection string is on the Device, so Application Insights' local auth stays off ([0005](0005-data-service-keys-in-state-are-inert.md)).

**One app, one certificate per Device.** The app carries one certificate credential per Device, named by its Device id (Entra caps an app at about 1,200 credentials). Bootstrap creates the app. Onboarding, run by an operator who has Graph, adds the Device's certificate. `apps/data-pusher/deploy/revoke-device.sh` removes it, next to disabling the DPS enrollment. A **Release** keeps it: the Device is unchanged, only its Owner is. CI's apply identity never gets a Graph permission, so it never creates the app or its credentials ([0017](0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md)).

In dev, `modules/native-otlp` creates the DCE and a DCR with trace and log streams into the Log Analytics workspace, and grants Monitoring Metrics Publisher on the DCR to the device-telemetry app and to the Function App's managed identity (for the API's `/otlp` endpoint, #433). The Container App is gone (#581). Metric streams and the collector on the Pi are later #433 tickets.

## Considered Options

- **The DPS key as the app's credential.** One key per Device would be simpler, but the DPS key is ECDSA P-256 and Entra accepts only RSA certificates as app credentials. Changing the DPS key to RSA would re-provision every Device for a telemetry concern.
- **A collector Container App with public ingress** (what `modules/native-otlp` was built for). It would be a public endpoint to run, patch and pay for, and it would still need each Device to authenticate to it, with a credential scheme of our own. A Device that cannot reach it loses telemetry unless it queues anyway, so the Pi would need a queue regardless.
- **The community `azuremonitor` exporter.** It authenticates with the instrumentation key, which cannot write while Application Insights keeps local auth off.
- **One app per Device.** Isolation the per-Device certificate already gives (revoking one certificate cuts off one Device), at the cost of an app, a service principal and a role assignment per Device, and Graph rights to create them at onboarding.

## Consequences

- The collector build pins a version at or above 0.148 and uses `azure_auth` only as the exporter's authenticator, never as a receiver's (GHSA-pjv4-3c63-699f). Its service-principal certificate support wants one PEM holding key and certificate.
- Spans land in the OpenTelemetry-schema tables, not the classic `AppDependencies` and `AppTraces`.
- The collector reads journald for `meatgeek-pusher` and `meatgeek-controller` only.
- Onboarding a Device needs Graph rights to add its certificate; a Device onboarded without them sends no telemetry until an operator adds it.

History: MG-33, #433.
