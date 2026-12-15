import Foundation
import MeatGeekKit
@testable import MeatGeekTelemetry
@preconcurrency import OpenTelemetryProtocolExporterCommon
@preconcurrency import OpenTelemetryProtocolExporterHttp
@preconcurrency import OpenTelemetrySdk
import SwiftProtobuf
import Testing

/// #599: the app's metrics go to Azure Monitor's OTLP ingestion, which wants
/// delta temporality, and the `ios-rum` alert rules sum each export's own
/// counts over their window. A cumulative export (the SDK's default) would
/// make those sums count every earlier sign-in and Reading again.
@Suite("app metrics export")
struct OpenTelemetryAppMetricsExportTests {
    @Test(
        "the exporter asks for delta temporality for the instruments the app records",
        arguments: [InstrumentType.histogram, .counter]
    )
    func exportsDelta(instrument: InstrumentType) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let exporter = OpenTelemetryAppMetrics.exporter(apiBaseURL: apiBaseURL, httpClient: RecordingHTTPClient())
        #expect(exporter.getAggregationTemporality(for: instrument) == .delta)
    }

    /// #763: the live proof's signed-in app sent traces to dev but never one
    /// metrics export. With no view registered, OpenTelemetry Swift gave the
    /// instruments no storage, so every collect was empty and nothing went out.
    /// What is sent is decoded too: the `ios-rum` alert rules (#599, #742)
    /// read these names, delta points and bucket bounds. `forceFlush()` stands
    /// in for the reader's 30 s tick (no test waits on real time).
    @Test(
        "a recorded metric is POSTed to the API's /otlp/v1/metrics with its name, delta temporality and buckets",
        arguments: [
            ExportCase(metric: .launch(milliseconds: 1_200), name: "app_launch_ms", shape: .histogram(bounds: OpenTelemetryAppMetrics.millisecondBuckets)),
            ExportCase(metric: .foreground(milliseconds: 300), name: "app_foreground_ms", shape: .histogram(bounds: OpenTelemetryAppMetrics.millisecondBuckets)),
            ExportCase(metric: .apiError(operationID: "getCook", errorType: "500"), name: "app_errors", shape: .monotonicSum),
            ExportCase(metric: .signIn(succeeded: true), name: "sign_in_success", shape: .histogram(bounds: [0.5])),
            ExportCase(metric: .readingToScreen(milliseconds: 2_500), name: "reading_to_screen_ms", shape: .histogram(bounds: OpenTelemetryAppMetrics.millisecondBuckets)),
        ]
    )
    func postsRecordedMetric(export: ExportCase) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient()
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(export.metric)
        let result = metrics.forceFlush()

        #expect(result == .success)
        let requests = client.requests
        #expect(requests.count == 1)
        let request = try #require(requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "https://api.example.test/api/otlp/v1/metrics")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/x-protobuf")

        let sent = try ExportedMetrics.decode(request)
        let metric = try #require(sent.resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics).only)
        #expect(metric.name == export.name)
        switch (export.shape, metric.data) {
        case (.histogram(let bounds), .histogram(let histogram)):
            #expect(histogram.aggregationTemporality == .delta)
            #expect(histogram.dataPoints.map(\.explicitBounds) == [bounds])
            #expect(histogram.dataPoints.map(\.count) == [1])
        case (.monotonicSum, .sum(let sum)):
            #expect(sum.aggregationTemporality == .delta)
            #expect(sum.isMonotonic)
            #expect(sum.dataPoints.map(\.asInt) == [1])
        default:
            Issue.record("\(export.name) was sent as \(String(describing: metric.data))")
        }
    }
}

/// One metric the app records and what the API should receive for it.
struct ExportCase: Sendable, CustomTestStringConvertible {
    enum Shape: Sendable {
        case histogram(bounds: [Double])
        case monotonicSum
    }

    let metric: AppMetric
    let name: String
    let shape: Shape

    var testDescription: String { name }
}

/// Reads the `ExportMetricsServiceRequest` the exporter sent, gzipped or not.
private enum ExportedMetrics {
    struct Undecodable: Error {}

    static func decode(_ request: URLRequest) throws -> Opentelemetry_Proto_Collector_Metrics_V1_ExportMetricsServiceRequest {
        guard let body = request.httpBody else { throw Undecodable() }
        let bytes = request.value(forHTTPHeaderField: "Content-Encoding") == "gzip" ? try gunzip(body) : body
        return try Opentelemetry_Proto_Collector_Metrics_V1_ExportMetricsServiceRequest(serializedBytes: bytes)
    }

