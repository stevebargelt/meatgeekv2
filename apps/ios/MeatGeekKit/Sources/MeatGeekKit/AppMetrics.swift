import Foundation

/// One measurement the app reports (#597, #433 decision 9). The app's
/// `AppMetrics` is `MeatGeekTelemetry.OpenTelemetryAppMetrics`, which exports
/// them through the API's `/otlp/v1/metrics`; the names mirror the web app's
/// (apps/web/src/telemetry/telemetry.ts) where both measure the same thing.
public enum AppMetric: Equatable, Sendable {
    /// `app_launch_ms`: from the process starting to the first scene being active.
    case launch(milliseconds: Double)
    /// `app_foreground_ms`: from the scene leaving the background to it being active.
    case foreground(milliseconds: Double)
    /// `app_errors`: an API call that failed (a 4xx or 5xx, or a throw before
    /// any answer), tagged with its operation id and `error.type`. A cancelled
    /// call is not an error, nor one refused because the User must sign in
    /// again (`TokenProviderError.signInRequired`: nothing was sent).
    case apiError(operationID: String, errorType: String)
    /// `sign_in_success`: 1 for an interactive sign-in that succeeded, 0 for
    /// one that failed; a cancelled sign-in is neither.
    case signIn(succeeded: Bool)
    /// `reading_to_screen_ms`: from a pushed Reading's Device timestamp to
    /// the live panel showing it.
    case readingToScreen(milliseconds: Double)
}

/// Where the app's measurements go.
public protocol AppMetrics: Sendable {
    func record(_ metric: AppMetric)
}

/// Records nothing: the UI tests' stubs and the unit tests that do not look.
public struct NoAppMetrics: AppMetrics {
    public init() {}
    public func record(_ metric: AppMetric) {}
}

/// Milliseconds from `start` to `end`, as the metrics carry durations.
enum Milliseconds {
    static func between(_ start: Date, _ end: Date) -> Double {
        end.timeIntervalSince(start) * 1000
    }
}

/// `reading_to_screen_ms` (#433 decision 10's "Reading to screen"): the
/// Device's timestamp to the moment the panel shows the Reading. Only a
/// pushed Reading is measured: a backfill's age is how long the Device has
/// been quiet, not how long delivery took. Mirrors the web's `readingToScreenMs`.
public enum ReadingToScreen {
    /// Nil when the Reading's timestamp did not parse.
    public static func milliseconds(readAt: Date?, shownAt: Date) -> Double? {
        readAt.map { Milliseconds.between($0, shownAt) }
    }
}

/// Launch and foreground timing, from the scene phase. Fed every phase the
/// app's scene goes through (`MeatGeekApp`), with the clock `now`:
///
/// - the first `.active` records `app_launch_ms` from `processStart`;
/// - after a `.background`, the first phase that is not background starts a
///   return to the foreground, and the next `.active` records
///   `app_foreground_ms` from it.
///
/// An `.inactive` with no background before it (a system alert, the app
/// switcher) is not a return to the foreground and records nothing.
@MainActor
public final class LaunchTiming {
    private let processStart: Date
    private let now: @Sendable () -> Date
    private let metrics: any AppMetrics
    private var launched = false
    private var inBackground = false
    private var foregroundStart: Date?

    public init(processStart: Date, now: @escaping @Sendable () -> Date, metrics: any AppMetrics) {
        self.processStart = processStart
        self.now = now
        self.metrics = metrics
    }

    public func scenePhase(_ phase: AppScenePhase) {
        let at = now()
        switch phase {
        case .background:
            inBackground = true
            foregroundStart = nil
        case .inactive:
            if inBackground {
                inBackground = false
                foregroundStart = at
            }
        case .active:
            if !launched {
                launched = true
                metrics.record(.launch(milliseconds: Milliseconds.between(processStart, at)))
            } else if let start = foregroundStart ?? (inBackground ? at : nil) {
                metrics.record(.foreground(milliseconds: Milliseconds.between(start, at)))
            }
            inBackground = false
            foregroundStart = nil
        }
    }
}
