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
        for _ in 0..<SignedOutHoldingExporter.heldLimit {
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
            + Array(repeating: "app_foreground_ms", count: SignedOutHoldingExporter.heldLimit - 1)
            + ["sign_in_success"]
        #expect(sent.map(\.name) == expected)
    }

    /// A batch the API refused would fail every export it rode in again, so
    /// only a refusal for having no token holds one.
    @Test("a batch refused by the API, not for sign-in, is dropped as before")
    func refusedByAPIIsDropped() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: true)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        client.status = 503
        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)

        client.status = 200
        metrics.record(.foreground(milliseconds: 300))
        #expect(metrics.forceFlush() == .success)

        #expect(client.requests.count == 2)
        let request = try #require(client.requests.last)
        let sent = try ExportedMetrics.decode(request).resourceMetrics.flatMap(\.scopeMetrics).flatMap(\.metrics)
        #expect(sent.map(\.name) == ["app_foreground_ms"])
    }

    /// The API cannot say which metric it refused, so what was held goes
    /// with the batch it rode in.
    @Test("what was held is dropped with a batch the API refuses")
    func heldIsDroppedWithRefusedBatch() throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient(signedIn: false)
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(.launch(milliseconds: 1_200))
        #expect(metrics.forceFlush() == .failure)

        client.signedIn = true
        client.status = 503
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
    /// provider's error, the hold stops working and this test fails.
    @Test(
        "the real BearerHTTPClient's signed-out refusal is noted, and no other token failure is",
        arguments: [
            (TokenProviderError.signInRequired, true),
            (TokenProviderError.cancelled, false),
            (TokenProviderError.failed("no network"), false),
        ]
    )
    func bearerRefusalIsNoted(error: TokenProviderError, noted: Bool) async throws {
        let refusals = SignInRefusals(client: BearerHTTPClient(accessToken: { throw error }))
        let request = URLRequest(url: try #require(URL(string: "https://api.example.test/api/otlp/v1/metrics")))

        // The completion form is the one OtlpHttpMetricExporter calls.
        let failed = await withCheckedContinuation { continuation in
            refusals.send(request: request) { result in
                if case .failure = result {
                    continuation.resume(returning: true)
                } else {
                    continuation.resume(returning: false)
                }
            }
        }

        #expect(failed)
        #expect(refusals.take() == noted)
        #expect(refusals.take() == false)
    }
}

/// Stands in for `BearerHTTPClient` over the API's `exportMetrics` route
/// (`POST otlp/v1/metrics`, apps/api/src/functions/otlp/otlp-ingest.ts).
/// Signed out, a request is refused before it is sent, with what
/// `BearerHTTPClient` reports then: `TelemetryEndpoints.authorize` rethrows
/// the token provider's `TokenProviderError.signInRequired`. Signed in, the
/// route: a 415 for a body that is not `application/x-protobuf` or is encoded
/// other than gzip, otherwise `status`. Keeps every request it sends. Like
/// OpenTelemetry's `BaseHTTPClient`, a status outside 2xx is a failure, not a
/// response.
private final class RecordingHTTPClient: HTTPClient, @unchecked Sendable {
    struct Refused: Error { let statusCode: Int }

    private let lock = NSLock()
    private var sent: [URLRequest] = []
    private var isSignedIn: Bool
    private var answerStatus = 200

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

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        completion(Result { try self.answer(request) })
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        try answer(request)
    }

    private func answer(_ request: URLRequest) throws -> HTTPURLResponse {
        guard signedIn else { throw TokenProviderError.signInRequired }
        lock.withLock { sent.append(request) }
        let encoding = request.value(forHTTPHeaderField: "Content-Encoding")?.lowercased() ?? "identity"
        let accepted = request.value(forHTTPHeaderField: "Content-Type") == "application/x-protobuf"
            && (encoding == "identity" || encoding == "gzip")
        guard accepted else { throw Refused(statusCode: 415) }
        let status = status
        guard (200..<300).contains(status) else { throw Refused(statusCode: status) }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)
        else { throw Refused(statusCode: 400) }
        return response
    }
}
