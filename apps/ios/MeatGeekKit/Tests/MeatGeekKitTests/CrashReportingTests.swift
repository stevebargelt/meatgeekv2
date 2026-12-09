import Foundation
import HTTPTypes
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

/// Crash and hang reporting (#223): Sentry starts only with a DSN and outside
/// tests, with tracing, replay and PII off; every API call leaves a breadcrumb
/// with the trace id its traceparent carried.
@Suite("crash reporting")
struct CrashReportingTests {
    static let dsn = "https://public@o0.ingest.example.test/1"
    static var info: [String: Any] {
        [
            "MeatGeekSentryDSN": dsn,
            "CFBundleIdentifier": "com.meatgeek.ios",
            "CFBundleShortVersionString": "0.1.0",
            "CFBundleVersion": "7",
        ]
    }

    @Test("with a DSN and outside tests, Sentry starts with the dev environment and the app's release")
    func startsWithDSN() throws {
        let options = try #require(CrashReporting.options(infoDictionary: Self.info, environment: [:]))
        #expect(options.dsn == Self.dsn)
        #expect(options.environment == "dev")
        #expect(options.release == "com.meatgeek.ios@0.1.0+7")
    }

    @Test(
        "without a usable DSN Sentry stays off",
        arguments: [nil, "", "  ", "https:", "not a url", "ftp://host/1"] as [String?]
    )
    func offWithoutDSN(dsn: String?) {
        var info = Self.info
        info["MeatGeekSentryDSN"] = dsn
        #expect(CrashReporting.options(infoDictionary: info, environment: [:]) == nil)
    }

    @Test(
        "under any test Sentry stays off",
        arguments: [
            ["XCTestConfigurationFilePath": "/tmp/x.xctestconfiguration"],
            ["MEATGEEK_UI_TEST": "1"],
            ["MEATGEEK_LIVE_LOG": "1"],
            ["MEATGEEK_VERIFY_ACCESS_TOKEN": "token"],
        ]
    )
    func offUnderTests(environment: [String: String]) {
        #expect(CrashReporting.isTest(environment))
        #expect(CrashReporting.options(infoDictionary: Self.info, environment: environment) == nil)
    }

    @Test("crashes, hangs and watchdog terminations on; tracing, replay, screenshots and PII off")
    func optionsAsListed() {
        let options = CrashReportingOptions(dsn: Self.dsn, release: "r")
        #expect(options.enableCrashHandler)
        #expect(options.enableAppHangTracking)
        #expect(options.enableWatchdogTerminationTracking)
        #expect(options.tracesSampleRate == 0)
        #expect(!options.enableAutoPerformanceTracing)
        #expect(!options.enableNetworkTracking)
        #expect(options.tracePropagationTargets.isEmpty)
        #expect(!options.enableNetworkBreadcrumbs)
        #expect(!options.enableCaptureFailedRequests)
        #expect(!options.sendDefaultPii)
        #expect(!options.attachScreenshot)
        #expect(!options.attachViewHierarchy)
        #expect(options.sessionReplaySampleRate == 0)
        #expect(options.sessionReplayOnErrorSampleRate == 0)
    }

    @Test("the app's events carry the tag process: app, with hang and watchdog tracking on")
    func appProcess() throws {
        let options = try #require(CrashReporting.options(infoDictionary: Self.info, environment: [:]))
        #expect(options.process == .app)
        #expect(options.tags == ["process": "app"])
        #expect(options.enableAppHangTracking)
        #expect(options.enableWatchdogTerminationTracking)
    }

    /// The widget extension's Info.plist: its own bundle id, the app's
    /// version and build (both from Base.xcconfig).
    static var widgetsInfo: [String: Any] {
        var info = Self.info
        info["CFBundleIdentifier"] = "com.meatgeek.ios.widgets"
        return info
    }