    /// The exporter's gzip has a 10-byte header (no optional fields) and an
    /// 8-byte trailer around raw deflate.
    private static func gunzip(_ data: Data) throws -> Data {
        guard data.count > 18, data.prefix(4) == Data([0x1f, 0x8b, 0x08, 0x00]) else { throw Undecodable() }
        let deflated = NSData(data: data.dropFirst(10).dropLast(8))
        return try deflated.decompressed(using: .zlib) as Data
    }
}

private extension Array {
    /// The one element, or nil when there are none or several.
    var only: Element? { count == 1 ? first : nil }
}

/// #766: on a cold start that needs an interactive sign-in, the first exports
/// run before there is a token. Delta temporality resets each instrument at
/// collect time, so a refused batch that is dropped is gone, and the launch
/// time with it. `.signIn(succeeded: true)` is what `SessionModel` records
/// when that sign-in succeeds, so it is in the first export after it.
@Suite("app metrics recorded before sign-in")
struct OpenTelemetryAppMetricsSignedOutTests {
    @Test("app_launch_ms refused for having no token is in the first export once signed in")
    func launchSurvivesSignedOutExport() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: false)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)
        #expect(client.requests.isEmpty)

        client.signedIn = true
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .success)

        let request = try #require(client.requests.only)
        let sent = try ExportedMetrics.decode(request).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(sent.map(\.name) == ["app_launch_ms", "sign_in_success"])
        let launch = try #require(sent.first { $0.name == "app_launch_ms" })
        guard case .histogram(let histogram) = launch.data else {
            Issue.record("app_launch_ms was sent as \(String(describing: launch.data))")
            return
        }
        #expect(histogram.aggregationTemporality == .delta)
        #expect(histogram.dataPoints.map(\.count) == [1])
        #expect(histogram.dataPoints.map(\.sum) == [1_200])
    }

    /// A User who never signs in: what is held stops growing at the limit,
    /// and the earliest (the launch) is what is kept.
    @Test("a signed-out spell holds at most heldLimit metrics, the earliest")
    func holdIsBounded() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: false)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)
        for _ in 0..<HoldingMetricExporter.heldLimit {
            metrics.record(.foreground(milliseconds: 300))
            #expect(metrics.forceFlush() == .failure)
        }
        #expect(client.requests.isEmpty)

        client.signedIn = true
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .success)

        let request = try #require(client.requests.only)
        let sent = try ExportedMetrics.decode(request).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        let expected = ["app_launch_ms"]
            + Array(repeating: "app_foreground_ms", count: HoldingMetricExporter.heldLimit - 1)
            + ["sign_in_success"]
        #expect(sent.map(\.name) == expected)
    }

    /// A batch the API refused would fail every export it rode in again, so
    /// a 4xx other than 408, 429 and 499 drops it.
    @Test("a batch the API rejects with a 4xx is dropped, not resent", arguments: [400, 401, 403, 404, 413, 415, 422])
    func rejectedByAPIIsDropped(status: Int) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: true)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        client.status = status
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .failure)

        client.status = 200
        metrics.record(.foreground(milliseconds: 300))
        #expect(metrics.forceFlush() == .success)

        #expect(client.requests.count == 2)
        let request = try #require(client.requests.last)
        let sent = try ExportedMetrics.decode(request).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(sent.map(\.name) == ["app_foreground_ms"])
    }

    /// The API cannot say which metric it rejected, so what was held goes
    /// with the batch it rode in.
    @Test("what was held is dropped with a batch the API rejects")
    func heldIsDroppedWithRejectedBatch() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: false)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)

        client.signedIn = true
        client.status = 400
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .failure)

        client.status = 200
        metrics.record(.foreground(milliseconds: 300))
        #expect(metrics.forceFlush() == .success)

        #expect(client.requests.count == 2)
        let refused = try #require(client.requests.first)
        let refusedNames = try ExportedMetrics.decode(refused).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics).map(\.name)
        #expect(refusedNames == ["app_launch_ms", "sign_in_success"])
        let request = try #require(client.requests.last)
        let sent = try ExportedMetrics.decode(request).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(sent.map(\.name) == ["app_foreground_ms"])
    }

    /// The tests above stand `RecordingHTTPClient` in for `BearerHTTPClient`.
    /// This one runs the real client, so if it ever wraps the token
    /// provider's error, the hold stops working and this test fails. None of
    /// these sent anything, so none is a batch the API rejected.
    @Test(
        "the real BearerHTTPClient's token failures are noted as signed out or worth resending",
        arguments: [
            (TokenProviderError.signInRequired, ExportFailure.signedOut),
            (TokenProviderError.cancelled, ExportFailure.resendable),
            (TokenProviderError.failed("no network"), ExportFailure.resendable),
        ]
    )
    func bearerRefusalIsNoted(error: TokenProviderError, noted: ExportFailure) async throws {
        let failures = ExportFailures(client: BearerHTTPClient(accessToken: { throw error }))
        let request = URLRequest(url: try #require(URL(string: "https://api.example.test/api/otlp/v1/metrics")))

        // The completion form is the one OtlpHttpMetricExporter calls.
        let failed = await withCheckedContinuation { continuation in
            failures.send(request: request) { result in
                if case .failure = result {
                    continuation.resume(returning: true)
                } else {
                    continuation.resume(returning: false)
                }
            }
        }

        #expect(failed)
        #expect(failures.take() == noted)
        #expect(failures.take() == nil)
    }
}

