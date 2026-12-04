import Foundation
import MeatGeekKit
@testable import MeatGeekTelemetry
@preconcurrency import OpenTelemetryProtocolExporterHttp
@preconcurrency import OpenTelemetrySdk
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
    @Test(
        "a recorded metric is POSTed to the API's /otlp/v1/metrics",
        arguments: [
            AppMetric.launch(milliseconds: 1_200),
            .foreground(milliseconds: 300),
            .apiError(operationID: "getCook", errorType: "500"),
            .signIn(succeeded: true),
            .readingToScreen(milliseconds: 2_500),
        ]
    )
    func postsRecordedMetric(metric: AppMetric) throws {
        let apiBaseURL = try #require(URL(string: "https://api.example.test/api"))
        let client = RecordingHTTPClient()
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: [:], httpClient: client)

        metrics.record(metric)
        let result = metrics.forceFlush()

        #expect(result == .success)
        let requests = client.requests
        #expect(requests.count == 1)
        #expect(requests.first?.httpMethod == "POST")
        #expect(requests.first?.url?.absoluteString == "https://api.example.test/api/otlp/v1/metrics")
        #expect(requests.first?.value(forHTTPHeaderField: "Content-Type") == "application/x-protobuf")
    }
}

/// An `HTTPClient` that answers every request with a 200 and keeps it.
private final class RecordingHTTPClient: HTTPClient, @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [URLRequest] = []

    var requests: [URLRequest] {
        lock.withLock { sent }
    }

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        completion(Result { try self.ok(request) })
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        try ok(request)
    }

    private func ok(_ request: URLRequest) throws -> HTTPURLResponse {
        lock.withLock { sent.append(request) }
        let url = try #require(request.url)
        return try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
    }
}
