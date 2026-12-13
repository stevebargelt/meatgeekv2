import MeatGeekKit
import UIKit
import UserNotifications
import os

let mg884 = Logger(subsystem: "com.meatgeek.ios", category: "MG884")

/// The app's `NotificationsPort`: `UNUserNotificationCenter` for the
/// permission and the alerts, `UIApplication` for the APNs device token.
/// Thin on purpose; what to do with each answer is `NotificationsModel`'s.
///
/// It is the notification center's delegate from launch (`AppDelegate`), so
/// an alert that arrives while the app is open still shows its banner and
/// plays its sound, on any screen, and the tap that launched the app is not
/// lost: it is held until the model asks for taps.
@MainActor
final class SystemNotifications: NSObject, NotificationsPort {
    static let shared = SystemNotifications()

    private var tokenHandler: (@MainActor (Data) -> Void)?
    private var tapHandler: (@MainActor (String) -> Void)?
    private var pendingTap: String?
    private var acknowledgeHandler: (@MainActor (MilestoneAlert) async -> Void)?
    /// Actions chosen before the handler was set, each with the delegate
    /// call waiting for it to be handled.
    private var pendingAcknowledges: [(MilestoneAlert, CheckedContinuation<Void, Never>)] = []
    private var alarmAcknowledgeHandler: (@MainActor (AlarmNotification) async -> Void)?
    private var pendingAlarmAcknowledges: [(AlarmNotification, CheckedContinuation<Void, Never>)] = []