    @Test("#845: the widget extension gets the app's release and the tag process: widgets")
    func widgetsProcess() throws {
        let app = try #require(CrashReporting.options(infoDictionary: Self.info, environment: [:]))
        let widgets = try #require(
            CrashReporting.options(infoDictionary: Self.widgetsInfo, environment: [:], process: .widgets)
        )
        #expect(widgets.release == "com.meatgeek.ios@0.1.0+7")
        #expect(widgets.release == app.release)
        #expect(widgets.dsn == app.dsn)
        #expect(widgets.environment == app.environment)
        #expect(widgets.process == .widgets)
        #expect(widgets.tags == ["process": "widgets"])
    }

    @Test(
        "#845: in the widget extension, without a usable DSN Sentry stays off",
        arguments: [nil, "", "https:"] as [String?]
    )
    func widgetsOffWithoutDSN(dsn: String?) {
        var info = Self.widgetsInfo
        info["MeatGeekSentryDSN"] = dsn
        #expect(CrashReporting.options(infoDictionary: info, environment: [:], process: .widgets) == nil)
    }

    @Test(
        "#845: in the widget extension, under any test Sentry stays off",
        arguments: [
            ["XCTestConfigurationFilePath": "/tmp/x.xctestconfiguration"],
            ["MEATGEEK_UI_TEST": "1"],
            ["MEATGEEK_LIVE_LOG": "1"],
            ["MEATGEEK_VERIFY_ACCESS_TOKEN": "token"],
        ]
    )
    func widgetsOffUnderTests(environment: [String: String]) {
        #expect(CrashReporting.options(infoDictionary: Self.widgetsInfo, environment: environment, process: .widgets) == nil)
    }

    @Test("#845: the widget extension's options differ from the app's only in the process, hangs and watchdog")
    func widgetsDifferOnlyAsDocumented() {
        let app = CrashReportingOptions(dsn: Self.dsn, release: "r")
        let widgets = CrashReportingOptions(dsn: Self.dsn, release: "r", process: .widgets)
        // Off in the extension: Sentry misreports hangs in widgets and has
        // no app lifecycle there to infer a watchdog kill from.
        #expect(!widgets.enableAppHangTracking)
        #expect(!widgets.enableWatchdogTerminationTracking)
        // Everything else is the app's.
        #expect(widgets.enableCrashHandler == app.enableCrashHandler)
        #expect(widgets.tracesSampleRate == app.tracesSampleRate)
        #expect(widgets.enableAutoPerformanceTracing == app.enableAutoPerformanceTracing)
        #expect(widgets.enableNetworkTracking == app.enableNetworkTracking)
        #expect(widgets.tracePropagationTargets == app.tracePropagationTargets)
        #expect(widgets.enableNetworkBreadcrumbs == app.enableNetworkBreadcrumbs)
        #expect(widgets.enableCaptureFailedRequests == app.enableCaptureFailedRequests)
        #expect(widgets.sendDefaultPii == app.sendDefaultPii)
        #expect(widgets.attachScreenshot == app.attachScreenshot)
        #expect(widgets.attachViewHierarchy == app.attachViewHierarchy)
        #expect(widgets.sessionReplaySampleRate == app.sessionReplaySampleRate)
        #expect(widgets.sessionReplayOnErrorSampleRate == app.sessionReplayOnErrorSampleRate)
    }

    @Test(
        "#845: the widget extension sends its test event only when its Info.plist says YES",
        arguments: [
            ("YES", true), ("yes", true), (" YES ", true), ("", false), ("NO", false), (nil, false),
        ] as [(String?, Bool)]
    )
    func widgetsTestEvent(value: String?, sends: Bool) {
        var info = Self.widgetsInfo
        info["MeatGeekWidgetsSentryTestEvent"] = value
        #expect(CrashReporting.sendsWidgetsTestEvent(infoDictionary: info) == sends)
    }

    @Test("the breadcrumb names the call, its status or no answer, and its trace id")
    func breadcrumbText() {
        let answered = APICallBreadcrumb(method: "GET", path: "/api/users/me", status: 200, traceID: "abc")
        #expect(answered.message == "GET /api/users/me 200")
        #expect(answered.data == ["method": "GET", "path": "/api/users/me", "status": "200", "trace_id": "abc"])
        let unanswered = APICallBreadcrumb(method: "POST", path: "/api/negotiate", status: nil, traceID: "abc")
        #expect(unanswered.message == "POST /api/negotiate no answer")
        #expect(unanswered.data["status"] == "no answer")
    }

    @Test("the trace id is the traceparent's second field")
    func traceIDFromTraceparent() {
        #expect(
            APICallBreadcrumb.traceID(fromTraceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
                == "0af7651916cd43dd8448eb211c80319c"
        )
    }
}

@Suite("API call breadcrumbs")
struct APICallBreadcrumbTests {
    @Test("an answered call's breadcrumb carries the trace id its traceparent sent")
    func answered() async throws {
        let breadcrumbs = RecordingBreadcrumbs()
        let transport = FakeTransport(response: .json(status: .ok, Fixtures.deviceList))
        let client = APIClientFactory.makeClient(
            baseURL: APIClientTests.baseURL,
            accessToken: { "token" },
            breadcrumbs: breadcrumbs,
            transport: transport
        )

        _ = try await client.getDevices()

        let sent = try #require(await transport.requests.first)
        let traceparent = try #require(sent.request.headerFields[.traceparent])
        let traceID = traceparent.split(separator: "-")[1]
        #expect(TraceID.isTraceID(String(traceID)))
        #expect(
            breadcrumbs.recorded
                == [APICallBreadcrumb(method: "GET", path: "/api/devices", status: 200, traceID: String(traceID))]
        )
    }

    @Test("a call with no answer still leaves a breadcrumb with its traceparent's trace id")
    func noAnswer() async throws {
        struct Offline: Error {}
        let breadcrumbs = RecordingBreadcrumbs()
        let traceID = String(repeating: "c", count: 32)
        let middleware = TraceparentMiddleware(
            tracer: NewTraceTracer(makeTraceparent: { "00-\(traceID)-\(String(repeating: "d", count: 16))-01" }),
            breadcrumbs: breadcrumbs
        )
        let request = HTTPRequest(method: .post, scheme: "https", authority: "api.example.test", path: "/negotiate")
        let sentTraceparent = SentTraceparent()

        await #expect(throws: Offline.self) {
            _ = try await middleware.intercept(
                request, body: nil, baseURL: APIClientTests.baseURL, operationID: "negotiate"
            ) { request, _, _ in
                sentTraceparent.value = request.headerFields[.traceparent]
                throw Offline()
            }
        }

        #expect(sentTraceparent.value?.split(separator: "-")[1] == Substring(traceID))
        #expect(
            breadcrumbs.recorded
                == [APICallBreadcrumb(method: "POST", path: "/api/negotiate", status: nil, traceID: traceID)]
        )
    }
}

private final class SentTraceparent: @unchecked Sendable {
    var value: String?
}

private final class RecordingBreadcrumbs: APICallBreadcrumbs, @unchecked Sendable {
    private let lock = NSLock()
    private var crumbs: [APICallBreadcrumb] = []

    var recorded: [APICallBreadcrumb] { lock.withLock { crumbs } }

    func record(_ breadcrumb: APICallBreadcrumb) {
        lock.withLock { crumbs.append(breadcrumb) }
    }
}
