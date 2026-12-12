import CryptoKit
import Foundation
public import MeatGeekAPI
import Observation

/// Whether the app may show alerts, as iOS answers it. Provisional and
/// ephemeral authorization count as granted: iOS delivers to them.
public enum NotificationPermission: Sendable, Equatable {
    /// The User has not been asked yet.
    case notDetermined
    case granted
    case denied
}

/// The slice of iOS's notification machinery the app uses: the permission
/// state, the permission request, the APNs device token, and a tapped
/// alert. The port the notifications model runs on, like `LiveHub` for the
/// live panel.
///
/// The app's is `SystemNotifications` (MeatGeek/SystemNotifications.swift),
/// over `UNUserNotificationCenter` and `UIApplication`; UI test mode's is
/// `StubNotifications`; unit tests use a fake. Everything happens on the
/// main actor.
@MainActor
public protocol NotificationsPort: AnyObject {
    /// The permission as it is now. Never asks.
    func permission() async -> NotificationPermission
    /// Shows the system's permission prompt (iOS shows it at most once per
    /// install) and returns the answer.
    func requestPermission() async -> NotificationPermission
    /// Asks APNs for the phone's device token. It arrives through
    /// `onDeviceToken`, now or later, and again whenever it changes.
    func registerForRemoteNotifications()
    /// Tells APNs this phone no longer takes pushes for the signed-out
    /// account: Apple then answers `410 Unregistered` for its old token, and
    /// the API deletes it. The next `registerForRemoteNotifications()` (the
    /// next sign-in) registers again.
    func unregisterForRemoteNotifications()
    /// Each device token iOS hands the app, as raw bytes.
    func onDeviceToken(_ handler: @escaping @MainActor (Data) -> Void)
    /// The cook id of a notification the User tapped. A tap from before the
    /// handler was set (the tap that launched the app) is delivered when it is.
    func onAlertTapped(_ handler: @escaping @MainActor (String) -> Void)
    /// The Milestone of an alert whose Acknowledge action the User chose
    /// (#357). The handler's work finishes before iOS is told the action is
    /// handled. An action from before the handler was set is delivered when it is.
    func onAcknowledgeChosen(_ handler: @escaping @MainActor (MilestoneAlert) async -> Void)
    /// Tells the User an alert's Acknowledge did not happen, and why. Tapping
    /// what it shows opens the alert's cook.
    func acknowledgeFailed(_ alert: MilestoneAlert, message: String) async
    /// The Alarm of a Notification whose Acknowledge action the User chose
    /// (#296), as `onAcknowledgeChosen` for a Milestone.
    func onAlarmAcknowledgeChosen(_ handler: @escaping @MainActor (AlarmNotification) async -> Void)
    /// Tells the User an Alarm's Acknowledge did not happen, and why.
    func alarmAcknowledgeFailed(_ alarm: AlarmNotification, message: String) async
}

extension NotificationsPort {
    /// A port with no Acknowledge action never calls the handler.
    public func onAcknowledgeChosen(_ handler: @escaping @MainActor (MilestoneAlert) async -> Void) {}
    public func acknowledgeFailed(_ alert: MilestoneAlert, message: String) async {}
    public func onAlarmAcknowledgeChosen(_ handler: @escaping @MainActor (AlarmNotification) async -> Void) {}
    public func alarmAcknowledgeFailed(_ alarm: AlarmNotification, message: String) async {}
}

/// An Alarm's Notification (#296): its cook and the Alarm to acknowledge.
public struct AlarmNotification: Equatable, Sendable {
    public let cookID: String
    public let alarmID: String

    public init(cookID: String, alarmID: String) {
        self.cookID = cookID
        self.alarmID = alarmID
    }
}

/// A Milestone's alert: its cook and the Milestone to acknowledge.
public struct MilestoneAlert: Equatable, Sendable {
    public let cookID: String
    public let milestoneID: String

    public init(cookID: String, milestoneID: String) {
        self.cookID = cookID
        self.milestoneID = milestoneID
    }
}

/// What an alert's push payload carries for the app (see `payloadOf` in
/// apps/api/src/functions/cooks/notifications/wording.ts).
public enum AlertPayload {
    /// The payload key of the alert's cook id, at the top level.
    public static let cookIDKey = "cookId"

