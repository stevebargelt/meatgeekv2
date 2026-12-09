import Foundation
import MeatGeekCrashReports
import MeatGeekKit

/// The widget extension's crash reports (#845): the same `CrashReporting`
/// decision as the app, so Sentry starts only with a DSN (from the gitignored
/// `Config/Sentry.local.xcconfig`) and outside tests, with the app's release
/// and the tag `process: widgets`.
enum WidgetsCrashReports {
    /// Runs `start()` the first time it is read; Swift runs a static `let`'s
    /// initializer once per process, however often WidgetKit builds the bundle.
    private static let started: Void = start()

    static func startOnce() {
        _ = started
    }

    private static func start() {
        let info = Bundle.main.infoDictionary
        guard let options = CrashReporting.options(
            infoDictionary: info, environment: ProcessInfo.processInfo.environment, process: .widgets
        )
        else { return }
        SentryCrashReports.start(options)
        #if DEBUG
        if CrashReporting.sendsWidgetsTestEvent(infoDictionary: info) {
            meatGeekWidgetsTestEvent()
        }
        #endif
    }
}

#if DEBUG
/// Debug builds only (#845): the widget extension's test event, sent when
/// `MEATGEEK_WIDGETS_SENTRY_TEST_EVENT = YES` is in `Sentry.local.xcconfig`.
/// Its stack trace shows this function, file and line. Release builds compile
/// none of this.
@inline(never)
func meatGeekWidgetsTestEvent() {
    SentryCrashReports.captureTestEvent("MeatGeek widgets test event (MEATGEEK_WIDGETS_SENTRY_TEST_EVENT, #845)")
}
#endif
