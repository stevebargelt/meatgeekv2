---
status: proposed
---

# Edge telemetry reaches Azure Monitor through a collector using native OTLP ingestion and a managed identity

The Go services on the Device (`device-controller`, `data-pusher`) export OpenTelemetry over OTLP. Application Insights does not accept raw OTLP, so a central OpenTelemetry Collector forwards it. The collector's outbound leg uses the `otlphttp` exporter to post to Azure Monitor's native OTLP ingestion URL on a Data Collection Endpoint (DCE), routed by a Data Collection Rule (DCR) into the workspace's OpenTelemetry tables. It authenticates with the `azure_auth` extension and a user-assigned managed identity holding Monitoring Metrics Publisher on the DCR. No instrumentation key or connection string is in the collector.

It replaces the community `azuremonitor` exporter, which authenticates with the instrumentation key. That key cannot write telemetry while Application Insights keeps local auth off ([0005](0005-data-service-keys-in-state-are-inert.md)), and local auth stays off.

**Proposed, not in use.** `modules/native-otlp` (the DCE, DCR, identity, role and a Container App running the collector) and `otel-collector/collector-config.yaml` exist, but `enable_native_otlp` is false in every environment, so nothing is deployed. How Devices reach the collector is undecided: #433.

## Consequences

- The collector needs the contrib distribution (for `otlphttp`, `azure_auth` and `file_storage`), at a version outside the `azure_auth` inbound-auth-bypass advisory range.
- Spans land in the OpenTelemetry-schema tables, not the classic `AppDependencies` and `AppTraces`.

History: MG-33.