    /// The payload key of a Milestone alert's milestone id, at the top level.
    public static let milestoneIDKey = "milestoneId"
    /// A Milestone alert's category (`payloadOf` in
    /// notifications/wording.ts): the app registers it with the Acknowledge action.
    public static let milestoneCategory = "MILESTONE_REACHED"
    /// The Acknowledge action's identifier, and its button's title.
    public static let acknowledgeAction = "ACKNOWLEDGE_MILESTONE"
    public static let acknowledgeTitle = "Acknowledge"
    /// The payload key of an Alarm Notification's alarm id, at the top level.
    public static let alarmIDKey = "alarmId"
    /// An Alarm Notification's category (`payloadOf` in
    /// apps/api/src/functions/cooks/notifications/wording.ts): the app registers it
    /// with its own Acknowledge action, which stops the repeats.
    public static let alarmCategory = "ALARM_RAISED"
    /// The Alarm Acknowledge action's identifier.
    public static let acknowledgeAlarmAction = "ACKNOWLEDGE_ALARM"
    /// The title of what the app shows when an alert's Acknowledge fails.
    public static let acknowledgeFailedTitle = "Not acknowledged"

    /// The cook a tapped alert is about; nil for any other notification.
    public static func cookID(in userInfo: [AnyHashable: Any]) -> String? {
        guard let id = userInfo[cookIDKey] as? String, !id.isEmpty else { return nil }
        return id
    }

    /// The cook and Milestone of a Milestone alert; nil for any other.
    public static func milestone(in userInfo: [AnyHashable: Any]) -> MilestoneAlert? {
        guard let cookID = cookID(in: userInfo),
              let milestoneID = userInfo[milestoneIDKey] as? String, !milestoneID.isEmpty
        else { return nil }
        return MilestoneAlert(cookID: cookID, milestoneID: milestoneID)
    }

    /// The cook and Alarm of an Alarm Notification; nil for any other.
    public static func alarm(in userInfo: [AnyHashable: Any]) -> AlarmNotification? {
        guard let cookID = cookID(in: userInfo),
              let alarmID = userInfo[alarmIDKey] as? String, !alarmID.isEmpty
        else { return nil }
        return AlarmNotification(cookID: cookID, alarmID: alarmID)
    }
}

/// What the User did with one of the app's notifications: tapped it, or chose
/// a Milestone alert's or an Alarm Notification's Acknowledge.
public enum AlertResponse: Equatable, Sendable {
    /// The tap on the alert itself: open its cook.
    case open(cookID: String)
    /// The Acknowledge action: acknowledge the Milestone.
    case acknowledge(MilestoneAlert)
    /// An Alarm Notification's Acknowledge action: acknowledge the Alarm.
    case acknowledgeAlarm(AlarmNotification)

    /// iOS's action identifier for a tap on the notification itself
    /// (`UNNotificationDefaultActionIdentifier`).
    public static let tapAction = "com.apple.UNNotificationDefaultActionIdentifier"

    /// From the response's action identifier and the notification's payload;
    /// nil for a dismissal, another action, or a payload without the ids.
    public init?(action: String, userInfo: [AnyHashable: Any]) {
        switch action {
        case Self.tapAction:
            guard let cookID = AlertPayload.cookID(in: userInfo) else { return nil }
            self = .open(cookID: cookID)
        case AlertPayload.acknowledgeAction:
            guard let alert = AlertPayload.milestone(in: userInfo) else { return nil }
            self = .acknowledge(alert)
        case AlertPayload.acknowledgeAlarmAction:
            guard let alarm = AlertPayload.alarm(in: userInfo) else { return nil }
            self = .acknowledgeAlarm(alarm)
        default:
            return nil
        }
    }
}

/// Runs a notification-center delegate call on the main thread. iOS may call
/// the delegate from any thread, and UIKit asserts (and the app crashes) when
/// the completion handler it passed is called off the main thread (#508).
public enum NotificationDelivery {
    /// Runs `work` on the main actor and, once it has finished, `done` (iOS's
    /// completion handler) on the main thread. `time` is held from before
    /// `work` starts until after `done` (#884). It has no default: a caller
    /// that left it out would silently lose the background time.
    ///
    /// The time is asked for before this returns (#903): asked for in the
    /// work's `Task`, it waited for the main actor, and iOS suspended an app
    /// it had started in the background for Acknowledge once the delegate
    /// call returned, before the `Task` ran (the app's launch held the main
    /// actor first), so the acknowledge never started.
    public nonisolated static func onMain(
        _ work: @escaping @MainActor () async -> Void,
        keepingAlive time: BackgroundTime,
        then done: @escaping @Sendable () -> Void
    ) {
        let held = Thread.isMainThread
            ? MainActor.assumeIsolated { time.begin() }
            : DispatchQueue.main.sync { MainActor.assumeIsolated { time.begin() } }
        Task { @MainActor in
            await work()
            done()
            time.end(held)
        }
    }
}