    /// Becomes the notification center's delegate. Called from
    /// `application(_:didFinishLaunchingWithOptions:)`, as Apple requires
    /// for the launching tap to be delivered.
    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        mg884.log("install: delegate set")
        // A Milestone's alert (#357) offers Acknowledge, which runs without
        // opening the app.
        let acknowledge = UNNotificationAction(
            identifier: AlertPayload.acknowledgeAction,
            title: AlertPayload.acknowledgeTitle,
            options: [.authenticationRequired]
        )
        // An Alarm's Notification (#296) offers its own Acknowledge, which
        // stops the repeats.
        let acknowledgeAlarm = UNNotificationAction(
            identifier: AlertPayload.acknowledgeAlarmAction,
            title: AlertPayload.acknowledgeTitle,
            options: [.authenticationRequired]
        )
        center.setNotificationCategories([
            UNNotificationCategory(identifier: AlertPayload.milestoneCategory, actions: [acknowledge], intentIdentifiers: []),
            UNNotificationCategory(identifier: AlertPayload.alarmCategory, actions: [acknowledgeAlarm], intentIdentifiers: []),
        ])
    }

    func permission() async -> NotificationPermission {
        Self.permission(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }

    func requestPermission() async -> NotificationPermission {
        // Time Sensitive is an entitlement, not an option: alerts the API
        // marks time-sensitive break through Focus once the user allows alerts.
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        return await permission()
    }

    func registerForRemoteNotifications() {
        UIApplication.shared.registerForRemoteNotifications()
    }

    func unregisterForRemoteNotifications() {
        UIApplication.shared.unregisterForRemoteNotifications()
    }

    func onDeviceToken(_ handler: @escaping @MainActor (Data) -> Void) {
        tokenHandler = handler
    }

    func onAlertTapped(_ handler: @escaping @MainActor (String) -> Void) {
        tapHandler = handler
        if let pendingTap {
            self.pendingTap = nil
            handler(pendingTap)
        }
    }

    func onAcknowledgeChosen(_ handler: @escaping @MainActor (MilestoneAlert) async -> Void) {
        acknowledgeHandler = handler
        let pending = pendingAcknowledges
        pendingAcknowledges = []
        for (alert, handled) in pending {
            Task {
                await handler(alert)
                handled.resume()
            }
        }
    }

    /// Returns once the action is handled, so iOS keeps the app running
    /// until then, also when it came before the handler was set.
    private func acknowledgeChosen(_ alert: MilestoneAlert) async {
        mg884.log("acknowledgeChosen handlerSet=\(self.acknowledgeHandler != nil, privacy: .public)")
        if let acknowledgeHandler {
            await acknowledgeHandler(alert)
        } else {
            await withCheckedContinuation { handled in
                pendingAcknowledges.append((alert, handled))
            }
        }
    }

    func onAlarmAcknowledgeChosen(_ handler: @escaping @MainActor (AlarmNotification) async -> Void) {
        alarmAcknowledgeHandler = handler
        let pending = pendingAlarmAcknowledges
        pendingAlarmAcknowledges = []
        for (alarm, handled) in pending {
            Task {
                await handler(alarm)
                handled.resume()
            }
        }
    }

    /// As `acknowledgeChosen(_:)`, for an Alarm.
    private func alarmAcknowledgeChosen(_ alarm: AlarmNotification) async {
        if let alarmAcknowledgeHandler {
            await alarmAcknowledgeHandler(alarm)
        } else {
            await withCheckedContinuation { handled in
                pendingAlarmAcknowledges.append((alarm, handled))
            }
        }
    }

    func alarmAcknowledgeFailed(_ alarm: AlarmNotification, message: String) async {
        let content = UNMutableNotificationContent()
        content.title = AlertPayload.acknowledgeFailedTitle
        content.body = message
        content.threadIdentifier = alarm.cookID
        content.userInfo = [AlertPayload.cookIDKey: alarm.cookID]
        let request = UNNotificationRequest(identifier: "acknowledge-failed-\(alarm.alarmID)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }

    /// A local notification saying why, in the alert's thread; tapping it
    /// opens the cook.
    func acknowledgeFailed(_ alert: MilestoneAlert, message: String) async {
        let content = UNMutableNotificationContent()
        content.title = AlertPayload.acknowledgeFailedTitle
        content.body = message
        content.threadIdentifier = alert.cookID
        content.userInfo = [AlertPayload.cookIDKey: alert.cookID]
        let request = UNNotificationRequest(identifier: "acknowledge-failed-\(alert.milestoneID)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
        mg884.log("acknowledgeFailed shown: \(message, privacy: .public)")
    }

    /// From `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`.
    func received(deviceToken: Data) {
        tokenHandler?(deviceToken)
    }

    private func tapped(cookID: String) {
        if let tapHandler {
            tapHandler(cookID)
        } else {
            pendingTap = cookID
        }
    }

    private static func permission(_ status: UNAuthorizationStatus) -> NotificationPermission {
        switch status {
        case .authorized, .provisional, .ephemeral: .granted
        case .denied: .denied
        case .notDetermined: .notDetermined
        @unknown default: .denied
        }
    }
}

/// The completion-handler forms, not the `async` ones: Swift calls an `async`
/// delegate method's handler on whatever thread its task ended on, and UIKit
/// crashes the app when that is not the main thread (#508).
/// `NotificationDelivery.onMain` runs the work on the main actor and calls
/// the handler on the main thread.
extension SystemNotifications: UNUserNotificationCenterDelegate {
    /// The app is open: show the alert anyway, with its sound, even on the
    /// cook's own screen.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // iOS calls its handler once; the hop only moves it to the main thread.
        nonisolated(unsafe) let completionHandler = completionHandler
        // No work to keep alive: the banner is only shown.
        NotificationDelivery.onMain({}, keepingAlive: .none, then: {
            dispatchPrecondition(condition: .onQueue(.main))
            completionHandler([.banner, .list, .sound])
        })
    }

    /// The User tapped a target notification: open its cook. Or chose a
    /// Milestone alert's or Alarm Notification's Acknowledge: acknowledge it,
    /// before iOS is told the response is handled, holding a background task
    /// until then (#884: without one, iOS suspended an app it started for
    /// the action mid-acknowledge).
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // Not `UIApplication.shared` here: iOS may call this off the main
        // thread; the state is logged once on it, in the work below.
        mg884.log("didReceive \(response.actionIdentifier, privacy: .public) main=\(Thread.isMainThread, privacy: .public)")
        postUITestTrace("didReceive.\(response.actionIdentifier)")
        let chosen = AlertResponse(
            action: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo
        )
        // iOS calls its handler once; the hop only moves it to the main thread.
        nonisolated(unsafe) let completionHandler = completionHandler
        NotificationDelivery.onMain({
            mg884.log("didReceive work start state=\(UIApplication.shared.applicationState.rawValue, privacy: .public)")
            defer { mg884.log("didReceive work end") }
            switch chosen {
            case .open(let cookID): self.tapped(cookID: cookID)
            case .acknowledge(let alert): await self.acknowledgeChosen(alert)
            case .acknowledgeAlarm(let alarm): await self.alarmAcknowledgeChosen(alarm)
            case nil: break
            }
        }, keepingAlive: .application, then: {
            dispatchPrecondition(condition: .onQueue(.main))
            mg884.log("didReceive completionHandler")
            completionHandler()
        })
    }
}

extension BackgroundTime {
    /// `UIApplication`'s background task (#884), ended when iOS says the
    /// time is up, or by `end`, whichever comes first.
    static let application = BackgroundTime(
        begin: {
            let held = HeldBackgroundTask()
            held.id = UIApplication.shared.beginBackgroundTask(withName: "Notification action") {
                MainActor.assumeIsolated {
                    mg884.log("backgroundTask expired")
                    held.end()
                }
            }
            // iOS can refuse the time (.invalid): then there is nothing to end.
            mg884.log("beginBackgroundTask id=\(held.id.rawValue, privacy: .public)")
            if held.id != .invalid {
                HeldBackgroundTask.held[held.id.rawValue] = held
                postUITestTrace("beginBackgroundTask")
            }
            return held.id.rawValue
        },
        end: { raw in HeldBackgroundTask.held[raw]?.end() }
    )
}

/// #927: in `UITestNotifications`' mode only, posts the Darwin notification
/// that mirrors one MG884 step, so the swiped-away UI test can tell a starved
/// background launch (the action delivered and the time held, then no
/// answer) from any other failure. It cannot read the app's log.
func postUITestTrace(_ step: String) {
    guard UITestNotifications.isEnabled(AppEnvironment.current) else { return }
    CFNotificationCenterPostNotification(
        CFNotificationCenterGetDarwinNotifyCenter(),
        CFNotificationName(UITestNotifications.traceDarwinName(step) as CFString), nil, nil, true
    )
}

/// One background task, ended once.
@MainActor
private final class HeldBackgroundTask {
    static var held: [Int: HeldBackgroundTask] = [:]
    var id = UIBackgroundTaskIdentifier.invalid

    func end() {
        guard id != .invalid else { return }
        Self.held[id.rawValue] = nil
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// #884: what the app does in `UITestNotifications`' mode, over the real
/// notification center.
extension SystemNotifications {
    /// Asks iOS for permission (the UI test answers the prompt) and, when
    /// `MEATGEEK_UI_TEST_POST_MILESTONE` asks for one, schedules the Milestone
    /// Notification as the API's push carries it, then says it is scheduled.
    func startUITest(environment: [String: String]) {
        Task {
            let center = UNUserNotificationCenter.current()
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            guard let scheduled = UITestNotifications.scheduledMilestone(environment) else { return }
            // An earlier test's Notifications are not this one's.
            center.removeAllDeliveredNotifications()
            let content = UNMutableNotificationContent()
            content.title = UITestNotifications.milestoneTitle
            content.body = UITestNotifications.milestoneBody
            content.sound = .default
            content.categoryIdentifier = AlertPayload.milestoneCategory
            content.threadIdentifier = scheduled.alert.cookID
            content.userInfo = UITestNotifications.userInfo(scheduled.alert)
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: scheduled.delay, repeats: false)
            try? await center.add(UNNotificationRequest(
                identifier: "ui-test-milestone-\(scheduled.alert.milestoneID)", content: content, trigger: trigger
            ))
            await Self.show(title: UITestNotifications.scheduledTitle, body: scheduled.alert.milestoneID)
            for category in await center.notificationCategories() {
                mg884.log("category \(category.identifier, privacy: .public) actions=\(category.actions.map { "\($0.identifier):\($0.options.rawValue)" }.description, privacy: .public)")
            }
            for pending in await center.pendingNotificationRequests() {
                mg884.log("pending \(pending.identifier, privacy: .public) category=\(pending.content.categoryIdentifier, privacy: .public) thread=\(pending.content.threadIdentifier, privacy: .public)")
            }
            for delivered in await center.deliveredNotifications() {
                mg884.log("delivered \(delivered.request.identifier, privacy: .public) category=\(delivered.request.content.categoryIdentifier, privacy: .public) thread=\(delivered.request.content.threadIdentifier, privacy: .public)")
            }
        }
    }

    /// Shows one acknowledge the stub answered, for the UI test to read.
    nonisolated static func showStubAcknowledge(cookID: String, milestoneID: String, status: Int) async {
        mg884.log("stub acknowledge \(status, privacy: .public)")
        await show(
            title: UITestNotifications.stubAPITitle,
            body: UITestNotifications.acknowledgeRecord(cookID: cookID, milestoneID: milestoneID, status: status)
        )
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(UITestNotifications.acknowledgedDarwinName as CFString), nil, nil, true
        )
        mg884.log("stub acknowledge darwin posted")
    }

    private nonisolated static func show(title: String, body: String) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        // A thread of its own, so Notification Center never stacks one
        // under another, where the UI tests could not read it.
        content.threadIdentifier = UUID().uuidString
        try? await UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        )
    }
}

