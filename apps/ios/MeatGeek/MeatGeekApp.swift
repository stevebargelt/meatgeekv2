import MeatGeekActivity
import MeatGeekCrashReports
import MeatGeekKit
import MeatGeekLive
import MeatGeekMSAL
import MeatGeekTelemetry
import Darwin
import SwiftUI

@main
struct MeatGeekApp: App {
    /// The APNs token and the notification center's delegate (SystemNotifications.swift).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var root = RootModel(
        appVersion: AppVersion(infoDictionary: Bundle.main.infoDictionary)
    )
    @State private var app = AppComposition.make()
    /// The cook a tapped lock-screen activity opens (`meatgeek://cook/<id>`),
    /// until the signed-in screens show it.
    @State private var openCook: String?
    /// #597: launch and foreground timing, from the scene phase.
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(
                root: root, session: app.session, now: app.now, live: app.live,
                notifications: app.notifications,
                activities: app.activities, activityLive: app.activityLive, openCook: $openCook
            )
                // A tapped lock-screen activity's link opens its cook.
                // Otherwise MSAL's own URLs, if any. Sign-in uses the system
                // browser (ASWebAuthenticationSession), which hands MSAL its
                // redirect itself, and never the Authenticator broker
                // (HAR-171), so that is not expected to be called.
                .onOpenURL { url in
                    if let cookID = CookLink.cookID(from: url) {
                        openCook = cookID
                    } else {
                        _ = MSALTokenProvider.handle(url: url)
                    }
                }
                // #656: under the live proof, the requests still waiting.
                .overlay(alignment: .bottom) {
                    if let requests = app.requests { WaitingRequestsView(log: requests) }
                }
                .task {
                    mg884.log("RootView task: restore")
                    await app.session.restore()
                    #if DEBUG
                    // #223: `-MeatGeekCrashTest` makes one API call, then crashes.
                    if CommandLine.arguments.contains(CrashReporting.crashTestArgument) {
                        await CrashTest.run(session: app.session)
                    }
                    #endif
                }
                .onChange(of: scenePhase, initial: true) { _, phase in
                    app.launchTiming.scenePhase(AppScenePhase(phase))
                }
        }
    }
}

/// The session, the clock, the live services, alerts and the lock-screen
/// activities the app runs on.
struct AppServices {
    let session: SessionModel
    let now: @Sendable () -> Date
    let live: LiveServices
    let notifications: NotificationsModel
    let activities: any LiveActivities
    /// What the activities follow readings with; nil in UI test mode.
    let activityLive: LiveServices?
    /// #597: records `app_launch_ms` and `app_foreground_ms`.
    let launchTiming: LaunchTiming
    /// #656: each API request's steps; only under `MEATGEEK_LIVE_LOG=1`.
    var requests: RequestLog?
}

/// Builds the app's session from its Info.plist config, with the real clock
/// the SignalR hub, the system's notifications and ActivityKit, or everything
/// from the fakes in UI test mode
/// (`MEATGEEK_UI_TEST=1`, see `UITestMode`).
enum AppComposition {
    @MainActor
    static func make(
        environment: [String: String] = AppEnvironment.current,
        bundle: Bundle = .main
    ) -> AppServices {
        mg884.log("AppComposition.make")
        // #223: crashes and hangs to Sentry, only with a DSN and outside tests.
        let breadcrumbs = startCrashReports(environment: environment, bundle: bundle)
        if UITestMode.isEnabled(environment) {
            // #444: every XCUITest tap, swipe and type waits for the app to
            // go idle, animations included; with them off, the stub UI tests
            // spend less of the ios job's time waiting on pushes and sheets.
            UIView.setAnimationsEnabled(false)
            // #884: in UITestNotifications' mode, alerts go through the
            // system's notification center, and each stub acknowledge shows.
            let app = UITestMode.makeApp(
                environment: environment,
                system: (SystemNotifications.shared, { cookID, milestoneID, status in
                    await SystemNotifications.showStubAcknowledge(
                        cookID: cookID, milestoneID: milestoneID, status: status
                    )
                })
            )
            return AppServices(
                session: app.session, now: app.now, live: app.live, notifications: app.notifications,
                activities: app.activities, activityLive: nil,
                launchTiming: LaunchTiming(processStart: Date(), now: app.now, metrics: NoAppMetrics())
            )
        }
        // #401: the live proof turns on the connection log.
        let log = LiveConnectionLog.from(environment: environment, now: { Date() })
        // #656: and each API request's steps, to a file the runner prints.
        let requests = log == nil ? nil : RequestLog(now: { Date() }, write: requestLogFile())
        let session = makeSession(
            bundle: bundle, log: log, requests: requests, environment: environment, breadcrumbs: breadcrumbs
        )
        // #597: makeSession gave the session the app's metrics (none when
        // the app cannot sign in); the live panel and launch timing share them.
        let live = LiveServices(
            createHub: SignalRLiveHub.factory, deviceRereadSleep: LiveServices.realSleep, log: log,
            metrics: session.metrics
        )
        let activities = ActivityKitLiveActivities()
        let notifications = NotificationsModel(port: SystemNotifications.shared, session: session, defaults: .standard)
        // #251: the push-to-start token goes to the API with the device token.
        notifications.follow(activityStartTokens: activities.pushToStartTokens)
        return AppServices(
            session: session,
            now: { Date() },
            live: live,
            notifications: notifications,
            activities: activities,
            activityLive: live,
            launchTiming: LaunchTiming(
                processStart: ProcessStart.date ?? Date(), now: { Date() }, metrics: session.metrics
            ),
            requests: requests
        )
    }