/// #974: the live proof's first export after its sign-in reached a Function
/// App instance as it started, and timed out (a 499 in dev's request log).
/// That export carried `sign_in_success` and the launch held while signed
/// out; dropping it lost both. A failure a resend can fix holds the batch.
@Suite("app metrics whose export failed in a way a resend can fix")
struct OpenTelemetryAppMetricsResendTests {
    /// How the first export fails, and how `BearerHTTPClient` reports it.
    struct Failure: Sendable, CustomTestStringConvertible {
        let testDescription: String
        let error: URLError

        static func status(_ code: Int) -> Failure {
            Failure(testDescription: "HTTP \(code)", error: BearerHTTPClient.statusError(code))
        }

        static func transport(_ code: URLError.Code, _ name: String) -> Failure {
            Failure(testDescription: name, error: URLError(code))
        }
    }

    static let resendable: [Failure] = [
        .transport(.timedOut, "a timeout"),
        .transport(.networkConnectionLost, "a dropped connection"),
        .transport(.notConnectedToInternet, "no network"),
        .transport(.cannotConnectToHost, "a refused connection"),
        .status(408), .status(429), .status(499),
        .status(500), .status(502), .status(503), .status(504),
    ]

    @Test("sign_in_success in a failed export is in the next one, with its own time window", arguments: resendable)
    func failedBatchIsResent(failure: Failure) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: true)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        client.failure = failure.error
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .failure)

        client.failure = nil
        metrics.record(.foreground(milliseconds: 300))
        #expect(metrics.forceFlush() == .success)

        #expect(client.requests.count == 2)
        let failed = try ExportedMetrics.decode(try #require(client.requests.first))
            .resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        let resent = try ExportedMetrics.decode(try #require(client.requests.last))
            .resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(resent.map(\.name) == ["sign_in_success", "app_foreground_ms"])
        let first = try #require(failed.first { $0.name == "sign_in_success" })
        let again = try #require(resent.first { $0.name == "sign_in_success" })
        let firstPoints = try histogramPoints(first)
        let againPoints = try histogramPoints(again)
        #expect(againPoints.map(\.count) == [1])
        #expect(againPoints.map(\.sum) == [1])
        #expect(againPoints.map(\.startTimeUnixNano) == firstPoints.map(\.startTimeUnixNano))
        #expect(againPoints.map(\.timeUnixNano) == firstPoints.map(\.timeUnixNano))
        let foreground = try histogramPoints(try #require(resent.first { $0.name == "app_foreground_ms" }))
        #expect(foreground.map(\.startTimeUnixNano) != againPoints.map(\.startTimeUnixNano))
    }

    /// The run 2 path: the launch held while signed out and the sign-in both
    /// ride the export that failed, and both reach the next one.
    @Test("the launch held while signed out survives the first signed-in export failing too")
    func heldLaunchSurvivesResendableFailure() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: false)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)

        client.signedIn = true
        client.failure = BearerHTTPClient.statusError(499)
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .failure)

        client.failure = nil
        metrics.record(.readingToScreen(milliseconds: 2_500))
        #expect(metrics.forceFlush() == .success)

        #expect(client.requests.count == 2)
        let sent = try ExportedMetrics.decode(try #require(client.requests.last))
            .resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(sent.map(\.name) == ["app_launch_ms", "sign_in_success", "reading_to_screen_ms"])
    }

    /// A long outage: what is held stops growing at the limit, and the
    /// earliest (the sign-in) is what is kept.
    @Test("repeated failures a resend can fix hold at most heldLimit metrics, the earliest", arguments: resendable)
    func holdIsBounded(failure: Failure) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: true)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        client.failure = failure.error
        metrics.record(.signIn(succeeded: true))
        #expect(metrics.forceFlush() == .failure)
        for _ in 0..<(HoldingMetricExporter.heldLimit + 5) {
            metrics.record(.foreground(milliseconds: 300))
            #expect(metrics.forceFlush() == .failure)
        }

        client.failure = nil
        metrics.record(.readingToScreen(milliseconds: 2_500))
        #expect(metrics.forceFlush() == .success)

        let sent = try ExportedMetrics.decode(try #require(client.requests.last))
            .resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        let expected = ["sign_in_success"]
            + Array(repeating: "app_foreground_ms", count: HoldingMetricExporter.heldLimit - 1)
            + ["reading_to_screen_ms"]
        #expect(sent.map(\.name) == expected)
    }

    /// The HTTP status a failed response carries, as `BearerHTTPClient`
    /// throws it, and nothing for a failure that never got one.
    @Test("an HTTP status is read back from BearerHTTPClient's error")
    func statusIsReadBack() {
        #expect(ExportFailure(BearerHTTPClient.statusError(400)) == .rejected)
        #expect(ExportFailure(BearerHTTPClient.statusError(429)) == .resendable)
        #expect(ExportFailure(URLError(.badServerResponse)) == .resendable)
        #expect(ExportFailure(TokenProviderError.signInRequired) == .signedOut)
    }

    private func histogramPoints(
        _ metric: Opentelemetry_Proto_Metrics_V1_Metric
    ) throws -> [Opentelemetry_Proto_Metrics_V1_HistogramDataPoint] {
        guard case .histogram(let histogram) = metric.data else {
            Issue.record("\(metric.name) was sent as \(String(describing: metric.data))")
            return []
        }
        return histogram.dataPoints
    }
}