/// The environment the app runs on: the launch's, and in Debug builds, when
/// iOS started the app itself (for a Notification's action), the UI-test keys
/// `UITestNotifications` kept from the last UI-test launch in its mode.
enum AppEnvironment {
    static let current: [String: String] = {
        #if DEBUG
        return UITestNotifications.environment(launched: ProcessInfo.processInfo.environment, defaults: .standard)
        #else
        return ProcessInfo.processInfo.environment
        #endif
    }()
}

/// Hands the APNs token to `SystemNotifications`, and makes it the
/// notification center's delegate at launch. In UI test mode it does
/// nothing, as the app runs on `StubNotifications`, except in
/// `UITestNotifications`' mode (#884), which runs on `SystemNotifications`.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        mg884.log("didFinishLaunching options=\(launchOptions?.keys.map(\.rawValue).description ?? "nil", privacy: .public) state=\(application.applicationState.rawValue, privacy: .public)")
        defer { mg884.log("didFinishLaunching end") }
        let environment = AppEnvironment.current
        mg884.log("environment uiTest=\(UITestMode.isEnabled(environment), privacy: .public) system=\(UITestNotifications.isEnabled(environment), privacy: .public)")
        if !UITestMode.isEnabled(environment) || UITestNotifications.isEnabled(environment) {
            SystemNotifications.shared.install()
        }
        if UITestNotifications.isEnabled(environment) {
            SystemNotifications.shared.startUITest(environment: environment)
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        SystemNotifications.shared.received(deviceToken: deviceToken)
    }

    /// No token (the simulator on CI never gets one): nothing is registered,
    /// and alerts do not reach this phone. The token is not logged either way.
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {}
}
