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
    /// asked before each export; a signed-out export is held, up to a limit,
    /// for the first export once signed in (`SignedOutHoldingExporter`).
    public convenience init(
        apiBaseURL: URL,
        resource: [String: String],
        accessToken: @escaping AccessTokenProvider
    ) {
        self.init(
            apiBaseURL: apiBaseURL,
            resource: resource,
            httpClient: BearerHTTPClient(accessToken: accessToken)
        )
    }

    /// As above, with the exporter's requests going to `httpClient`.
    init(apiBaseURL: URL, resource: [String: String], httpClient: any HTTPClient) {
        let reader = PeriodicMetricReaderBuilder(exporter: Self.exporter(apiBaseURL: apiBaseURL, httpClient: httpClient))
            .setInterval(timeInterval: Self.exportInterval)
            .build()
        provider = MeterProviderSdk.builder()
            .setResource(resource: Resource(attributes: resource.mapValues { AttributeValue.string($0) }))
            .registerMetricReader(reader: reader)
            // #763: OpenTelemetry Swift 3.0.0's ViewRegistry.findViews never
            // falls back to its default view, so with no view registered no
            // instrument gets any storage: everything recorded is dropped and
            // the reader never has anything to export. This view matches
            // every instrument and keeps the default aggregation (a sum for
            // the counter, the bucket advice below for each histogram).
            .registerView(
                selector: InstrumentSelector.builder().setInstrument(name: ".*").build(),
                view: View.builder().build()
            )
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

    /// The OTLP/HTTP exporter to `apiBaseURL`'s `/otlp/v1/metrics`, holding
    /// what a signed-out export could not send (#766).
    static func exporter(apiBaseURL: URL, httpClient: any HTTPClient) -> SignedOutHoldingExporter {
        let refusals = SignInRefusals(client: httpClient)
        let exporter = OtlpHttpMetricExporter(
            endpoint: TelemetryEndpoints.metrics(apiBaseURL: apiBaseURL),
            // The API takes protobuf only (JSON is a 415).
            config: OtlpConfiguration(exportAsJson: false),
            // #599: Azure Monitor's OTLP metrics ingestion wants delta
            // temporality, and the workspace's alert rules (PromQL) sum each
            // export's own counts. The SDK's default is cumulative.
            aggregationTemporalitySelector: AggregationTemporality.alwaysDelta(),
            httpClient: refusals,
            // Never headers from the process environment.
            envVarHeaders: nil,
            // The SDK's requeue keeps every failed batch, for any failure,
            // with no limit; SignedOutHoldingExporter holds instead.
            requeueOnFailure: false
        )
        return SignedOutHoldingExporter(exporter: exporter, refusals: refusals)
    }

    /// Collects and exports what was recorded now, without waiting for the
    /// reader's next tick.
    func forceFlush() -> ExportResult {
        provider.forceFlush()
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

/// #766: the metrics exporter, holding what an export refused because the
/// User is signed out could not send. Delta temporality resets each
/// instrument when the reader collects, so a batch the exporter drops is
/// gone; on a cold start that needs an interactive sign-in, the first exports
/// run before there is a token, and `app_launch_ms` was lost with them.
///
/// - Refused for having no token (`TokenProviderError.signInRequired`, so
///   nothing was sent): the batch is held, and goes out ahead of the next
///   one, in the same request, each point with the time window it was
///   measured in. The reader exports only when something was recorded; the
///   interactive sign-in that ends a signed-out spell records
///   `sign_in_success`, so the held batch is in the first export after it.
/// - Bounded: only the first `heldLimit` metrics of a signed-out spell are
///   held (the launch among them); later ones are dropped. A User who never
///   signs in holds no more than that. Held only in memory: a relaunch
///   starts with nothing held.
/// - Refused for any other reason (a 4xx, a 5xx, no network, a timeout): the
///   batch is dropped, and what was held with it. A batch the API rejected
///   would fail every export it rode in again.
final class SignedOutHoldingExporter: MetricExporter, @unchecked Sendable {
    // @unchecked: `held` is guarded by `lock`; the SDK's exporter is a
    // thread-safe class OpenTelemetry Swift does not mark Sendable.
    /// The most metrics held; each export has at most one per instrument.
    static let heldLimit = 20

    private let exporter: OtlpHttpMetricExporter
    private let refusals: SignInRefusals
    private let lock = NSLock()
    private var held: [MetricData] = []

    init(exporter: OtlpHttpMetricExporter, refusals: SignInRefusals) {
        self.exporter = exporter
        self.refusals = refusals
    }

    func export(metrics: [MetricData]) -> ExportResult {
        let sending = lock.withLock {
            let sending = held + metrics
            held = []
            return sending
        }
        // Forget a refusal noted after an earlier export gave up waiting.
        _ = refusals.take()
        let result = exporter.export(metrics: sending)
        if result == .failure, refusals.take() {
            lock.withLock { held = Array(sending.prefix(Self.heldLimit)) }
        }
        return result
    }

    func flush() -> ExportResult {
        exporter.flush()
    }

    func shutdown() -> ExportResult {
        exporter.shutdown()
    }

    func getAggregationTemporality(for instrument: InstrumentType) -> AggregationTemporality {
        exporter.getAggregationTemporality(for: instrument)
    }

    func getDefaultAggregation(for instrument: InstrumentType) -> Aggregation {
        exporter.getDefaultAggregation(for: instrument)
    }
}

/// The metrics exporter's HTTP client: passes each request to `client`, and
/// notes when one is refused because the User is signed out
/// (`TokenProviderError.signInRequired`, which `BearerHTTPClient` reports
/// before sending anything). The SDK's exporter reports every failure alike.
final class SignInRefusals: HTTPClient, @unchecked Sendable {
    // @unchecked: `refused` is guarded by `lock`; HTTPClient is not Sendable.
    private let client: any HTTPClient
    private let lock = NSLock()
    private var refused = false

    init(client: any HTTPClient) {
        self.client = client
    }

    /// Whether a request was refused for sign-in since the last call.
    func take() -> Bool {
        lock.withLock {
            defer { refused = false }
            return refused
        }
    }

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        client.send(request: request) { result in
            if case .failure(let error) = result {
                self.note(error)
            }
            completion(result)
        }
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        do {
            return try await client.send(request: request)
        } catch {
            note(error)
            throw error
        }
    }

    private func note(_ error: any Error) {
        if error as? TokenProviderError == .signInRequired {
            lock.withLock { refused = true }
        }
    }
}
