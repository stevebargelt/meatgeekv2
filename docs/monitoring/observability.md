# Observability Strategy

## Overview

MeatGeek V2 uses **OpenTelemetry as the default instrumentation discipline** for everything server- and device-side, exporting to **Azure Application Insights** as the single backend for backend/device telemetry. There are exactly **two deliberate exemptions** from OTel — the two client surfaces — because each has a first-party SDK that fits its platform better than a generic OTel pipeline. The rule is: OTel unless you are one of the two named client exemptions.

## OTel with Two Exemptions

Observability in MeatGeek V2 runs in **three lanes**. Two of the three lanes are OTel-native; the client lanes are the exemptions.

| Lane | Surfaces | Instrumentation | Backend |
| --- | --- | --- | --- |
| **1. Server + Device (OTel)** | `data-pusher` (Go), `device-controller` (Go), `api` Azure Functions (TypeScript) | **OpenTelemetry** — OTel Go SDK on the two Go services; `@azure/monitor-opentelemetry` distribution on the Functions app | **Azure Application Insights** — the Functions app exports through the `@azure/monitor-opentelemetry` (Azure Monitor) exporter; the two Go services export **OTLP → OTel Collector (`otlphttp` exporter + `azure_auth` extension with an explicit `https://monitor.azure.com/.default` scope, authenticating via a user-assigned Container App managed identity) → Azure Monitor native OTLP ingestion (DCE + `azapi` DCR) → App Insights** (App Insights does not accept raw OTLP, so the collector is the required translation hop; this native-OTLP forwarding leg is **authored + static-validated, not operational** — see Bucket A/C caveats and MG-34) |
| **2. React web (exemption #1)** | Web dashboard (React) | **Application Insights JavaScript SDK** (`@microsoft/applicationinsights-web`) — *not* OTel | **Azure Application Insights** |
| **3. Native iOS (exemption #2)** | Mobile app (native iOS, Swift, in `apps/ios`) | **Sentry** (Sentry Cocoa SDK, `sentry-cocoa`) — *not* OTel, *not* App Insights | **Sentry** |

Why the exemptions:

- **React web → App Insights JS SDK.** The App Insights JS SDK gives page-view, AJAX-dependency, and browser-exception correlation out of the box and lands in the same App Insights resource as the backend, so a web request and the Function it calls already correlate without a bridge. Wrapping the browser in generic OTel would add work and lose the first-party page instrumentation.
- **Native iOS → Sentry.** Mobile crash and app-hang grouping, release health, and symbolicated native stack traces are Sentry's core competency and have no equivalent in App Insights. iOS telemetry therefore lands in **Sentry**, a separate backend. The iOS app in `apps/ios` (goal HAR-157) has no Sentry SDK yet; it shares only the OpenAPI contract with the web app.

Lanes 1 and 2 share one Application Insights resource, so backend and web correlate natively. Lane 3 (Sentry) is a **separate backend by design** — see [Sentry vs Application Insights: Ownership Boundary](#sentry-vs-application-insights-ownership-boundary) and the [Trace-ID Copy-Paste Join Workflow](#trace-id-copy-paste-join-workflow-mobile--backend) for how mobile↔backend debugging crosses that boundary.

## MG-6 Implementation Status

MG-6 lands observability in three buckets. This section is the authoritative status; the rest of the document describes the target design, some of which is shipped and some of which is still gated.

- **Bucket A — OTel instrumentation (IMPLEMENTED).** The OTel discipline described here is shipped across `data-pusher`, `device-controller`, and the `api` Functions app, plus this document. Both Go services run an OTel `TracerProvider` with `AlwaysSample` and a swappable span exporter (a no-op exporter offline; an OTLP/HTTP exporter when `OTEL_EXPORTER_OTLP_ENDPOINT` is set), and set W3C Trace Context as the global propagator. The Go OTLP exporter's operational target is the **OTel Collector** (`apps/infrastructure/otel-collector/`), reached via `OTEL_EXPORTER_OTLP_ENDPOINT`; the collector's `otlphttp` exporter posts to the full native-OTLP `traces_endpoint` URL on a **Data Collection Endpoint (DCE)** — routed by URL path to a **Data Collection Rule (DCR)** that lands in the workspace-based App Insights tables — authenticated by the `azure_auth` extension via a **user-assigned Container App managed identity** with an explicitly-configured `https://monitor.azure.com/.default` scope (Entra-only; App Insights `local_authentication_enabled` stays `false`) — App Insights does not accept raw OTLP, so the collector is the required translation hop. This native-OTLP forwarding leg is **authored + static-validated only, not operational**: live Go-span-to-App-Insights proof is gated on **MG-34** (secure off-VNet edge ingress + the live proof and negative RBAC check), which is itself **MG-24** (Container Apps environment)/**MG-25** (native-OTLP preview acceptance)-gated. The native-OTLP `traces_endpoint`, the explicit `azure_auth` scope (`https://monitor.azure.com/.default`), the `azapi` native-OTLP DCR shape (built-in `Microsoft-OTel-Traces-*` streams), and the pinned Contrib collector version (`0.151.0` by tag + digest; floor `>=0.132.0` native OTLP / `>=0.148.0` `azure_auth` syntax / `>0.150.0` outside advisory `GHSA-pjv4-3c63-699f`) are **DOC-VERIFIED against Microsoft primary sources but operationally unverified — to confirm at MG-25**. The Functions app runs the `@azure/monitor-opentelemetry` distribution with fixed-ratio 50% sampling. **Cross-hop propagation is built on both sides; the device leg is not exported yet (#222).** Both Go services install the W3C propagator and inject a `traceparent` onto outbound IoT Hub messages (a per-reading W3C trace is minted device-side). On the Functions side, the live IoT Hub receiver `broadcastTemperature` (`apps/api/src/functions/signalr/broadcast-temperature.ts`) starts one CONSUMER span per reading, `broadcastTemperature reading`. Its parent is the message's `traceparent` application property (restored by `extractCorrelation` and `remoteParentContext` in `apps/api/src/shared/telemetry/correlation.ts`), and it carries the six standard dimensions, so the Function's span joins the device's TraceId. That span is a zero-length marker, started and ended before the owner lookup and the SignalR push; those stay in the invocation's own trace. The Functions app samples traces at 50% by a hash of the TraceId (`ApplicationInsightsSampler`, which ignores the parent's sampled flag), so about half the device traces carry the Function span. A missing or malformed `traceparent` leaves the span in the invocation's own trace. The device-side spans do not reach App Insights yet, because no Pi has an `OTEL_EXPORTER_OTLP_ENDPOINT` to send them to. See Bucket C.
- **Bucket B — Sentry org / project architecture (PENDING operator decision).** The iOS lane's `traceparent` injection contract is designable now (see [Sentry (iOS lane)](#sentry-ios-lane)), but the Sentry organization, project structure, and DSN specifics await an operator decision and are not yet wired.
- **Bucket C — the device-to-collector leg and the live end-to-end trace (NOT LIVE, #222).** Live Azure Monitor alerts are no longer part of this bucket: the alerts in [Live alerts](#live-alerts-what-each-one-means-and-what-to-do) are live in dev, Terraform-managed in `apps/infrastructure/modules/monitoring/main.tf`. The live IoT Hub receiver is built and continues the device's trace (Bucket A). Still not live: the collector (`modules/native-otlp/`, count-guarded off by `enable_native_otlp = false`; no Container Apps environment exists in Terraform, and the collector has no ingress by design); a secure way for off-Azure Pis to reach it; onboarding writing `OTEL_EXPORTER_OTLP_ENDPOINT` to the Pi's env file (`apps/data-pusher/deploy/remote-install.sh` writes only the DPS scope, device id, state dir and controller URL); and the live proof that one reading's trace is queryable by TraceId in App Insights. The MG-24 bootstrap these were waiting on has landed; the open work is tracked in #222. The KQL and dashboard definitions below, and the KQL alerts under [Alerting Strategy](#alerting-strategy), are authored against the standard dimensions; queries over device spans return nothing until the collector is live.

> **Env var by runtime — the connection string is not shared with the edge services.** The Functions app reads the Azure-standard `APPLICATIONINSIGHTS_CONNECTION_STRING` (Terraform-managed via the Flex `site_config.application_insights_connection_string` field, which Azure surfaces to the host as this env var — not an app setting) from the environment — never hardcoded — because it exports straight to App Insights through the Azure Monitor exporter. The two Go edge services do **not** read the connection string at all: they select export-vs-no-op on the presence of `OTEL_EXPORTER_OTLP_ENDPOINT` and, when it is set, send OTLP to the collector. The **collector** does **not** use `APPLICATIONINSIGHTS_CONNECTION_STRING` either: under the native-OTLP path its `otlphttp` exporter authenticates to Azure Monitor via the `azure_auth` extension (explicit `https://monitor.azure.com/.default` scope) backed by a **user-assigned managed identity** (Entra-only), so neither tier carries the App Insights connection string on the Go path. (The connection string is used only by the Functions app, for its own Azure Monitor exporter.)

## Architecture

### **Three Pillars of Observability**

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│     TRACES      │    │     METRICS     │    │      LOGS       │
│                 │    │                 │    │                 │
│ Request flows   │    │ Performance     │    │ Structured      │
│ Distributed     │    │ counters        │    │ events          │
│ correlation     │    │ Custom metrics  │    │ Error details   │
│ Latency         │    │ System health   │    │ Debug info      │
└─────────────────┘    └─────────────────┘    └─────────────────┘
          │                       │                       │
          └───────────────────────┼───────────────────────┘
                                  ▼
                    ┌─────────────────────────────┐
                    │    Azure Application        │
                    │        Insights            │
                    │                            │
                    │  Unified correlation and   │
                    │      analysis platform    │
                    └─────────────────────────────┘
```

### **Correlation Strategy for Parallel Architecture**

Since MeatGeek V2 routes each reading down parallel paths (storage today, real-time planned), correlation is critical.

Target: the storage and real-time paths share one `correlation.id` for end-to-end tracing. Device-side injection is implemented (Bucket A): the data pusher puts the cook-scoped `correlation.id` and a per-message `traceparent` on every IoT Hub message, as the [`telemetry`](https://stevebargelt.github.io/meatgeekv2/#/view/telemetry/) view shows. On the backend, `broadcastTemperature` restores both onto its per-reading span (Bucket A, #222); the storage path has no Function, so nothing restores them there; see the [`observability`](https://stevebargelt.github.io/meatgeekv2/#/view/observability/) view for what exports telemetry today.

## Azure Monitor OpenTelemetry Distribution

### **Why Use Azure Monitor Distribution**

Instead of generic OpenTelemetry exporters, we use Azure Monitor's distribution for:

- ✅ **Pre-configured for Azure**: Optimized batching, compression, retry logic
- ✅ **Automatic correlation**: Built-in correlation between traces, metrics, and logs
- ✅ **Native integration**: Better performance with Application Insights  
- ✅ **Less configuration**: Reduces boilerplate setup code
- ✅ **Automatic dependency tracking**: CosmosDB, Event Hub, SignalR calls traced automatically

### **Implementation by Component**

#### **Azure Functions (TypeScript)**

```typescript
// apps/api/src/shared/telemetry/setup.ts
import { useAzureMonitor } from '@azure/monitor-opentelemetry';
import { Resource } from '@opentelemetry/resources';
import { SemanticResourceAttributes } from '@opentelemetry/semantic-conventions';

export function initializeTelemetry() {
  // Use Azure Monitor OpenTelemetry Distribution
  useAzureMonitor({
    azureMonitorExporterOptions: {
      connectionString: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    },
    resource: new Resource({
      [SemanticResourceAttributes.SERVICE_NAME]: 'meatgeek-api',
      [SemanticResourceAttributes.SERVICE_VERSION]: process.env.API_VERSION || '1.0.0',
      [SemanticResourceAttributes.DEPLOYMENT_ENVIRONMENT]: process.env.ENVIRONMENT || 'dev'
    }),
    // 50% trace sampling on the Functions app lives HERE, in the OTel
    // distribution, as a fixed-ratio sampler — NOT in host.json.
    samplingRatio: 0.5,
    enableLiveMetrics: true
  });
}
```

> **Where the 50% Functions sampling actually lives.** The Functions app samples at 50% via **`samplingRatio: 0.5`** in the `@azure/monitor-opentelemetry` `useAzureMonitor()` call above — a fixed-ratio OTel sampler. This is **not** configured through `host.json` adaptive sampling. The `logging.applicationInsights.samplingSettings` block in `apps/api/host.json` governs the *classic* Functions host SDK's adaptive sampling and does **not** control the OpenTelemetry distribution's trace sampler; the two are independent, and the OTel `samplingRatio` is the authoritative knob for OTel traces. The Go services (`data-pusher`, `device-controller`) use `AlwaysSample` — their telemetry volume is small enough that under-sampling would lose signal.

#### **Go services — `data-pusher` and `device-controller`**

Both Go services share one setup pattern. The canonical implementation is the tracing bootstrap at `apps/data-pusher/internal/telemetry/tracing.go`; `device-controller` mirrors it. The snippet below reflects the **shipped implementation** — an OTel `TracerProvider` with `AlwaysSample`, a swappable span exporter (a no-op exporter offline; an OTLP/HTTP exporter when `OTEL_EXPORTER_OTLP_ENDPOINT` is set), and W3C Trace Context set as the global propagator so the `traceparent` injected onto IoT Hub messages is continued downstream by the `broadcastTemperature` receiver. The OTLP exporter's operational target is the **OTel Collector** (set via `OTEL_EXPORTER_OTLP_ENDPOINT`), whose `otlphttp` exporter forwards to **Azure Monitor native OTLP ingestion** (via the `traces_endpoint` on a DCE + `azapi` DCR → workspace-based App Insights tables), authenticated by the `azure_auth` extension (explicit `https://monitor.azure.com/.default` scope) via a user-assigned managed identity — App Insights does not accept raw OTLP, so exporting straight at its ingestion endpoint does not deliver telemetry. The edges are unchanged by this: they still just set `OTEL_EXPORTER_OTLP_ENDPOINT`. The collector's native-OTLP leg is **authored + static-validated, not operational** (live proof MG-34-gated; see Bucket A/C).

```go
// apps/data-pusher/internal/telemetry/tracing.go
package telemetry

import (
    "context"
    "fmt"
    "os"
    "strings"

    "go.opentelemetry.io/otel"
    "go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
    "go.opentelemetry.io/otel/propagation"
    "go.opentelemetry.io/otel/sdk/resource"
    "go.opentelemetry.io/otel/sdk/trace"
    semconv "go.opentelemetry.io/otel/semconv/v1.24.0"
)

// SetupTracing initializes OpenTelemetry tracing with Azure Monitor.
func SetupTracing(ctx context.Context, _ string) (func(), error) {
    res, err := resource.New(ctx,
        resource.WithAttributes(
            semconv.ServiceName("meatgeek-pusher"),
            semconv.ServiceVersion("1.0.0"),
            semconv.ServiceInstanceID("meatgeek-pusher-1"),
        ),
    )
    if err != nil {
        return nil, fmt.Errorf("failed to create resource: %w", err)
    }

    var exporter trace.SpanExporter
    if strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")) != "" {
        // Real export path: an OTLP/HTTP span exporter. Its operational target
        // is the OTel Collector, named by OTEL_EXPORTER_OTLP_ENDPOINT; the
        // collector's otlphttp exporter forwards to Azure Monitor native OTLP
        // ingestion (DCE/DCR), authenticated by the azure_auth extension via a
        // user-assigned managed identity. (App Insights does not accept raw
        // OTLP, so pointing this exporter straight at the ingestion endpoint
        // does not deliver telemetry.) Export vs. no-op is selected SOLELY on
        // the presence of OTEL_EXPORTER_OTLP_ENDPOINT — no App Insights
        // connection string is ever read here, and the collector no longer uses
        // one either (managed-identity auth). Swappable by design until the
        // Azure Monitor Go exporter is GA.
        exporter, err = otlptracehttp.New(ctx) // reads endpoint from OTEL_EXPORTER_OTLP_ENDPOINT
        if err != nil {
            return nil, fmt.Errorf("failed to create exporter: %w", err)
        }
    } else {
        // Dev / offline mode — no OTLP endpoint configured, spans dropped locally.
        exporter = &noOpExporter{}
    }

    tp := trace.NewTracerProvider(
        trace.WithBatcher(exporter),
        trace.WithResource(res),
        trace.WithSampler(trace.AlwaysSample()), // volume is small; never under-sample
    )
    otel.SetTracerProvider(tp)

    // W3C Trace Context: makes the traceparent injected onto IoT Hub messages
    // interoperate with the downstream Functions / API layers.
    otel.SetTextMapPropagator(propagation.TraceContext{})

    return func() { _ = tp.Shutdown(context.Background()) }, nil
}
```

> **Status (MG-6, Bucket A — implemented):** the Go services ship an OTel `TracerProvider` with `AlwaysSample`, a swappable OTLP/HTTP span exporter (no-op offline; when configured, aimed at the OTel Collector via `OTEL_EXPORTER_OTLP_ENDPOINT`, whose `otlphttp` exporter forwards to Azure Monitor native OTLP ingestion (DCE + `azapi` DCR) authenticated by the `azure_auth` extension (explicit `https://monitor.azure.com/.default` scope) via a user-assigned managed identity — **authored + static-validated, not operational**; live proof MG-34-gated), and the W3C Trace Context propagator installed so a `traceparent` is injected onto outbound IoT Hub messages. The Functions layer continues it: `broadcastTemperature` starts its per-reading span under the message's `traceparent` (#222). The device spans are not exported yet (Bucket C). The OTLP endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT`) is supplied **via environment variables only** — with no hardcoded values; the edge services never read an App Insights connection string. Dimension placement differs by service: the environment-invariant dimensions (`service.name`, `component`, `environment`) are copied onto the OTel **resource** (so they ride every span/metric of that service); `data-pusher` attaches `device.id`/`cook.id`/`correlation.id`/`processing.path` **per span** when values exist, while `device-controller` stamps all six on its resource with `"none"` placeholders for the dimensions that have no device-level value (`cook.id`, `correlation.id`).

## Custom Dimensions Standard

### **The Six Standard Dimensions (target contract)**

These six keys are the **target** standard custom-dimension set that KQL, workbooks, and alerts are written against — MG-6 AC: *"Standard custom dimensions enforced everywhere."* They must be named exactly as below. How much of the set is actually present today varies by service and by dimension — do not assume all six on every span/metric:

- **Resource-level, always present (`service.name`, `component`, `environment`).** These environment-invariant dimensions are set on the OTel *resource*, so they ride every span and metric a service emits.
- **Per-span/per-reading, present when a live value exists (`device.id`, `cook.id`, `correlation.id`, `processing.path`).** `data-pusher` attaches these on individual spans when it has a value; `device-controller` stamps them on its resource but uses the `"none"` placeholder for `cook.id` and `correlation.id`, which have no device-level value (`processing.path` is fixed to `device`). So a key being *present* does not guarantee a *meaningful* value.
- **The realtime receiver restores them; other hops do not.** `broadcastTemperature` restores `correlation.id`/`traceparent` from each inbound message and stamps all six standard dimensions on its `broadcastTemperature reading` span (`extractCorrelation` / `getStandardDimensions` in `apps/api/src/shared/telemetry/correlation.ts`; the invocation id stands in when `correlation.id` is absent). The storage path has no Function, and the Function's other spans (owner lookup, SignalR push) do not carry them, so the standard set is **not** enforced across every hop.

```typescript
interface StandardDimensions {
  'device.id': string;        // e.g. "meatgeek3" — physical device identity
  'cook.id': string;          // e.g. "cook-abc-123", or "none" when no cook is active
  'correlation.id': string;   // W3C-trace-derived id joining every hop of one reading
  'processing.path': string;  // 'storage' | 'realtime' | 'api'
  'component': string;        // 'device' | 'iot-hub' | 'function' | 'client'
  'environment': string;      // 'dev' | 'staging' | 'prod'
}
```

Notes on the contract:

- **`correlation.id` is trace-context-derived.** It rides device→backend as the IoT Hub message property `correlation.id` (constant `CorrelationIDPropertyName = "correlation.id"` in `apps/data-pusher/internal/iothub/client.go`), alongside the injected `traceparent` (`TraceParentPropertyName = "traceparent"`). The receiving Function, `broadcastTemperature`, restores it onto its per-reading span with `extractCorrelation` (#222). MG-6 defines the target as **W3C Trace Context** propagation across `device-controller → data-pusher → IoT Hub → Functions → CosmosDB → SignalR`; today the device→IoT-Hub half emits the trace context and the receiver's per-reading span continues it; the device spans are not exported until the collector is live (Bucket C, #222), and the Cosmos DB and SignalR hops are not in the device's trace.
- **These six are the standard set — not the *only* attributes.** Individual spans still attach span-local detail (`sensor.type`, `temperature.value`, `message.type`, `message.count`, etc.). Those are useful extras but are **not** part of the enforced standard-dimension contract and must not be relied on as universally present. Earlier drafts of this doc also listed `user.id` and `message.type` as "standard" dimensions — they are **not** in the canonical six and have been demoted to optional span-local attributes.

### **Implementation Example**

```typescript
// libs/tracing/src/lib/correlation-helper.ts
export class CorrelationHelper {
  // Generate correlation ID for new temperature reading
  static generateCorrelationId(deviceId: string, timestamp: Date): string {
    const ts = timestamp.getTime().toString(36);
    const random = Math.random().toString(36).substring(2, 8);
    return `${deviceId}-${ts}-${random}`;
  }

  // Add the six standard dimensions to all telemetry
  static getStandardDimensions(context: {
    deviceId: string;
    cookId?: string;
    correlationId: string;
    processingPath: 'storage' | 'realtime' | 'api';
    component: string;
  }): Record<string, string> {
    return {
      'device.id': context.deviceId,
      'cook.id': context.cookId || 'none',
      'correlation.id': context.correlationId,
      'processing.path': context.processingPath,
      'component': context.component,
      'environment': process.env.ENVIRONMENT || 'dev'
    };
  }

  // Extract correlation ID from trace context
  static getCorrelationIdFromTrace(span: Span): string | null {
    return span.getContext().traceId || null;
  }
}
```

## Tracing Strategy

### **End-to-End Tracing Flow**

> **⚠️ Not yet operational end-to-end (Bucket C / MG-24-gated).** The target is one trace from the device through every backend hop. Only the device-side half is scaffolded today: `device-controller` and `data-pusher` mint a per-reading W3C trace and **inject a `traceparent` (and `correlation.id`) onto the outbound IoT Hub message** (Bucket A — implemented). On the backend, the live receiver `broadcastTemperature` continues the trace with one zero-length `broadcastTemperature reading` span per reading (#222; about half survive the Functions app's 50% sampling). The SignalR push and the Cosmos DB reads are **not** in the device's trace, and the device spans do not reach App Insights until the collector is live (Bucket C). So the end-to-end trace is **not yet live**.

The [`telemetry`](https://stevebargelt.github.io/meatgeekv2/#/view/telemetry/) view shows one reading's path and where `traceparent` and `correlation.id` ride on it; the [`observability`](https://stevebargelt.github.io/meatgeekv2/#/view/observability/) view shows where each service exports its telemetry.

### **Trace Implementation**

#### **Device Controller Tracing**

```go
// apps/device-controller/internal/sensors/rtd.go
func (r *RTD) ReadTemperatureWithTracing(ctx context.Context) (float64, error) {
    tracer := otel.Tracer("meatgeek.device-controller")
    
    return tracer.Start(ctx, "temperature.read", func(ctx context.Context, span trace.Span) (float64, error) {
        // Add standard attributes
        span.SetAttributes(
            attribute.String("device.id", r.deviceID),
            attribute.String("sensor.type", "rtd"),
            attribute.Int("sensor.channel", r.channel),
            attribute.String("component", "device"),
        )
        
        // Read temperature
        temp, err := r.readTemperature()
        if err != nil {
            span.RecordError(err)
            span.SetStatus(codes.Error, err.Error())
            return 0, err
        }
        
        // Record temperature as metric
        span.SetAttributes(
            attribute.Float64("temperature.value", temp),
            attribute.String("temperature.unit", "fahrenheit"),
        )
        
        return temp, nil
    })
}
```

#### **Azure Functions Tracing**

```typescript
// apps/api/src/functions/temperatures/broadcast-temperature.ts
export const broadcastTemperature: EventHubHandler = async (messages, context) => {
  const tracer = trace.getTracer('meatgeek.realtime');
  
  return tracer.startActiveSpan('temperature.broadcast.batch', async (batchSpan) => {
    const dimensions = CorrelationHelper.getStandardDimensions({
      deviceId: 'batch',
      processingPath: 'realtime',
      correlationId: context.invocationId,
      component: 'function'
    });
    
    batchSpan.setAttributes(dimensions);
    batchSpan.setAttributes({
      'message.count': messages.length,
      'function.type': 'realtime'
    });

    // Process each message with individual spans
    const promises = messages.map(async (eventData, index) => {
      return tracer.startActiveSpan(`temperature.broadcast.${index}`, async (msgSpan) => {
        try {
          // Extract correlation from message
          const correlationId = eventData.properties?.['correlation.id'] || 
                               eventData.applicationProperties?.['correlation.id'];
          
          const temp = EventDataAdapter.extractTemperatureData(eventData);
          const deviceMetadata = EventDataAdapter.getDeviceMetadata(eventData);
          
          const msgDimensions = CorrelationHelper.getStandardDimensions({
            deviceId: deviceMetadata.deviceId,
            cookId: temp.cookId,
            processingPath: 'realtime',
            messageType: 'temperature',
            correlationId: correlationId || context.invocationId,
            component: 'function'
          });
          
          msgSpan.setAttributes(msgDimensions);
          msgSpan.setAttributes({
            'temperature.smoker': temp.smokerTemp || 0,
            'temperature.food1': temp.food1Temp || 0,
            'processing.latency': Date.now() - temp.timestamp.getTime()
          });

          // Broadcast with tracing
          await signalRService.sendToGroupWithTracing(
            `device-${temp.deviceId}`, 
            'temperatureUpdate', 
            temp,
            msgSpan
          );

          msgSpan.addEvent('temperature.broadcasted');
        } catch (error) {
          msgSpan.recordException(error);
          msgSpan.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        }
      });
    });

    await Promise.all(promises);
    batchSpan.setAttributes({ 'broadcast.success_count': promises.length });
  });
};
```

## Metrics Strategy

### **Shipped metrics**

Recorded by the `api` Functions app through the global OpenTelemetry meter
(`meatgeek-api`) and exported by the Azure Monitor distro to `customMetrics`.
Metrics are pre-aggregated (one count/sum/min/max row per metric, attribute set
and minute) and are never sampled: the distro's `samplingRatio: 0.5` is a trace
sampler only, and the exporter stamps every metric envelope `sampleRate: 100`.

| Metric | Unit | Recorded by | Value | Attributes |
|---|---|---|---|---|
| `meatgeek.reading.push_lag_ms` | ms | `broadcastTemperature`, per reading pushed to an owner (HAR-150) | push time − the reading's timestamp (device clock) | none, or `negative: true` when the reading is ahead of the push time (recorded as 0) |
| `meatgeek.reading.hub_lag_ms` | ms | `broadcastTemperature`, per reading pushed to an owner that carries `iothub-enqueuedtime` (HAR-150) | `iothub-enqueuedtime` − the reading's timestamp | none, or `negative: true` when the reading is ahead of the hub time (recorded as 0) |
| `meatgeek.alert.accept_lag_ms` | ms | each target alert APNs accepts (#244) | APNs acceptance − the reach (device clock) | none, or `late: true` for a late reach |
| `meatgeek.trigger.invocations` | `{invocation}` | every non-HTTP trigger, per invocation (#578) | 1 | `trigger` (the Function name), `outcome`: `success` or `error` (the handler threw; a handler that catches its own failures, like `broadcastTemperature`, always reports `success`) |
| `meatgeek.trigger.duration_ms` | ms | the same, except an invocation whose start the clock could not read | the invocation's duration | the same |
| `meatgeek.apns.pushes` | `{push}` | each APNs push: a target alert, a Live Activity start or a broadcast to a Live Activity channel (#578); not the `apnsHealth` probe | 1 | `delivery` (`device` or `broadcast`), `push_type`, `outcome` (`accepted`, `rejected`, `error` when Apple never answered or no provider token), and on `rejected` Apple's `status` and `reason` |
| `meatgeek.apns.push_duration_ms` | ms | the same | from starting the push (provider token included) to Apple's answer | the same |

The names, units and attribute keys are listed once in code, in
`apps/api/src/shared/telemetry/metrics.ts` (`API_METRICS`); its spec reads them
back through an in-memory OpenTelemetry reader. HTTP routes are not in this
list: the host's request telemetry (`requests`, never excluded from sampling)
counts and times them.

The non-HTTP triggers are `broadcastTemperature`, `recordTargetsReached`,
`rollupTemperatures`, `deviceSilence`, `storageHeartbeat`,
`restartCookActivities` and `alarmNotifications`. Rate, errors and duration per
trigger and per APNs outcome, in App Insights → Logs:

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

For a counter, `total` is the number of invocations or pushes; for a
`*_ms` histogram, `avg_ms` is the mean duration.

Like the broadcaster's log line (MG-73 / HAR-60), these carry no device, user,
cook, device-token or channel attribute. The query for the three lag histograms is in
[the device runbook](../devices/runbook.md#measuring-latency). The pusher's
side of the cook round trip is a log field, not a metric: `applyLagMs` on the
"applied and reported desired properties" line, measured from the desired
`cookUpdatedAt` the API stamps on every cook PATCH (HAR-152).

### **Custom Metrics (target design)**

```typescript
// libs/tracing/src/lib/metrics.ts
import { metrics } from '@opentelemetry/api';

export class MeatGeekMetrics {
  private static meter = metrics.getMeter('meatgeek', '1.0.0');
  
  // Temperature metrics
  static temperatureGauge = this.meter.createUpDownCounter('meatgeek_temperature', {
    description: 'Current temperature readings',
    unit: 'fahrenheit'
  });
  
  static temperatureProcessingLatency = this.meter.createHistogram('meatgeek_processing_latency', {
    description: 'Time from sensor reading to client update',
    unit: 'milliseconds'
  });
  
  static cookSessionDuration = this.meter.createHistogram('meatgeek_cook_duration', {
    description: 'Duration of cook sessions',
    unit: 'minutes'
  });
  
  static deviceConnectivity = this.meter.createUpDownCounter('meatgeek_device_connectivity', {
    description: 'Device connectivity status (1=connected, 0=disconnected)'
  });

  // Record temperature with dimensions
  static recordTemperature(temp: number, sensor: string, deviceId: string, cookId?: string) {
    this.temperatureGauge.add(temp, {
      'sensor': sensor,
      'device.id': deviceId,
      'cook.id': cookId || 'none'
    });
  }
  
  // Record processing latency
  static recordProcessingLatency(latencyMs: number, path: 'storage' | 'realtime') {
    this.temperatureProcessingLatency.record(latencyMs, {
      'processing.path': path
    });
  }
}
```

## KQL Queries for Analysis

### **Reading spans from `broadcastTemperature` (runnable today)**

Each sampled reading lands as one `requests` row named `broadcastTemperature reading`. A CONSUMER span's row takes its `name` and `operation_Name` from the span's `ai.operation.name` attribute (the Azure Monitor exporter names only SERVER spans after the span itself), so the receiver sets that attribute; before #419 these rows had both empty.

```kql
requests
| where timestamp > ago(1h)
| where name == "broadcastTemperature reading"
| project timestamp, operation_Id, operation_ParentId, customDimensions
| take 5
```

Each row carries `device.id`, `correlation.id`, `cook.id` (`none` when the reading has no cook) and `processing.path=realtime` in `customDimensions`. When the message had a `traceparent`, `operation_Id` is its TraceId. About half the readings appear (50% sampling by TraceId).

### **End-to-End Trace Analysis**

> **⚠️ Backend half is not yet live (Bucket C / MG-24-gated).** This query assumes every hop's spans carry a shared `correlation.id` in App Insights. Today only the receiver's `broadcastTemperature reading` spans carry it in App Insights (#222). The device-side spans (`device-controller`, `data-pusher`) are not exported until the collector is live (Bucket C), and the `iot-hub`/downstream rows this query expects do not exist. Treat this KQL as authored-against-target, not runnable end-to-end yet.

```kql
// Trace a single temperature reading through both paths
let correlationId = "meatgeek3-abc123-456";
traces
| where customDimensions['correlation.id'] == correlationId
| project 
    timestamp,
    component = customDimensions['component'],
    processing_path = customDimensions['processing.path'],
    operation_Name,
    duration
| order by timestamp asc
| extend 
    path_latency = duration,
    total_latency = datetime_diff('millisecond', timestamp, first(timestamp))
```

### **Parallel Path Comparison**

```kql
// Compare storage vs real-time path performance
traces
| where customDimensions['message.type'] == 'temperature'
| where isnotempty(customDimensions['processing.path'])
| summarize 
    avg_latency = avg(duration),
    p95_latency = percentile(duration, 95),
    success_rate = countif(success == true) * 100.0 / count()
    by processing_path = tostring(customDimensions['processing.path'])
| order by processing_path
```

### **Cook Session Analysis**

```kql
// Analyze complete cook session traces
let cookId = "cook-abc-123";
traces
| where customDimensions['cook.id'] == cookId
| project 
    timestamp,
    component = customDimensions['component'],
    operation_Name,
    temperature_smoker = todouble(customDimensions['temperature.smoker']),
    duration
| order by timestamp asc
| extend cook_progress = row_number()
```

### **Device Health Monitoring**

Target design: nothing emits `meatgeek_device_connectivity` today, so this query returns nothing. Device silence during a cook is watched by the live [`device-silent-during-cook`](#device-silent-during-cook-severity-2) alert.

```kql
// Monitor device connectivity and performance
customMetrics
| where name == "meatgeek_device_connectivity"
| extend device_id = tostring(customDimensions['device.id'])
| summarize 
    connectivity_score = avg(value),
    last_seen = max(timestamp)
    by device_id
| where connectivity_score < 1.0 or last_seen < ago(5m)
```

## Dashboards and Alerts

### **1. System Overview Dashboard**

**Widgets:**
- **Path Health Comparison**: Storage vs Real-time success rates
- **End-to-End Latency**: P95 latency from device to client
- **Active Cook Sessions**: Current active cooks with temperature trends
- **Device Connectivity**: Real-time device status map
- **Error Rate by Component**: Error distribution across system

**KQL Queries:**
```kql
// Real-time system health
traces
| where timestamp > ago(5m)
| summarize 
    total_requests = count(),
    error_rate = countif(success != true) * 100.0 / count(),
    avg_latency = avg(duration)
    by bin(timestamp, 1m), component = tostring(customDimensions['component'])
```

### **2. Cook Session Analytics Dashboard**

**Widgets:**
- **Active Cook Details**: Live temperature charts per cook
- **Cook History**: Completed cook summaries
- **Temperature Trends**: Historical temperature patterns
- **Cook Performance**: Average cook times by meat type
- **User Engagement**: Cook interaction metrics

**KQL Queries:**
```kql
// Cook session temperature progression
customMetrics
| where name == "meatgeek_temperature"
| where customDimensions['cook.id'] != "none"
| extend 
    cook_id = tostring(customDimensions['cook.id']),
    sensor = tostring(customDimensions['sensor'])
| summarize avg(value) by bin(timestamp, 5m), cook_id, sensor
```

### **3. Device Performance Dashboard**

**Widgets:**
- **Device Status Grid**: All devices with health status
- **Temperature Sensor Health**: Individual sensor performance
- **Message Rate**: Telemetry rate per device
- **Network Connectivity**: Connection quality metrics
- **Hardware Metrics**: CPU, memory, disk usage on Raspberry Pi

### **4. Error Correlation Dashboard**

**Widgets:**
- **Error Distribution**: Errors by component and type
- **Failed Traces**: Incomplete end-to-end traces
- **Dependency Failures**: CosmosDB, SignalR, IoT Hub failures
- **Recovery Metrics**: Auto-recovery success rates

## Lock-screen activity: refused APNs channel calls (#329)

Each cook's lock-screen activity is fed through one APNs broadcast channel (`apps/api/src/functions/cooks/cook-activity.ts`). The API makes three channel calls: `create` (at `startCook`, on the first reading of a cook that has none, and at the 8-hour restart), `broadcast` (each update and the end), and `delete` (after the end). When Apple refuses one, or it gets no answer, the API logs one warning that starts with `activity channel call failed`:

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

A due update that fails before any channel call is one warning, `activity update failed cookId=<cook id> step=<unit|write> reason=<code>` from the reading stream (the device's unit could not be read, or the cook write after the send failed), or `activity update failed cookId=<cook id> reason=<APNS_..._missing>` when an APNs setting is missing. An update that is not due yet (the last accepted one is under a minute old) logs nothing.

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

## Live alerts: what each one means and what to do

These are the alerts live in dev today. All of them except the subscription budget are Terraform-managed in `apps/infrastructure/modules/monitoring/main.tf`; the subscription budget is created by an operator script, see [Budgets](#budgets). Every alert emails the action group `<prefix>-alerts` (in dev, `meatgeek-v2-dev-alerts`), except the resource-group budget, which emails the same address (`admin_email`) directly. The conditions below are copied from `main.tf`.

### `cosmos-429-rate` (severity 2)

- **Condition:** Cosmos `TotalRequests` with `StatusCode` = `429`, `Count` > `50` over a 15-minute window (`PT15M`), checked every 5 minutes (`PT5M`).
- **Means:** throttling is sustained, beyond the brief bursts a deploy's live acceptance suite causes, which the SDK retries. Dev runs on the Cosmos free tier at 400 RU/s, and single 429s there are normal.
- **Do:** check `NormalizedRUConsumption`, and the 429s split by collection and operation (`TotalRequests` split by `CollectionName` and `OperationType`, filtered to `StatusCode` 429). Check `function-failure-rate` for requests that failed after retries. Find the caller that is hot. Do not raise dev throughput; dev stays on the free tier.
- **Tuning evidence (HAR-155):** over 2026-11-16 to 2026-11-23, the old rule (any 429 in 5 minutes) would have fired 59 times and the new rule 0 times. The worst 15-minute window had 6 throttles.

### `function-failure-rate` (severity 2)

- **Condition:** App Insights `requests/failed`, `Count` > `5` over a 5-minute window (`PT5M`), checked every minute (`PT1M`).
- **Means:** the API is failing requests (5xx, or 4xx that App Insights counts as failed).
- **Do:** App Insights → Failures, grouped by operation name and result code. Check whether a deploy was running at the time: `gh run list --workflow "Deploy Dev App"`.

### `signalr-connection-failure-rate` (severity 2)

- **Condition:** SignalR `SystemErrors` (a percentage), `Maximum` > `5` over a 5-minute window (`PT5M`), checked every minute (`PT1M`).
- **Means:** the SignalR service itself is erroring, so live updates to the web app stop.
- **Do:** check the SignalR resource's Resource health, and its `allLogs` diagnostic logs in the Log Analytics workspace.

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

### `device-silent-during-cook` (severity 2)

- **Silent means:** the device holds a cook whose status is `active`, its IoT Hub twin says `Disconnected`, and IoT Hub last heard from it 10 or more minutes ago (or never). A device that is off between cooks holds no active cook, so it is never counted. A connected device is never silent, and a drop shorter than 10 minutes is a blip the pusher reconnects from (its queue sends what it buffered).
- **Signal:** the twin's `connectionState` and `lastActivityTime` (plus the reported-properties time), read the way `GET /devices` reads them (`apps/api/src/functions/devices/device-connection.ts`). The API timer `deviceSilence` (`apps/api/src/functions/devices/device-silence.ts`) runs every 5 minutes, lists the active cooks' devices from Cosmos (one cross-partition query) and logs one line to `FunctionAppLogs`: the counts, then the ids of the silent devices (#345), for example `deviceSilence activeCooks=2 silent=1 reporting=1 unknown=0 silentDevices=meatgeek-dev-simulated-smoker`. `silentDevices=` is empty when none is silent. It names no reporting device, and no cook or user id. The alert reads only `silent=`; the ids tell whoever gets the email which device to check (a test device's leftover cook, or the Pi).
- **Condition:** log search alert on the workspace. Query `FunctionAppLogs | where Message startswith "deviceSilence "`, the largest `silent=` in a 10-minute window (`PT10M`, two timer lines), evaluated every 5 minutes (`PT5M`), > `0`. Stateful (auto-mitigation on): one email when it fires, one when it resolves.
- **Means:** a cook is running and its device has stopped sending readings: the Pi lost power or network, or the pusher stopped. The alert fires about 15 to 25 minutes after the device goes quiet: 10 minutes before the device counts as silent, up to 5 more for the next timer line, then the next evaluation and the `FunctionAppLogs` ingestion delay.
- **Do:** open the app (or `GET /devices`) to see which device is disconnected. Check the Pi's power and network, then `sudo systemctl status meatgeek-pusher` on it. If the cook is over and the Pi was switched off, stop the cook in the app; the alert resolves once the `silent=1` lines have left the 10-minute window and Azure's later evaluations see no breach, so allow up to about 30 minutes. A forgotten active cook on a Pi that is off keeps this alert fired until the cook is stopped. If the line shows `unknown=` above 0, the API could not read those twins (see `GET /devices` logs); they are not counted as silent.
- **Blind spots:** the alert reads only lines that exist. If the timer stops running, or every run fails (`deviceSilence failed: active cooks not listed` in `FunctionAppLogs`), or the twins can't be read (`unknown=`), there is no `silent=` above 0 and a fired alert resolves. Nothing alerts on a missing line today; the `storageHeartbeat` line is the check that the timers run.
- **Assumes a fresh `lastActivityTime`:** a drop counts as a blip only while IoT Hub's last-activity time is under 10 minutes old when it starts. `device-connection.ts` records that `lastActivityTime` lags by minutes, and nobody has measured how far it lags during steady telemetry. If it lags 10 minutes or more, a short drop that a timer run happens to catch is counted as `silent=1` at once and the alert fires. The pull request for #231 has a dev check that measures the lag.
- **Why not the IoT Hub `Connections` log:** it has every disconnect, but a Pi switched off after a cook disconnects the same way, and the workspace cannot tell which devices have a cook running.
- **Proof:** not yet shown on dev; see the pull request for #231 for the steps.

### `role-assignment-write`, `user-assigned-identity-write`, `cosmos-sql-role-assignment-write` (activity log)

- **Condition:** an `Administrative` activity-log event in the workload resource group for, respectively, `Microsoft.Authorization/roleAssignments/write`, `Microsoft.ManagedIdentity/userAssignedIdentities/write`, and `Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments/write`.
- **Means:** an RBAC role assignment, a user-assigned identity, or a Cosmos data-plane role assignment was written in the resource group. These are expected when a Terraform apply adds one, and when the owner grants one by hand.
- **Do:** match the event's caller and time to an `Apply Dev Infrastructure` run (`gh run list --workflow "Apply Dev Infrastructure"`) or to a known manual grant. Anything else is out-of-band persistence; see the MG-23 context in [CI/CD — Dev infrastructure (MG-23)](../development/ci-cd.md#dev-infrastructure--automated-gitops-reconciliation-mg-23).

### Budgets

Two budgets, with different owners and scopes:

| Budget | Scope | Owner | Amount | Notifies |
|---|---|---|---|---|
| `<prefix>-budget` (`meatgeek-v2-dev-budget`) | the dev resource group only | Terraform, `modules/monitoring/main.tf` | `budget_limit`, 50 in dev | `admin_email` directly, Actual > 80% and > 100% |
| `meatgeek-v2-dev-credit-budget` | the whole subscription, other projects included | operator, `apps/infrastructure/scripts/subscription-spend-alert.sh ensure` | `MONTHLY_CREDIT` (default 200: the "$200 Azure credit" in `dev.tfvars`) | the action group `meatgeek-v2-dev-alerts`, Actual > 50%, > 80%, > 100% and Forecasted > 100% |

The subscription budget is the one that sees the credit run out. The credit is shared by everything in the subscription, so the resource-group budget cannot. Terraform does not own it: `manage_subscription_budget = false`, because the CI apply identity is scoped to `meatgeek-v2-dev-rg`. Its notifications go only to the action group, whose email `ingestion-cap-reached` proved (HAR-179), so there is one delivery path. A budget triggering that action group is a different trigger from a scheduled-query alert; it counts as proven once the forced breach below has delivered and been recorded on #225's pull request. The action group emails `admin_email`; the email names the budget and the threshold.

Cost data reaches budgets several hours late, and Azure evaluates them a few times a day, so an Actual alert can arrive after the spend that triggered it. That is why the 50% and Forecasted 100% thresholds exist: they arrive while there is still credit left.

- **Set up or change:** run as a subscription Owner, after the dev stack is applied (the action group must exist):
  `MONTHLY_CREDIT=<credit> bash apps/infrastructure/scripts/subscription-spend-alert.sh ensure`. It creates or updates the budget (adopting the one Terraform used to own, same name, and keeping an existing budget's start date, which Azure will not change), reads it back, and exits 1 if Azure stored anything else, an email recipient left on an adopted budget included. Rerun it when the credit changes. Find the monthly credit in the portal under Cost Management → Credits, or on the subscription's Overview page.
- **Prove it fires:** `MONTHLY_CREDIT=1 bash apps/infrastructure/scripts/subscription-spend-alert.sh ensure` (any subscription that has spent more than 1 this month is over every threshold), wait for the email from the action group (it can take up to a day), record when it arrived, then rerun `ensure` with the real credit. To test the action group alone, without the budget, use Monitor → Alerts → Action groups → `meatgeek-v2-dev-alerts` → Test.
- **Check the subscription is still enabled:** `bash apps/infrastructure/scripts/subscription-spend-alert.sh check-state`. It asks ARM now (`GET /subscriptions/<id>`); `az account show` prints the state cached at `az login`, which still says `Enabled` after Azure disables the subscription. Exit 0 means `Enabled`; exit 3 means anything else (`Disabled`, `Warned`, `PastDue`, `Deleted`), and it prints the state and the spending limit.
- **Do, when the subscription budget fires:** Cost Management → Cost analysis at subscription scope, grouped by resource group, then by resource: the spend may be in another project's resource group. At 100%, or Forecasted 100%, the credit is about to run out; with a spending limit on, Azure disables the subscription when it does, and every API call then returns 403. Stop or delete what is spending, or remove the spending limit (the owner's decision: it moves the cost to the card on file).
- **Do, when the subscription is disabled (`check-state` exits 3):** with a spending limit, it stays disabled until the credit resets at the start of the next billing period, unless the owner removes the limit (portal: Subscriptions → the subscription → Remove spending limit). After it is re-enabled, rerun `check-state`.
- **Do, when the resource-group budget fires:** Cost Management → Cost analysis, cost by resource, in `meatgeek-v2-dev-rg`.

## Alerting Strategy

The KQL alerts in this section are the target design and are not deployed; the live set is [Live alerts](#live-alerts-what-each-one-means-and-what-to-do) above.

### **Critical Alerts**

The former "Device disconnected" query read a `meatgeek_device_connectivity` metric that nothing emits. It is removed; the live [`device-silent-during-cook`](#device-silent-during-cook-severity-2) alert replaces it.

```kql
// High error rate in real-time path
traces
| where customDimensions['processing.path'] == "realtime"
| where timestamp > ago(5m)
| summarize error_rate = countif(success != true) * 100.0 / count()
| where error_rate > 10 // Alert if >10% error rate
```

```kql
// Temperature out of safe range
customMetrics
| where name == "meatgeek_temperature"
| where value > 500 or value < 32 // Dangerous temperatures
| where timestamp > ago(1m)
```

### **Warning Alerts**

```kql
// High latency in storage path
traces
| where customDimensions['processing.path'] == "storage"
| where duration > 5000 // >5 seconds
| where timestamp > ago(5m)
```

```kql
// Cook session without temperature updates
traces
| where customDimensions['cook.id'] != "none"
| where customDimensions['message.type'] == "temperature"
| summarize last_update = max(timestamp) by cook_id = tostring(customDimensions['cook.id'])
| where last_update < ago(2m) // No updates for 2+ minutes
```

## Sentry vs Application Insights: Ownership Boundary

Because lane 3 (native iOS) reports to **Sentry** and lanes 1–2 (backend, device, web) report to **Application Insights**, there is a hard ownership boundary. Keeping it hard is a feature, not a limitation — each tool owns the signal it is best at, and neither is asked to be the other.

| Signal | Owner | Never put it in |
| --- | --- | --- |
| Backend / device errors and exceptions (Go services, Functions) | **Application Insights** | Sentry |
| Server-side traces, dependencies, metrics, correlation | **Application Insights** | Sentry |
| Web (React) page views, browser exceptions, AJAX deps | **Application Insights** (JS SDK) | Sentry |
| **Mobile (native iOS) crashes, app hangs, release health, native stack traces** | **Sentry** | Application Insights |

Rules:

- **Backend errors → Application Insights. Mobile crashes → Sentry. Do not bridge them.** There is no automated forwarder that copies Sentry issues into App Insights or vice versa, and none should be built. A mobile crash is a Sentry issue; a Function throwing is an App Insights exception. Duplicating either across the boundary produces double-counted, half-correlated noise.
- The **only** sanctioned crossing of the boundary is a **human carrying a trace id** during a debugging session — see the join workflow below. That is deliberate manual correlation for a specific investigation, not a data pipeline.
- Do not give the iOS app an OTel or App Insights connection string, and do not add App Insights to the iOS app. The mobile lane is Sentry-only.

## Trace-ID Copy-Paste Join Workflow (mobile ↔ backend)

> **Not exercisable yet — this is the runbook for the *live* system.** The workflow below is the procedure you will follow once the system is deployed; **it cannot be run today.** It requires **both** prerequisites to ship: **(1)** the backend is deployed (Bucket C / **MG-24**) — until then the Functions app is not running, so there is no App Insights telemetry to query; and **(2)** the iOS app's Sentry client injects the outbound `traceparent` (**ticket #7**, a later phase — not yet implemented), so there is no mobile trace id to carry across. `operation_Id` correlation is the correct standard-distro mechanism and becomes the **live join key once both land** — it is target-until-deployed, consistent with the rest of this document. The steps stand as the reference procedure to follow then.

When a bug spans the mobile app and the backend (e.g. "I hit *Start Cook* on my phone and nothing happened"), the two halves live in two different tools. You will join them **manually** by carrying one id across the boundary. This works because the iOS client **will inject** a **W3C `traceparent`** on its outbound HTTP calls (ticket #7, once built), and the Functions app's default OTel propagator (in `@azure/monitor-opentelemetry`) **continues** that inbound HTTP trace rather than starting a new one — so the mobile trace id will land on the standard App Insights `operation_Id` automatically (see [Sentry — traceparent injection contract](#sentry-ios-lane) below). Full preservation *through* the backend (`Functions → CosmosDB → SignalR`) is not yet verified in a running system — there is no live backend until MG-24 — so once live the reliable join key is the inbound-request `operation_Id`.

Step by step (once both prerequisites above have shipped):

1. **Reproduce (or locate) the failing action in Sentry.** Open the Sentry issue / transaction for the mobile event. Sentry records the outbound request's trace context on the event.
2. **Copy the trace id.** From the Sentry event, copy the **trace id** (the 32-hex-char id, i.e. the middle field of the `traceparent` the client sent: `00-<trace-id>-<span-id>-01`). This is the join key.
3. **Switch to Application Insights** for the backend resource (lanes 1–2).
4. **Paste the trace id into a Transaction Search / Logs query.** Because the distro continues the inbound trace, the backend will surface it on the standard **`operation_Id`** dimension automatically — that becomes the live join key once the backend is deployed. (Restoring the same id onto the `correlation.id` custom dimension is *target* state: `extractCorrelation` runs only in the IoT Hub receiver `broadcastTemperature`, not on HTTP requests — see the Bucket-C caveats above. Match `correlation.id` too, but treat any hit on it as target-state, not guaranteed today.)

   ```kql
   // Backend half of a mobile-initiated request — paste the trace id from Sentry
   let traceId = "PASTE_TRACE_ID_FROM_SENTRY";
   union traces, requests, dependencies, exceptions
   // operation_Id is the LIVE match (distro continues the inbound HTTP trace).
   // correlation.id is TARGET-STATE for HTTP requests — extractCorrelation runs
   // only in the IoT Hub receiver; it may return nothing today.
   | where operation_Id == traceId
       or customDimensions['correlation.id'] == traceId
   | project timestamp, itemType, operation_Name,
             component = tostring(customDimensions['component']),
             processing_path = tostring(customDimensions['processing.path']),
             success, duration
   | order by timestamp asc
   ```

5. **Read the backend timeline.** Once live, that means the **inbound Functions request trace** the distro continues onto `operation_Id`, plus whatever the distribution auto-instruments **in-process** for that request (including any exception) — matched alongside the Sentry-side mobile view. The mobile symptom and the backend cause are correlated by hand, through the shared trace id. The **full** `device → iot-hub → function → downstream` hop timeline — every hop carrying the shared id — is **target-state**: the receiver continues the trace (#222), but the device spans need the live collector, so it is not available until Bucket C.
6. **Annotate both sides.** When you resolve it, note the trace id on both the Sentry issue and the App Insights investigation so the join is reproducible. The tools stay separate; the trace id is the durable link.

> The join key is the **W3C trace id**, surfaced on the backend as `operation_Id` (the distro continues the inbound trace); the matching `correlation.id` dimension is target-state until the restore helper is wired (Bucket C / MG-24). It is *not* a Sentry↔App-Insights integration and requires no cross-tool credentials — just copy-paste.

## Sentry (iOS lane)

Sentry is the observability backend for the **native iOS (Swift)** mobile app only. This lane is a **Phase 1 architecture-establishment** effort under MG-6 (Sentry Developer **free tier, $0**); the client SDK **implementation** is a later phase (ticket #7). The iOS app itself (`apps/ios`, goal HAR-157) has no Sentry SDK; the React Native app this lane first targeted was removed in HAR-71. This section documents what is **designable now** — the `traceparent` injection contract that makes the mobile↔backend join above work — and explicitly fences off what requires an **operator decision**.

### Designable now — `traceparent` injection contract

This contract can and should be nailed down now, independent of Sentry org/project shape:

- **Outbound injection (client).** Per this contract, once the client SDK is built (ticket #7) the iOS client **will inject** a **W3C `traceparent`** header on every outbound HTTP request to the backend, format `00-<trace-id>-<span-id>-<flags>`. The client **will derive** it from the active Sentry transaction and **will attach** it to the API request headers (Sentry Cocoa SDK network tracing with `tracePropagationTargets` scoped to the API host, or set explicitly if the SDK does not emit `traceparent` itself). This is the required behavior the client must satisfy, not a running claim today.
- **Backend preservation.** The Functions app runs W3C Trace Context propagation (the default OTel propagator in `@azure/monitor-opentelemetry`). It **continues** the incoming trace rather than starting a new one, so the mobile-originated `trace-id` lands on the standard App Insights **`operation_Id`** automatically — this is live distro behavior and needs no custom wiring. Two things are **not** yet operational: (1) restoring that id onto the **`correlation.id`** span dimension is scaffolding only — the `extractCorrelation` helper (same mechanism the device→IoT-Hub path documents via the `correlation.id` message property) is **not wired** into a running receiver (Bucket C / MG-24); and (2) preservation *through* `Functions → CosmosDB → SignalR` is a target that is **not yet verified in a running system** (no live backend until MG-24).
- **Join semantics.** The direct id match is on **`operation_Id`** — once the client injects it (ticket #7), the client's `trace-id` is what the distro will record there, so the copy-paste workflow above will need no translation table. Matching the same id on `correlation.id` becomes available once the restore helper is wired (target state, Bucket C / MG-24). Trace context is the contract; the two backends never talk to each other.
- **DSN management (contract, not values).** Each Sentry project/environment is addressed by a **DSN supplied via environment variable** (e.g. `SENTRY_DSN`), never hardcoded in the iOS app's source — the same env-var-only discipline the backend uses for `APPLICATIONINSIGHTS_CONNECTION_STRING`. The *number* of DSNs depends on the project-structure decision below.

### ⚠️ PENDING OPERATOR DECISION — Sentry org / project structure / DSN specifics

**Do not guess these.** The following are deliberately left unspecified until the operator chooses; MG-6 AC records this as decided "during implementation."

- **Sentry organization:** the org name / slug for the single-user free-tier org — **TBD by operator.**
- **Project structure — choose ONE model:**
  - **(a) One project + environments** — a single Sentry project with `environment` tags (`dev` / `staging` / `prod`). Fewer projects to manage; one DSN with per-environment tagging. **— or —**
  - **(b) One project per app** — a separate Sentry project per client app/surface. Cleaner per-app issue ownership and quota isolation; one DSN per project.
  - *The trade-off is issue/quota isolation (b) vs. management simplicity (a). No default is assumed here.*
- **DSN specifics:** the concrete DSN value(s) and how many exist follow directly from the model chosen above — **TBD by operator.** The *contract* (env-var-only, one DSN per project/environment addressed) is fixed; the *values and count* are not.
- **Free-tier quotas:** verify current error/transaction/replay quotas against the live Sentry pricing page at implementation time before committing to model (a) vs (b) — **operator to confirm.**

Until the operator records this decision, treat the project-structure and DSN details as **unresolved**; wire the Sentry Cocoa SDK against a single env-var DSN placeholder and finalize once the model is chosen.

## Benefits of This Observability Strategy

> These are the benefits at **full realization** of the strategy, not a claim that all of them are operational today. Device-side trace injection is live (Bucket A) and the Functions distro continues an inbound HTTP trace onto `operation_Id`; **cross-service correlation and complete end-to-end visibility across the parallel paths** land with the live IoT-Hub receiver + collector (Bucket C / MG-24).

### **For Development:**
- ✅ **Complete visibility** into parallel processing paths
- ✅ **Correlation across services** for debugging
- ✅ **Performance bottleneck identification**
- ✅ **Automatic dependency tracking**

### **For Operations:**
- ✅ **Proactive alerting** on system issues
- ✅ **Device health monitoring**
- ✅ **Cook session analytics**
- ✅ **Cost optimization** through metrics analysis

### **For Users:**
- ✅ **Improved reliability** through better monitoring
- ✅ **Faster issue resolution**
- ✅ **Performance optimization**
- ✅ **Enhanced user experience**

This comprehensive observability strategy ensures that the MeatGeek V2 system is fully monitored, easily debuggable, and continuously optimized for performance and reliability.