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

/// Stands in for the API's `exportMetrics` route (`POST otlp/v1/metrics`,
/// apps/api/src/functions/otlp/otlp-ingest.ts) below the bearer layer: a 415
/// for a body that is not `application/x-protobuf` or is encoded other than
/// gzip, otherwise a 200. Keeps every request. Like OpenTelemetry's
/// `BaseHTTPClient`, a status outside 2xx is a failure, not a response.
private final class RecordingHTTPClient: HTTPClient, @unchecked Sendable {
    struct Refused: Error { let statusCode: Int }

    private let lock = NSLock()
    private var sent: [URLRequest] = []

    var requests: [URLRequest] {
        lock.withLock { sent }
    }

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        completion(Result { try self.answer(request) })
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        try answer(request)
    }

    private func answer(_ request: URLRequest) throws -> HTTPURLResponse {
        lock.withLock { sent.append(request) }
        let encoding = request.value(forHTTPHeaderField: "Content-Encoding")?.lowercased() ?? "identity"
        let accepted = request.value(forHTTPHeaderField: "Content-Type") == "application/x-protobuf"
            && (encoding == "identity" || encoding == "gzip")
        guard accepted else { throw Refused(statusCode: 415) }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)
        else { throw Refused(statusCode: 400) }
        return response
    }
}
