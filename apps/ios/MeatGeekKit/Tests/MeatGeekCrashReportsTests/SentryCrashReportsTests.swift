import Foundation
import MeatGeekCrashReports
import MeatGeekKit
import Sentry
import Testing

/// The Sentry SDK's own options and breadcrumbs, as the app sets them (#223).
@Suite("Sentry crash reports")
struct SentryCrashReportsTests {
    @Test("Sentry's options: dev, the release, crashes and hangs on; tracing, headers, replay and PII off")
    func options() {
        let sentry = Options()
        SentryCrashReports.apply(
            CrashReportingOptions(dsn: "https://public@o0.ingest.example.test/1", release: "com.meatgeek.ios@0.1.0+1"),
            to: sentry
        )
        #expect(sentry.dsn == "https://public@o0.ingest.example.test/1")
        #expect(sentry.releaseName == "com.meatgeek.ios@0.1.0+1")
        #expect(sentry.environment == "dev")
        #expect(sentry.enableCrashHandler)
        #expect(sentry.enableAppHangTracking)
        #expect(sentry.enableWatchdogTerminationTracking)
        #expect(sentry.tracesSampleRate == 0)
        #expect(!sentry.isTracingEnabled)
        #expect(!sentry.enableAutoPerformanceTracing)
        #expect(!sentry.enableNetworkTracking)
        #expect(sentry.tracePropagationTargets.isEmpty)
        #expect(!sentry.enableNetworkBreadcrumbs)
        #expect(!sentry.enableCaptureFailedRequests)
        #expect(!sentry.sendDefaultPii)
        #expect(!sentry.attachScreenshot)
        #expect(!sentry.attachViewHierarchy)
        #expect(sentry.sessionReplay.sessionSampleRate == 0)
        #expect(sentry.sessionReplay.onErrorSampleRate == 0)
    }

    @Test("the app's events carry process: app")
    func appTag() throws {
        let sentry = Options()
        SentryCrashReports.apply(CrashReportingOptions(dsn: "https://public@o0.ingest.example.test/1", release: "r"), to: sentry)
        #expect(try Self.tags(sentry) == ["process": "app"])
    }

    @Test("#845: the widget extension's Sentry options: crashes on; hangs, watchdog and tracing off; process: widgets")
    func widgetsOptions() throws {
        let sentry = Options()
        SentryCrashReports.apply(
            CrashReportingOptions(
                dsn: "https://public@o0.ingest.example.test/1", release: "com.meatgeek.ios@0.1.0+1", process: .widgets
            ),
            to: sentry
        )
        #expect(sentry.releaseName == "com.meatgeek.ios@0.1.0+1")
        #expect(sentry.enableCrashHandler)
        #expect(!sentry.enableAppHangTracking)
        #expect(!sentry.enableWatchdogTerminationTracking)
        #expect(!sentry.isTracingEnabled)
        #expect(!sentry.attachScreenshot)
        #expect(!sentry.attachViewHierarchy)
        #expect(sentry.sessionReplay.sessionSampleRate == 0)
        #expect(try Self.tags(sentry) == ["process": "widgets"])
    }

    /// The tags `initialScope` puts on a fresh scope.
    static func tags(_ sentry: Options) throws -> [String: String] {
        let scope = sentry.initialScope(Scope())
        return try #require(scope.serialize()["tags"] as? [String: String])
    }

    @Test("an API call's breadcrumb carries its method, path, status and trace id")
    func breadcrumb() {
        let crumb = SentryBreadcrumbs.sentryBreadcrumb(
            APICallBreadcrumb(method: "GET", path: "/api/users/me", status: 200, traceID: "0af7651916cd43dd8448eb211c80319c")
        )
        #expect(crumb.category == "api")
        #expect(crumb.type == "http")
        #expect(crumb.level == .info)
        #expect(crumb.message == "GET /api/users/me 200")
        #expect(crumb.data?["trace_id"] as? String == "0af7651916cd43dd8448eb211c80319c")
    }

    @Test("a call with no answer is a warning that still carries its trace id")
    func noAnswer() {
        let crumb = SentryBreadcrumbs.sentryBreadcrumb(
            APICallBreadcrumb(method: "POST", path: "/api/negotiate", status: nil, traceID: "abc")
        )
        #expect(crumb.level == .warning)
        #expect(crumb.message == "POST /api/negotiate no answer")
        #expect(crumb.data?["trace_id"] as? String == "abc")
    }
}
