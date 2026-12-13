import Foundation
public import MeatGeekAPI

/// #884: UI test mode on the system's notification center, so the UI tests
/// can work a Milestone's Notification through SpringBoard and reach the
/// handler a pushed one reaches (`SystemNotifications`, its Acknowledge
/// action included): with the app open and after its cook stopped, and
/// (#903) after it was swiped away.
///
/// Launched with `MEATGEEK_UI_TEST=1` and `MEATGEEK_UI_TEST_SYSTEM_NOTIFICATIONS=1`:
///
/// - the app's notifications port is `SystemNotifications`, not
///   `StubNotifications`, and it asks iOS for permission at launch;
/// - the session starts signed in (as after a sign-in on an earlier launch),
///   as it is when iOS starts the app in the background for an action;
/// - the stub serves one more cook, `notifiedCookID`, running, whose
///   Milestone `notifiedMilestoneID` is reached;
/// - each `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge` the stub
///   answers is shown as a local Notification titled `stubAPITitle`, whose
///   body is `acknowledgeRecord(...)`: what the tests read, from SpringBoard,
///   also when the call came from a launch they did not start;
/// - `MEATGEEK_UI_TEST_POST_MILESTONE=<cook id>/<milestone id>/<seconds>`
///   schedules a Milestone Notification with the API's push's category and
///   payload keys (`payloadOf` in apps/api/src/functions/cooks/notifications/wording.ts),
///   due that many seconds later, then shows one titled `scheduledTitle`.
///
/// iOS starts a swiped-away app for an action without the test's launch
/// environment, so the mode's two keys (`MEATGEEK_UI_TEST` and `systemKey`,
/// not `postMilestoneKey`) are kept in `UserDefaults` while they are set
/// (`environment(launched:defaults:)`); a UI-test launch without them, or
/// any other launch with a `MEATGEEK_` key (the live proof's, the verify
/// skill's), removes them.
public enum UITestNotifications {
    public static let systemKey = "MEATGEEK_UI_TEST_SYSTEM_NOTIFICATIONS"
    public static let postMilestoneKey = "MEATGEEK_UI_TEST_POST_MILESTONE"
    /// The `UserDefaults` key of the environment kept for the next launch.
    public static let savedEnvironmentKey = "MeatGeek.uiTestSystemNotificationsEnvironment"

    /// The running cook served in this mode, and its reached Milestone.
    public static let notifiedCookID = "notified-cook"
    public static let notifiedCookName = "Notified cook"
    public static let notifiedMilestoneID = "notified-milestone"

    /// The scheduled Milestone Notification's title and body: as the API's
    /// for a Brisket's "pull" Milestone at 203 °F.
    public static let milestoneTitle = "Notified cook: Brisket reached 203°F"
    public static let milestoneBody = "Time to pull."
    /// The Notification that says the Milestone Notification is scheduled.
    public static let scheduledTitle = "UI test: Milestone Notification scheduled"
    /// The title of the Notification each stub acknowledge shows.
    public static let stubAPITitle = "Stub API"
    /// #903: the Darwin notification posted once each stub acknowledge is
    /// shown, so a UI test can wait for it without querying SpringBoard (its
    /// snapshots take the CPU a background-launched app is starved of).
    public static let acknowledgedDarwinName = "com.meatgeek.uitest.acknowledged"
    /// #927: the Darwin notification the app posts, in this mode only, at
    /// each MG884 step the swiped-away UI test reads when the acknowledge
    /// never comes: `didReceive.<action identifier>` and
    /// `beginBackgroundTask` (only when iOS gave the time). The UI test
    /// cannot read the app's log, so these mirror it.
    public static func traceDarwinName(_ step: String) -> String {
        "com.meatgeek.uitest.mg884.\(step)"
    }

    public static func isEnabled(_ environment: [String: String]) -> Bool {
        UITestMode.isEnabled(environment) && environment[systemKey] == "1"
    }

    /// The environment the app runs on: `launched`, or, when no test started
    /// the launch, `launched` with the kept keys of the last UI-test launch
    /// in this mode. A UI-test launch keeps the keys when it is in this
    /// mode, and removes them when it is not. Any other launch a test started
    /// (one with a `MEATGEEK_` key, such as the live proof's and the verify
    /// skill's `MEATGEEK_LIVE_LOG`) removes them too, so it never runs on the
    /// stub after a UI test left the keys on the same simulator.
    public static func environment(launched: [String: String], defaults: UserDefaults) -> [String: String] {
        let testLaunch = launched.keys.contains { $0.hasPrefix("MEATGEEK_") }
        if testLaunch {
            if isEnabled(launched) {
                defaults.set([UITestMode.environmentKey: "1", systemKey: "1"], forKey: savedEnvironmentKey)
            } else {
                defaults.removeObject(forKey: savedEnvironmentKey)
            }
            return launched
        }
        guard let saved = defaults.dictionary(forKey: savedEnvironmentKey) as? [String: String] else { return launched }
        return launched.merging(saved) { _, kept in kept }
    }

    /// A Milestone Notification to schedule, and in how many seconds.
    public struct ScheduledMilestone: Equatable, Sendable {
        public let alert: MilestoneAlert
        public let delay: TimeInterval
    }

    /// The Milestone Notification `postMilestoneKey` asks for; nil when it is
    /// unset or not `<cook id>/<milestone id>/<seconds>` with seconds over 0.
    public static func scheduledMilestone(_ environment: [String: String]) -> ScheduledMilestone? {
        guard isEnabled(environment), let value = environment[postMilestoneKey] else { return nil }
        let parts = value.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3, !parts[0].isEmpty, !parts[1].isEmpty,
              let delay = TimeInterval(parts[2]), delay > 0
        else { return nil }
        return ScheduledMilestone(alert: MilestoneAlert(cookID: parts[0], milestoneID: parts[1]), delay: delay)
    }

    /// A Milestone Notification's payload keys, as the API's push carries them.
    public static func userInfo(_ alert: MilestoneAlert) -> [String: String] {
        [AlertPayload.cookIDKey: alert.cookID, AlertPayload.milestoneIDKey: alert.milestoneID]
    }

    /// What the stub shows for one acknowledge it answered.
    public static func acknowledgeRecord(cookID: String, milestoneID: String, status: Int) -> String {
        "POST /cooks/\(cookID)/milestones/\(milestoneID)/acknowledge \(status)"
    }

    /// The status code of the stub's answer to an acknowledge.
    public static func status(_ output: Operations.AcknowledgeMilestone.Output) -> Int {
        switch output {
        case .ok: 200
        case .badRequest: 400
        case .unauthorized: 401
        case .forbidden: 403
        case .notFound: 404
        case .conflict: 409
        case .internalServerError: 500
        case .undocumented(let status, _): status
        }
    }

    /// The running cook served in this mode: on `StubDevices.neverHeardID`,
    /// so no live readings follow it, with one Brisket whose "pull"
    /// Milestone at 203 °F was reached at `now`.
    static func notifiedCook(now: Date) -> Cook {
        Cook(
            id: notifiedCookID,
            userId: StubDevices.userID,
            deviceId: StubDevices.neverHeardID,
            name: notifiedCookName,
            status: .active,
            startTime: now.addingTimeInterval(-6 * 3600),
            smokerTarget: 225,
            cuts: [.init(
                id: "notified-cut",
                name: "Brisket",
                meatType: "brisket",
                weight: 10,
                foodPort: ._1,
                milestones: [.init(
                    id: notifiedMilestoneID, temperature: 203, action: "pull", state: .reached, reachedAt: now
                )]
            )]
        )
    }
}