/// Time the app asks iOS for to finish work with no screen (#884): the app's
/// is `UIApplication.beginBackgroundTask`. iOS starts a swiped-away app in the
/// background for a Notification's Acknowledge, and suspended it within a
/// second, mid-acknowledge, although the delegate's completion handler had
/// not been called yet; the acknowledge resumed only if something woke the
/// app, and otherwise was lost when iOS killed it.
public struct BackgroundTime: Sendable {
    /// Asks for the time; returns what `end` takes back.
    public let begin: @MainActor @Sendable () -> Int
    /// Gives the time back.
    public let end: @MainActor @Sendable (Int) -> Void

    public init(
        begin: @escaping @MainActor @Sendable () -> Int,
        end: @escaping @MainActor @Sendable (Int) -> Void
    ) {
        self.begin = begin
        self.end = end
    }

    /// Asks for nothing.
    public static let none = BackgroundTime(begin: { 0 }, end: { _ in })
}

/// Alerts on this phone: asks for permission the first time a running
/// cook's screen shows (starting a cook opens its screen), registers the
/// phone's APNs token with the API (`POST /users/me/push-tokens`) once
/// permission is granted and whenever the token changes, removes it
/// (`DELETE /users/me/push-tokens/{tokenId}`) when the User signs out,
/// then unregisters the phone from APNs, and passes a tapped alert's cook on to the screens.
///
/// A registration counts for the sign-in that made it: after any sign-in,
/// including one that follows a 401, the token is registered again. Each
/// launch asks APNs for the token and sends what iOS hands over; a stored
/// token is never sent. The last token this phone registered is kept in
/// `defaults` (when given) only to delete it, so a token that changed between
/// launches, or a sign-out before iOS hands the token over, still removes it
/// from the API.
///
/// Sign-out deletes the token best effort, then calls
/// `unregisterForRemoteNotifications()` whatever the API answered, so a phone
/// whose delete never reached the API still stops getting that account's
/// alerts: Apple answers the old token `410 Unregistered` and the API drops it.
///
/// Work runs one step at a time, in the order it was asked for, so a
/// registration and a sign-out never race. From the start of a sign-out to
/// the next sign-in nothing is registered. `settled()` waits for it.
@MainActor
@Observable
public final class NotificationsModel {
    /// What a running cook's screen says while permission is declined.
    public nonisolated static let alertsOffMessage =
        "Notifications are off. Turn them on for MeatGeek in Settings to be told when a target is reached."

    /// The permission as last read; nil until it has been.
    public private(set) var permission: NotificationPermission?
    /// A tapped alert's cook, for the screens to open. `cookOpened()` clears it.
    public private(set) var openCookID: String?
    /// How the last Acknowledge action from an alert went; nil before one.
    public private(set) var lastAcknowledgement: MilestoneAcknowledgement.Outcome?
    /// How the last Acknowledge action from an Alarm Notification went; nil before one.
    public private(set) var lastAlarmAcknowledgement: MilestoneAcknowledgement.Outcome?
    /// Takes the cook an alert's Acknowledge answered with: the cooks model
    /// shows it in its lists and on the lock screen.
    @ObservationIgnored public var onAcknowledged: (@MainActor (Cook) -> Void)?

    @ObservationIgnored private let port: any NotificationsPort
    @ObservationIgnored private let session: SessionModel
    /// The phone's token as iOS last handed it, in lowercase hex.
    @ObservationIgnored private var deviceToken: String?
    /// The token this sign-in registered with the API.
    @ObservationIgnored public private(set) var registeredToken: String?
    /// #251: this phone's ActivityKit push-to-start token, lowercase hex, as
    /// the system last issued it; sent with the device token so the server
    /// can start a cook's lock-screen activity here by push.
    @ObservationIgnored public private(set) var activityStartToken: String?
    /// The push-to-start token `registeredToken` was registered with.
    @ObservationIgnored private var registeredStartToken: String?
    @ObservationIgnored private var startTokenTask: Task<Void, Never>?
    /// The `SessionModel.signIns` that `registeredToken` was registered in.
    @ObservationIgnored private var registeredIn: Int?
    /// The sign-in being signed out of: nothing registers in it any more.
    @ObservationIgnored private var closedSignIn: Int?
    /// Keeps `lastToken` across launches; nil: in memory only.
    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private var memoryLastToken: String?
    /// The permission prompt is showing, or about to.
    @ObservationIgnored private var asking = false
    @ObservationIgnored private var tail: Task<Void, Never>?
    /// #903: numbers each step in the MG884 log.
    private static var nextStep = 0

