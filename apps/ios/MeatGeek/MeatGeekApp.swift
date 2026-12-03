import MeatGeekActivity
import MeatGeekKit
import MeatGeekLive
import MeatGeekMSAL
import MeatGeekTelemetry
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
                .task { await app.session.restore() }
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
}

/// Builds the app's session from its Info.plist config, with the real clock
/// the SignalR hub, the system's notifications and ActivityKit, or everything
/// from the fakes in UI test mode
/// (`MEATGEEK_UI_TEST=1`, see `UITestMode`).
enum AppComposition {
    @MainActor
    static func make(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        bundle: Bundle = .main
    ) -> AppServices {
        if UITestMode.isEnabled(environment) {
            // #444: every XCUITest tap, swipe and type waits for the app to
            // go idle, animations included; with them off, the stub UI tests
            // spend less of the ios job's time waiting on pushes and sheets.
            UIView.setAnimationsEnabled(false)
            let app = UITestMode.makeApp(environment: environment)
            return AppServices(
                session: app.session, now: app.now, live: app.live, notifications: app.notifications,
                activities: app.activities, activityLive: nil
            )
        }
        // #401: the live proof turns on the connection log.
        let log = LiveConnectionLog.from(environment: environment, now: { Date() })
        let session = makeSession(bundle: bundle, log: log, environment: environment)
        let live = LiveServices(createHub: SignalRLiveHub.factory, log: log)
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
            activityLive: live
        )
    }

    @MainActor
    static func makeSession(
        bundle: Bundle, log: LiveConnectionLog? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment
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
                return SessionModel(
                    tokenProvider: injected,
                    api: APIClientFactory.makeClient(
                        baseURL: config.apiBaseURL,
                        tokenProvider: injected,
                        tracer: makeTracer(apiBaseURL: config.apiBaseURL, bundle: bundle, tokenProvider: injected)
                    )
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
                return SessionModel(
                    tokenProvider: provider,
                    api: APIClientFactory.makeClient(
                        baseURL: config.apiBaseURL,
                        tokenProvider: provider,
                        tracer: makeTracer(apiBaseURL: config.apiBaseURL, bundle: bundle, tokenProvider: provider)
                    )
                )
            } catch {
                return .unavailable("Sign-in could not start: \(error.localizedDescription)")
            }
        }
    }

    /// #596: each API call is a span, exported through the API's /otlp with
    /// the same token as the call, tagged with this app's version and the OS's.
    private static func makeTracer(
        apiBaseURL: URL, bundle: Bundle, tokenProvider: any TokenProvider
    ) -> OpenTelemetryRequestTracer {
        OpenTelemetryRequestTracer(
            apiBaseURL: apiBaseURL,
            resource: TelemetryResource.attributes(
                osVersion: ProcessInfo.processInfo.operatingSystemVersion,
                appVersion: bundle.infoDictionary?["CFBundleShortVersionString"] as? String
            ),
            accessToken: { try await tokenProvider.accessToken() }
        )
    }
}
