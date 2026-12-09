import Foundation

/// Crash and hang reporting (#223): what the app sends to Sentry, decided
/// here without linking Sentry. `MeatGeekCrashReports` applies these options
/// to the Sentry SDK and turns each `APICallBreadcrumb` into a Sentry
/// breadcrumb. OpenTelemetry stays the app's tracing: Sentry gets no traces,
/// no `sentry-trace` or `baggage` header and no session replay.
public struct CrashReportingOptions: Sendable, Equatable {
    /// Where reports go. From the gitignored `Config/Sentry.local.xcconfig`
    /// (`MEATGEEK_SENTRY_DSN`), through the Info.plist key `MeatGeekSentryDSN`.
    public let dsn: String
    /// The release: `com.meatgeek.ios@<version>+<build>`.
    public let release: String
    /// Always `dev`: the app has no other environment yet.
    public let environment = "dev"

    /// Which process sends the events (#845): the `process` tag on each one.
    public let process: CrashReportingProcess
    /// The tags every event carries: `process` (`app` or `widgets`), so
    /// `meatgeek-ios` tells the app's events from the widget extension's.
    public var tags: [String: String] { ["process": process.rawValue] }

    /// Crash reporting: on, in the app and the widget extension.
    public let enableCrashHandler = true
    /// App hang tracking: on in the app, off in the widget extension. Sentry
    /// turns it off in widgets and Live Activities itself, because their
    /// separate process misreports hangs (sentry-cocoa 9.0.0, #6670); off
    /// here too says so where the options are read.
    public var enableAppHangTracking: Bool { process == .app }
    /// Watchdog termination tracking: on in the app, off in the widget
    /// extension. Sentry infers a watchdog kill from the app's lifecycle
    /// (`UIApplication` becoming active and terminating), which an app
    /// extension never sees, while the system ends an extension's process
    /// whenever it likes; Sentry documents it for applications only.
    public var enableWatchdogTerminationTracking: Bool { process == .app }

    /// Tracing and performance: off. No span is sampled and no request gets
    /// a Sentry header (an empty `tracePropagationTargets`).
    public let tracesSampleRate: Double = 0
    public let enableAutoPerformanceTracing = false
    public let enableNetworkTracking = false
    public let tracePropagationTargets: [String] = []
    /// Sentry's own network breadcrumbs: off. Each API call adds its own
    /// (`APICallBreadcrumb`), with the trace id App Insights finds it by.
    public let enableNetworkBreadcrumbs = false
    /// HTTP failures as error events: off. Sentry's default sends every 5xx
    /// answer (the API's and `/otlp`'s) as an event; reports are crashes and
    /// hangs only.
    public let enableCaptureFailedRequests = false

    /// Privacy: no default PII, screenshot, view hierarchy or session replay.
    /// No user identity is ever set.
    public let sendDefaultPii = false
    public let attachScreenshot = false
    public let attachViewHierarchy = false
    public let sessionReplaySampleRate: Float = 0
    public let sessionReplayOnErrorSampleRate: Float = 0

    public init(dsn: String, release: String, process: CrashReportingProcess = .app) {
        self.dsn = dsn
        self.release = release
        self.process = process
    }
}

/// The process that starts Sentry (#845): the app, or the MeatGeekWidgets
/// extension that draws the lock-screen activity.
public enum CrashReportingProcess: String, Sendable, Equatable {
    case app
    case widgets
}

/// When the app (or its widget extension) starts Sentry, and with what.
public enum CrashReporting {
    /// The Info.plist key the DSN is read from; the build setting
    /// `MEATGEEK_SENTRY_DSN` fills it.
    public static let dsnKey = "MeatGeekSentryDSN"
    /// Debug builds only: launched with this argument, the app makes one API
    /// call and then crashes in `meatGeekCrashTest()`.
    public static let crashTestArgument = "-MeatGeekCrashTest"
    /// Debug builds only (#845): the widget extension's Info.plist key that
    /// the build setting `MEATGEEK_WIDGETS_SENTRY_TEST_EVENT` fills. `YES`
    /// makes each extension process send one test event after Sentry starts.
    public static let widgetsTestEventKey = "MeatGeekWidgetsSentryTestEvent"

