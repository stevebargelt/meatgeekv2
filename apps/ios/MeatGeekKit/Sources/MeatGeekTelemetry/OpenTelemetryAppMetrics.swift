import Foundation
public import MeatGeekKit
@preconcurrency import OpenTelemetryApi
@preconcurrency import OpenTelemetryProtocolExporterCommon
@preconcurrency import OpenTelemetryProtocolExporterHttp
@preconcurrency import OpenTelemetrySdk

/// #597 (#433 decision 9): the app's `AppMetrics`. Each `AppMetric` goes to
/// an OpenTelemetry instrument, and every `exportInterval` what they hold is
/// exported as OTLP/HTTP protobuf to the API's `/otlp/v1/metrics` (#595) with
/// the User's bearer token; the API sets `service.name` and forwards them to
/// Azure Monitor. Attribute keys are ones the API's scrub keeps
/// (apps/api/src/functions/otlp/otlp-scrub.ts): `error.type` and `meatgeek.*`.
///
/// | Metric | Instrument | Unit | Attributes |
/// |---|---|---|---|
/// | `app_launch_ms` | histogram | ms | |
/// | `app_foreground_ms` | histogram | ms | |
/// | `app_errors` | counter | | `meatgeek.operation_id`, `error.type` |
/// | `sign_in_success` | histogram of 1 and 0 (its mean is the success rate) | | |
/// | `reading_to_screen_ms` | histogram | ms | |
///
/// In UI-test mode nothing makes one and nothing is exported.
public final class OpenTelemetryAppMetrics: AppMetrics, @unchecked Sendable {
    // @unchecked: the SDK's provider and instruments are thread-safe classes
    // that OpenTelemetry Swift does not mark Sendable; all are set once in init.
    /// Held so its periodic reader keeps exporting for the app's lifetime.
    private let provider: MeterProviderSdk
    private let launch: DoubleHistogramMeterSdk
    private let foreground: DoubleHistogramMeterSdk
    private let errors: LongCounterSdk
    private let signIn: DoubleHistogramMeterSdk
    private let readingToScreen: DoubleHistogramMeterSdk

    /// Histogram buckets for the millisecond durations. 10 000 is one: the
    /// Reading-to-screen objective is 95% within 10 s (#433 decision 10).
    static let millisecondBuckets: [Double] = [100, 250, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 60_000]

    /// How often what was recorded is exported.
    static let exportInterval: TimeInterval = 30

    /// Starts exporting to `apiBaseURL`'s `/otlp/v1/metrics`. `resource` goes
    /// on every metric (`TelemetryResource.attributes`). `accessToken` is
    /// asked before each export; a signed-out export is dropped.
    public init(
        apiBaseURL: URL,
        resource: [String: String],
        accessToken: @escaping AccessTokenProvider
    ) {
        let reader = PeriodicMetricReaderBuilder(exporter: Self.exporter(apiBaseURL: apiBaseURL, accessToken: accessToken))
            .setInterval(timeInterval: Self.exportInterval)
            .build()
        provider = MeterProviderSdk.builder()
            .setResource(resource: Resource(attributes: resource.mapValues { AttributeValue.string($0) }))
            .registerMetricReader(reader: reader)
            .build()
        let meter = provider.get(name: "meatgeek-ios")
        func milliseconds(_ name: String) -> DoubleHistogramMeterSdk {
            meter.histogramBuilder(name: name)
                .setUnit("ms")
                .setExplicitBucketBoundariesAdvice(Self.millisecondBuckets)
                .build()
        }
        launch = milliseconds("app_launch_ms")
        foreground = milliseconds("app_foreground_ms")
        readingToScreen = milliseconds("reading_to_screen_ms")
        errors = meter.counterBuilder(name: "app_errors").build()
        signIn = meter.histogramBuilder(name: "sign_in_success")
            .setExplicitBucketBoundariesAdvice([0.5])
            .build()
    }

    /// The OTLP/HTTP exporter to `apiBaseURL`'s `/otlp/v1/metrics`.
    static func exporter(apiBaseURL: URL, accessToken: @escaping AccessTokenProvider) -> OtlpHttpMetricExporter {
        OtlpHttpMetricExporter(
            endpoint: TelemetryEndpoints.metrics(apiBaseURL: apiBaseURL),
            // The API takes protobuf only (JSON is a 415).
            config: OtlpConfiguration(exportAsJson: false),
            // #599: Azure Monitor's OTLP metrics ingestion wants delta
            // temporality, and the workspace's alert rules (PromQL) sum each
            // export's own counts. The SDK's default is cumulative.
            aggregationTemporalitySelector: AggregationTemporality.alwaysDelta(),
            httpClient: BearerHTTPClient(accessToken: accessToken),
            // Never headers from the process environment.
            envVarHeaders: nil,
            // A refused export (signed out, 4xx) is dropped, not queued forever.
            requeueOnFailure: false
        )
    }

    public func record(_ metric: AppMetric) {
        switch metric {
        case .launch(let milliseconds):
            launch.record(value: milliseconds)
        case .foreground(let milliseconds):
            foreground.record(value: milliseconds)
        case .apiError(let operationID, let errorType):
            errors.add(value: 1, attributes: [
                "meatgeek.operation_id": .string(operationID),
                "error.type": .string(errorType),
            ])
        case .signIn(let succeeded):
            signIn.record(value: succeeded ? 1 : 0)
        case .readingToScreen(let milliseconds):
            readingToScreen.record(value: milliseconds)
        }
    }
}