    /// The `UserDefaults` key of the last token this phone registered.
    public nonisolated static let lastTokenKey = "MeatGeek.lastRegisteredPushToken"

    /// Wires itself to `port`, and to `session`'s sign-out
    /// (`SessionModel.beforeSignOut`), which removes this phone's token first.
    /// `defaults` keeps the last registered token across launches (the app
    /// passes `.standard`); nil keeps it in memory.
    public init(port: any NotificationsPort, session: SessionModel, defaults: UserDefaults? = nil) {
        self.port = port
        self.session = session
        self.defaults = defaults
        port.onDeviceToken { [weak self] data in self?.tokenReceived(data) }
        port.onAlertTapped { [weak self] cookID in self?.openCookID = cookID }
        port.onAcknowledgeChosen { [weak self] alert in await self?.acknowledge(alert) }
        port.onAlarmAcknowledgeChosen { [weak self] alarm in await self?.acknowledge(alarm) }
        session.beforeSignOut = { [weak self] in await self?.signingOut() }
    }

    /// #251: follows the system's push-to-start tokens
    /// (`LiveActivities.pushToStartTokens`); each new one is registered with
    /// the phone's device token.
    public func follow(activityStartTokens tokens: AsyncStream<Data>) {
        startTokenTask?.cancel()
        startTokenTask = Task { [weak self] in
            for await token in tokens {
                self?.activityStartTokenReceived(token)
            }
        }
    }

    /// #251: a push-to-start token from the system.
    public func activityStartTokenReceived(_ data: Data) {
        activityStartToken = Self.hex(data)
        enqueue { [self] in await syncRegistration() }
    }

    /// #251: the id at the API of the phone this sign-in registered
    /// (`X-Push-Token-Id` on `POST /cooks`): the server then starts no
    /// second activity on this phone for a cook it started itself.
    public var registeredTokenID: String? { registeredToken.map(Self.tokenID) }

    /// Whether a running cook's screen says alerts are off.
    public var alertsOff: Bool { permission == .denied }

    /// Signed in, or back in the foreground: reads the permission again (it
    /// can change in Settings) and, when granted, asks APNs for the token,
    /// which is then registered. Never asks the User.
    public func refresh() {
        enqueue { [self] in
            permission = await port.permission()
            await registerIfGranted()
        }
    }

    /// A running cook's screen showed: the moment to ask, once. Does
    /// nothing when the User has already answered.
    public func runningCookShown() {
        guard !asking, permission == nil || permission == .notDetermined else { return }
        asking = true
        enqueue { [self] in
            defer { asking = false }
            var current = await port.permission()
            if current == .notDetermined {
                current = await port.requestPermission()
            }
            permission = current
            await registerIfGranted()
        }
    }

    /// The Acknowledge action of a Milestone's alert (#357): acknowledges it
    /// at the API, after the steps already asked for, and hands the answered
    /// cook to `onAcknowledged`. The action can launch the app in the
    /// background, before any screen restored the session, so this restores
    /// it first. A refusal is shown to the User through the port.
    public func acknowledge(_ alert: MilestoneAlert) async {
        mg884Kit.log("model acknowledge enqueue tailBusy=\(self.tail != nil, privacy: .public)")
        enqueue { [self] in
            mg884Kit.log("model acknowledge step start")
            await session.restoreIfNotStarted()
            // Only whether it is signed in: `.signedIn` carries the account's
            // name and email, which never go to the log.
            let signedIn = if case .signedIn = session.state { true } else { false }
            mg884Kit.log("model acknowledge restored signedIn=\(signedIn, privacy: .public)")
            let outcome = await MilestoneAcknowledgement.send(
                session: session, cookID: alert.cookID, milestoneID: alert.milestoneID
            )
            mg884Kit.log("model acknowledge outcome=\(String(describing: outcome).prefix(60), privacy: .public)")
            lastAcknowledgement = outcome
            switch outcome {
            case .acknowledged(let cook):
                onAcknowledged?(cook)
            case .notActive(let problem), .failed(let problem):
                await port.acknowledgeFailed(alert, message: problem.message)
            case .sessionEnded:
                await port.acknowledgeFailed(alert, message: Self.acknowledgeSignedOutMessage)
            }
        }
        await settled()
    }