/// Stands in for `BearerHTTPClient` over the API's `exportMetrics` route
/// (`POST otlp/v1/metrics`, apps/api/src/functions/otlp/otlp-ingest.ts).
/// Signed out, a request is refused before it is sent, with what
/// `BearerHTTPClient` reports then: `TelemetryEndpoints.authorize` rethrows
/// the token provider's `TokenProviderError.signInRequired`. Signed in, the
/// route: a 415 for a body that is not `application/x-protobuf` or is encoded
/// other than gzip, otherwise `status`; or, when `failure` is set, the
/// request is sent and fails with it (a timeout, a dropped connection). Keeps
/// every request it sends. Like `BearerHTTPClient`, a status outside 2xx is
/// a failure (`BearerHTTPClient.statusError`), not a response.
private final class RecordingHTTPClient: HTTPClient, @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [URLRequest] = []
    private var isSignedIn: Bool
    private var answerStatus = 200
    private var sendFailure: URLError?

    init(signedIn: Bool = true) {
        isSignedIn = signedIn
    }

    var requests: [URLRequest] {
        lock.withLock { sent }
    }

    var signedIn: Bool {
        get { lock.withLock { isSignedIn } }
        set { lock.withLock { isSignedIn = newValue } }
    }

    /// What the route answers an accepted body with.
    var status: Int {
        get { lock.withLock { answerStatus } }
        set { lock.withLock { answerStatus = newValue } }
    }

    /// How a sent request fails before any response, or nil to answer it.
    var failure: URLError? {
        get { lock.withLock { sendFailure } }
        set { lock.withLock { sendFailure = newValue } }
    }

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        completion(Result { try self.answer(request) })
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        try answer(request)
    }

    private func answer(_ request: URLRequest) throws -> HTTPURLResponse {
        guard signedIn else { throw TokenProviderError.signInRequired }
        lock.withLock { sent.append(request) }
        if let failure { throw failure }
        let encoding = request.value(forHTTPHeaderField: "Content-Encoding")?.lowercased() ?? "identity"
        let accepted = request.value(forHTTPHeaderField: "Content-Type") == "application/x-protobuf"
            && (encoding == "identity" || encoding == "gzip")
        guard accepted else { throw BearerHTTPClient.statusError(415) }
        let status = status
        guard (200..<300).contains(status) else { throw BearerHTTPClient.statusError(status) }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)
        else { throw URLError(.badURL) }
        return response
    }
}
