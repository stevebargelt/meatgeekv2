public import MeatGeekKit
public import Sentry

/// Starts Sentry with `CrashReportingOptions` (#223): crashes, app hangs and
/// watchdog terminations only (the widget extension: crashes only, #845). No tracing, no Sentry header on any request,
/// no session replay, screenshots, view hierarchy or PII.
public enum SentryCrashReports {
    /// Starts Sentry. Call once, at launch, only with options
    /// `CrashReporting.options(infoDictionary:environment:)` returned.
    public static func start(_ options: CrashReportingOptions) {
        SentrySDK.start { apply(options, to: $0) }
    }

    /// Sets `sentry` to `options`.
    public static func apply(_ options: CrashReportingOptions, to sentry: Options) {
        sentry.dsn = options.dsn
        sentry.releaseName = options.release
        sentry.environment = options.environment
        sentry.enableCrashHandler = options.enableCrashHandler
        sentry.enableAppHangTracking = options.enableAppHangTracking
        sentry.enableWatchdogTerminationTracking = options.enableWatchdogTerminationTracking
        sentry.tracesSampleRate = NSNumber(value: options.tracesSampleRate)
        sentry.enableAutoPerformanceTracing = options.enableAutoPerformanceTracing
        sentry.enableNetworkTracking = options.enableNetworkTracking
        sentry.tracePropagationTargets = options.tracePropagationTargets
        sentry.enableNetworkBreadcrumbs = options.enableNetworkBreadcrumbs
        sentry.enableCaptureFailedRequests = options.enableCaptureFailedRequests
        sentry.sendDefaultPii = options.sendDefaultPii
        sentry.attachScreenshot = options.attachScreenshot
        sentry.attachViewHierarchy = options.attachViewHierarchy
        sentry.sessionReplay.sessionSampleRate = options.sessionReplaySampleRate
        sentry.sessionReplay.onErrorSampleRate = options.sessionReplayOnErrorSampleRate
        // #845: every event carries `process` (`app` or `widgets`).
        let tags = options.tags
        sentry.initialScope = { scope in
            scope.setTags(tags)
            return scope
        }
    }

    /// Debug builds only (#845): sends one message event, with the calling
    /// thread's stack trace, to prove a process's path to Sentry without
    /// crashing it. The widget extension calls it when its Info.plist asks
    /// (`CrashReporting.sendsWidgetsTestEvent`).
    public static func captureTestEvent(_ message: String) {
        SentrySDK.capture(message: message)
    }
}

/// Each API call as a Sentry breadcrumb (#223), so a crash report lists the
/// recent calls and each one's trace id finds its request in App Insights
/// (`operation_Id`).
public struct SentryBreadcrumbs: APICallBreadcrumbs {
    public init() {}

    public func record(_ breadcrumb: APICallBreadcrumb) {
        SentrySDK.addBreadcrumb(Self.sentryBreadcrumb(breadcrumb))
    }

    /// An `http` breadcrumb in the `api` category: an answer of 400 or more,
    /// or none, is a warning.
    public static func sentryBreadcrumb(_ breadcrumb: APICallBreadcrumb) -> Breadcrumb {
        let failed = breadcrumb.status.map { $0 >= 400 } ?? true
        let crumb = Breadcrumb(level: failed ? .warning : .info, category: "api")
        crumb.type = "http"
        crumb.message = breadcrumb.message
        crumb.data = breadcrumb.data
        return crumb
    }
}