    /// The Acknowledge action of an Alarm Notification (#296): acknowledges
    /// it at the API, which stops the repeats, as `acknowledge(_:)` does a
    /// Milestone.
    public func acknowledge(_ alarm: AlarmNotification) async {
        enqueue { [self] in
            await session.restoreIfNotStarted()
            let outcome = await AlarmAcknowledgement.send(
                session: session, cookID: alarm.cookID, alarmID: alarm.alarmID
            )
            lastAlarmAcknowledgement = outcome
            switch outcome {
            case .acknowledged(let cook):
                onAcknowledged?(cook)
            case .notActive(let problem), .failed(let problem):
                await port.alarmAcknowledgeFailed(alarm, message: problem.message)
            case .sessionEnded:
                await port.alarmAcknowledgeFailed(alarm, message: Self.alarmAcknowledgeSignedOutMessage)
            }
        }
        await settled()
    }

    /// Why an Alarm's Acknowledge failed when the session is not signed in.
    public nonisolated static let alarmAcknowledgeSignedOutMessage = "Sign in to MeatGeek, then acknowledge the Alarm on the cook's screen."

    /// Why an alert's Acknowledge failed when the session is not signed in.
    public nonisolated static let acknowledgeSignedOutMessage = "Sign in to MeatGeek, then acknowledge the Milestone on the cook's screen."

    /// The screens opened the tapped alert's cook.
    public func cookOpened() {
        openCookID = nil
    }

    /// Waits for every step asked for so far.
    public func settled() async {
        while let task = tail {
            await task.value
            if tail == task { return }
        }
    }

    // MARK: Tokens

    /// The token's hex, as the API takes it.
    public nonisolated static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// The phone's id at the API: the SHA-256 of its token's lowercase hex,
    /// in lowercase hex (`pushTokenId` in push-tokens-repository.ts).
    public nonisolated static func tokenID(_ hexToken: String) -> String {
        hex(Data(SHA256.hash(data: Data(hexToken.lowercased().utf8))))
    }

    /// The last token this phone registered and has not removed, across
    /// launches when `defaults` is given.
    private var lastToken: String? {
        get { defaults.map { $0.string(forKey: Self.lastTokenKey) } ?? memoryLastToken }
        set {
            if let defaults { defaults.set(newValue, forKey: Self.lastTokenKey) } else { memoryLastToken = newValue }
        }
    }

    private func registerIfGranted() async {
        guard permission == .granted else { return }
        port.registerForRemoteNotifications()
        await syncRegistration()
    }

    private func tokenReceived(_ data: Data) {
        deviceToken = Self.hex(data)
        enqueue { [self] in await syncRegistration() }
    }

    /// Registers the current token when permission is granted, the user is
    /// signed in and this sign-in has not registered it yet, then removes the
    /// token it replaces. A failure leaves it unregistered; the next refresh,
    /// cook screen or token tries again.
    private func syncRegistration() async {
        let signIn = session.signIns
        guard permission == .granted, case .signedIn = session.state, signIn != closedSignIn,
              let token = deviceToken,
              token != registeredToken || registeredIn != signIn || activityStartToken != registeredStartToken
        else { return }
        let startToken = activityStartToken
        guard let output = try? await session.perform({ api in
            try await api.registerPushToken(body: .json(.init(token: token, activityStartToken: startToken)))
        }) else { return }
        switch output {
        case .ok, .created:
            let replaced = Set([registeredToken, lastToken].compactMap { $0 }).subtracting([token])
            registeredToken = token
            registeredStartToken = startToken
            registeredIn = signIn
            lastToken = token
            for old in replaced.sorted() { await delete(old) }
        case .unauthorized:
            session.endSession()
        case .badRequest, .internalServerError, .undocumented:
            break
        }
    }