    /// Starts Sentry when `CrashReporting` gives it options (a DSN from
    /// `Config/Sentry.local.xcconfig`, and not a test), and returns where each
    /// API call's breadcrumb goes: Sentry, or nowhere when it is off.
    @MainActor
    static func startCrashReports(environment: [String: String], bundle: Bundle) -> any APICallBreadcrumbs {
        guard let options = CrashReporting.options(infoDictionary: bundle.infoDictionary, environment: environment)
        else { return NoAPICallBreadcrumbs() }
        SentryCrashReports.start(options)
        return SentryBreadcrumbs()
    }

    /// #656: writes each line to `RequestLog.fileName` in the app's Caches
    /// directory, emptied at launch. apps/ios/scripts/run-live-proof.sh
    /// prints it when the proof fails. A line that cannot be written is
    /// dropped: `write(contentsOf:)` throws, where `write(_:)` would raise an
    /// exception that ends the app.
    static func requestLogFile() -> @Sendable (String) -> Void {
        let url = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(RequestLog.fileName)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let handle = try? FileHandle(forWritingTo: url)
        return { line in try? handle?.write(contentsOf: Data((line + "\n").utf8)) }
    }

    @MainActor
    static func makeSession(
        bundle: Bundle, log: LiveConnectionLog? = nil, requests: RequestLog? = nil,
        environment: [String: String],
        breadcrumbs: any APICallBreadcrumbs
    ) -> SessionModel {
        switch AppConfig.parse(infoDictionary: bundle.infoDictionary) {
        case .invalid(let problems):
            return .unavailable(
                "The app's configuration is invalid:\n" + problems.map { "• \($0)" }.joined(separator: "\n")
            )
        case .notConfigured:
            return .notConfigured()
        case .ready(let config):
            #if DEBUG
            // Debug builds only: the verify-meatgeek skill launches the app
            // with an access token for the API, so an agent drives the real
            // app against dev without Microsoft's sign-in sheet. Release
            // builds have no InjectedTokenProvider and never read the variable.
            if let injected = InjectedTokenProvider(environment: environment) {
                return makeSession(
                    apiBaseURL: config.apiBaseURL, bundle: bundle, tokenProvider: injected, requests: requests,
                    breadcrumbs: breadcrumbs
                )
            }
            #endif
            do {
                let provider = try MSALTokenProvider(
                    config: config,
                    bundleIdentifier: bundle.bundleIdentifier ?? "com.meatgeek.ios"
                )
                // #484: every call to MSAL in the connection log, so a request
                // that never left the app shows whether its token came back.
                // Not the cache hits: one per API call would push the
                // connection's own lines out of the log.
                if let log {
                    provider.onTokenEvent = { event in
                        if event != .cached { log.append("token", event) }
                    }
                }
                var tokenProvider: any TokenProvider = provider
                #if DEBUG
                // #882: Debug builds under the live proof only: each token
                // also goes to the proof's handshake file, so the proof calls
                // the API as the signed-in user ("elsewhere", as the web app
                // would). Release builds never read the variable.
                if log != nil, let handoff = LiveTokenHandoff(
                    wrapping: provider, apiBaseURL: config.apiBaseURL, environment: environment
                ) {
                    tokenProvider = handoff
                }
                #endif
                return makeSession(
                    apiBaseURL: config.apiBaseURL, bundle: bundle, tokenProvider: tokenProvider, requests: requests,
                    breadcrumbs: breadcrumbs
                )
            } catch {
                return .unavailable("Sign-in could not start: \(error.localizedDescription)")
            }
        }
    }

    /// A session on the API at `apiBaseURL`, signed in through `tokenProvider`.
    /// #596: each API call is a span; #597: the app's metrics. Both are
    /// exported through the API's /otlp with the same token as the calls,
    /// tagged with this app's version and the OS's. #223: each call also
    /// leaves a breadcrumb in `breadcrumbs`.
    @MainActor
    private static func makeSession(
        apiBaseURL: URL, bundle: Bundle, tokenProvider: any TokenProvider, requests: RequestLog?,
        breadcrumbs: any APICallBreadcrumbs
    ) -> SessionModel {
        let resource = TelemetryResource.attributes(
            osVersion: ProcessInfo.processInfo.operatingSystemVersion,
            appVersion: bundle.infoDictionary?["CFBundleShortVersionString"] as? String
        )
        let accessToken: AccessTokenProvider = { try await tokenProvider.accessToken() }
        let metrics = OpenTelemetryAppMetrics(apiBaseURL: apiBaseURL, resource: resource, accessToken: accessToken)
        let session = SessionModel(
            tokenProvider: tokenProvider,
            api: APIClientFactory.makeClient(
                baseURL: apiBaseURL,
                tokenProvider: tokenProvider,
                tracer: OpenTelemetryRequestTracer(apiBaseURL: apiBaseURL, resource: resource, accessToken: accessToken),
                metrics: metrics,
                breadcrumbs: breadcrumbs,
                requestLog: requests
            )
        )
        session.metrics = metrics
        return session
    }
}

/// When this process started, from the kernel (`kinfo_proc.p_starttime`):
/// the start of `app_launch_ms` (#597). Nil if the kernel does not say.
enum ProcessStart {
    static let date: Date? = {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0 else { return nil }
        let start = info.kp_proc.p_un.__p_starttime
        return Date(timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
    }()
}
