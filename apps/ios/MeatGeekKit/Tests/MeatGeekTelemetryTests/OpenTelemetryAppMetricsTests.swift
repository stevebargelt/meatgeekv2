import Foundation
@testable import MeatGeekTelemetry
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
        let exporter = OpenTelemetryAppMetrics.exporter(apiBaseURL: apiBaseURL, accessToken: { "token" })
        #expect(exporter.getAggregationTemporality(for: instrument) == .delta)
    }
}