    /// Before the session signs out: the API forgets this phone, then APNs
    /// does, so the signed-out phone gets no alerts even when the delete
    /// failed. Runs after the steps already asked for, and nothing registers
    /// again until the next sign-in. A failure does not stop the sign-out.
    private func signingOut() async {
        closedSignIn = session.signIns
        enqueue { [self] in
            let tokens = Set([registeredToken, lastToken, deviceToken].compactMap { $0 })
            for token in tokens.sorted() {
                await delete(token)
            }
            port.unregisterForRemoteNotifications()
            deviceToken = nil
            registeredToken = nil
            registeredStartToken = nil
            registeredIn = nil
            lastToken = nil
        }
        await settled()
    }

    private func delete(_ token: String) async {
        let id = Self.tokenID(token)
        _ = try? await session.perform { api in try await api.deletePushToken(path: .init(tokenId: id)) }
    }

    private func enqueue(_ step: @escaping @MainActor () async -> Void) {
        let previous = tail
        let n = Self.nextStep
        Self.nextStep += 1
        tail = Task { @MainActor in
            mg884Kit.log("model step \(n, privacy: .public) waits for previous=\(previous != nil, privacy: .public)")
            await previous?.value
            mg884Kit.log("model step \(n, privacy: .public) runs")
            await step()
            mg884Kit.log("model step \(n, privacy: .public) done")
        }
    }
}

/// UI test mode's notifications: no system prompt and no APNs. The
/// permission starts as `MEATGEEK_UI_TEST_NOTIFICATIONS` says ("granted",
/// "denied", otherwise not asked yet) and the prompt is answered "Allow".
/// Registering hands over `StubNotifications.token` at once.
/// `MEATGEEK_UI_TEST_TAPPED_ALERT=<cook id>` delivers a tap on that cook's
/// alert, as if it had launched the app.
@MainActor
public final class StubNotifications: NotificationsPort {
    public static let permissionKey = "MEATGEEK_UI_TEST_NOTIFICATIONS"
    public static let tappedAlertKey = "MEATGEEK_UI_TEST_TAPPED_ALERT"
    /// The device token UI test mode registers: 32 bytes.
    public static let token = Data((0..<32).map { UInt8($0) })

    public private(set) var current: NotificationPermission
    private var tapped: String?
    private var tokenHandler: (@MainActor (Data) -> Void)?

    public init(environment: [String: String]) {
        switch environment[Self.permissionKey] {
        case "granted": current = .granted
        case "denied": current = .denied
        default: current = .notDetermined
        }
        tapped = environment[Self.tappedAlertKey].flatMap { $0.isEmpty ? nil : $0 }
    }

    public func permission() async -> NotificationPermission { current }

    public func requestPermission() async -> NotificationPermission {
        if current == .notDetermined { current = .granted }
        return current
    }

    public func registerForRemoteNotifications() {
        tokenHandler?(Self.token)
    }

    public func unregisterForRemoteNotifications() {}

    public func onDeviceToken(_ handler: @escaping @MainActor (Data) -> Void) {
        tokenHandler = handler
    }

    public func onAlertTapped(_ handler: @escaping @MainActor (String) -> Void) {
        if let tapped {
            self.tapped = nil
            handler(tapped)
        }
    }
}

/// UI test mode's push-token routes: one launch's phones in memory, by id.
public actor StubPushTokens {
    private var registered: [String: Date] = [:]
    private let now: @Sendable () -> Date

    public init(now: @escaping @Sendable () -> Date) {
        self.now = now
    }

    public var ids: [String] { registered.keys.sorted() }

    public func list() -> Operations.ListPushTokens.Output {
        let items = registered.sorted { $0.key < $1.key }.map { Components.Schemas.PushToken(id: $0.key, registeredAt: $0.value) }
        return .ok(.init(body: .json(.init(items: items))))
    }

    public func register(_ input: Operations.RegisterPushToken.Input) -> Operations.RegisterPushToken.Output {
        guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
        let id = NotificationsModel.tokenID(body.token)
        let known = registered[id] != nil
        registered[id] = now()
        let token = Components.Schemas.PushToken(id: id, registeredAt: now())
        return known ? .ok(.init(body: .json(token))) : .created(.init(body: .json(token)))
    }

    public func delete(_ input: Operations.DeletePushToken.Input) -> Operations.DeletePushToken.Output {
        registered[input.path.tokenId] = nil
        return .noContent(.init())
    }
}