    /// The options to start Sentry with, or nil to leave it off: when the
    /// Info.plist has no DSN (no `Sentry.local.xcconfig`: CI and any Mac
    /// without it), when the DSN is not an http(s) URL with a host (an
    /// unescaped `//` in an xcconfig leaves `https:`), or when the process
    /// is a test (`isTest`).
    /// `process` is the process asking: the widget extension's events carry
    /// the app's release (see `release(infoDictionary:process:)`).
    public static func options(
        infoDictionary: [String: Any]?,
        environment: [String: String],
        process: CrashReportingProcess = .app
    ) -> CrashReportingOptions? {
        let info = infoDictionary ?? [:]
        guard !isTest(environment),
              let dsn = (info[dsnKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URLComponents(string: dsn),
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = url.host, !host.isEmpty
        else { return nil }
        return CrashReportingOptions(dsn: dsn, release: release(infoDictionary: info, process: process), process: process)
    }

    /// Whether the widget extension sends its test event: its Info.plist's
    /// `MeatGeekWidgetsSentryTestEvent` is `YES`. Only Debug builds ask.
    public static func sendsWidgetsTestEvent(infoDictionary: [String: Any]?) -> Bool {
        (infoDictionary?[widgetsTestEventKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "YES"
    }

    /// Whether this process runs under a test: the unit-test host
    /// (`XCTestConfigurationFilePath`), the stub UI tests (`MEATGEEK_UI_TEST`),
    /// the live proof (`MEATGEEK_LIVE_LOG`) or the verify skill's injected
    /// token (`MEATGEEK_VERIFY_ACCESS_TOKEN`).
    public static func isTest(_ environment: [String: String]) -> Bool {
        environment["XCTestConfigurationFilePath"] != nil
            || UITestMode.isEnabled(environment)
            || environment[LiveConnectionLog.environmentKey] != nil
            || environment["MEATGEEK_VERIFY_ACCESS_TOKEN"] != nil
    }

    /// `<bundle id>@<version>+<build>`, Sentry's release format, always with
    /// the app's bundle id, so one release's dSYMs serve both processes. An
    /// app extension's bundle id is its app's plus one component
    /// (`com.meatgeek.ios.widgets`); the extension drops that component.
    static func release(infoDictionary info: [String: Any], process: CrashReportingProcess = .app) -> String {
        var bundleID = info["CFBundleIdentifier"] as? String ?? "com.meatgeek.ios"
        if process != .app, let dot = bundleID.lastIndex(of: ".") {
            bundleID = String(bundleID[..<dot])
        }
        let version = info["CFBundleShortVersionString"] as? String ?? "0"
        let build = info["CFBundleVersion"] as? String ?? "0"
        return "\(bundleID)@\(version)+\(build)"
    }
}

/// One API call, as the crash report's breadcrumbs list it (#223): its
/// method, path, status (or no answer) and the W3C trace id its
/// `traceparent` carried, the `operation_Id` App Insights finds it by.
public struct APICallBreadcrumb: Sendable, Equatable {
    public let method: String
    public let path: String
    /// The response's status; nil when no answer came back.
    public let status: Int?
    public let traceID: String

    public init(method: String, path: String, status: Int?, traceID: String) {
        self.method = method
        self.path = path
        self.status = status
        self.traceID = traceID
    }

    /// `GET /api/users/me 200`, or `… no answer`.
    public var message: String {
        "\(method) \(path) \(status.map(String.init) ?? "no answer")"
    }

    /// The breadcrumb's data: what a search on the report matches.
    public var data: [String: String] {
        [
            "method": method,
            "path": path,
            "status": status.map(String.init) ?? "no answer",
            "trace_id": traceID,
        ]
    }

    /// The trace id in a `traceparent` (`00-<trace id>-<span id>-<flags>`),
    /// or the whole string if it is not one.
    public static func traceID(fromTraceparent traceparent: String) -> String {
        let parts = traceparent.split(separator: "-")
        return parts.count == 4 ? String(parts[1]) : traceparent
    }
}

/// Where each API call's breadcrumb goes. The app's is
/// `MeatGeekCrashReports.SentryBreadcrumbs`; without one, nothing is kept.
public protocol APICallBreadcrumbs: Sendable {
    func record(_ breadcrumb: APICallBreadcrumb)
}

/// Keeps no breadcrumbs: Sentry is off.
public struct NoAPICallBreadcrumbs: APICallBreadcrumbs {
    public init() {}
    public func record(_ breadcrumb: APICallBreadcrumb) {}
}
