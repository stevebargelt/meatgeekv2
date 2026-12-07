import MeatGeekKit
import SwiftUI

/// The root screen: one of the sign-in states, or the signed-in tabs.
struct RootView: View {
    let root: RootModel
    let session: SessionModel
    /// The clock the screens read: the device's, or UI test mode's.
    var now: @Sendable () -> Date = { Date() }
    /// What an active cook's live panel connects with.
    var live: LiveServices?
    /// Alerts on this phone; nil in previews.
    var notifications: NotificationsModel?
    /// The lock-screen activities, and what they follow readings with.
    var activities: (any LiveActivities)?
    var activityLive: LiveServices?
    /// A cook to open, from a tapped lock-screen activity.
    var openCook: Binding<String?> = .constant(nil)

    var body: some View {
        switch session.state {
        case .notConfigured:
            NotConfiguredView(root: root)
        case .signedOut(let message):
            SignedOutView(root: root, session: session, notice: message, error: nil)
        case .failed(let message):
            SignedOutView(root: root, session: session, notice: nil, error: message)
        case .signingIn:
            ProgressView("Signing in…")
                .accessibilityIdentifier(AccessibilityID.signingIn)
        case .signedIn:
            SignedInView(
                session: session, now: now, live: live, notifications: notifications,
                activities: activities, activityLive: activityLive, openCook: openCook
            )
        }
    }
}

/// #656: only when the live proof launched the app with MEATGEEK_LIVE_LOG=1:
/// each API request still waiting, with its age, over every screen, so a
/// failed step names the request its screen waited for
/// (MeatGeekLiveUITests' `LiveSteps`). Nothing shows while none waits. Taps
/// go through it.
struct WaitingRequestsView: View {
    let log: RequestLog

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let waiting = log.waiting()
            if !waiting.isEmpty {
                Text(waiting.joined(separator: "\n"))
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .padding(4)
                    .background(.thinMaterial)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier(AccessibilityID.waitingRequests)
            }
        }
    }
}

/// Identifiers the UI tests find elements by.
enum AccessibilityID {
    static let title = "root.title"
    static let version = "root.version"
    static let signingIn = "root.signingIn"
    static let notConfigured = "notConfigured.title"
    static let signIn = "signedOut.signIn"
    static let signedOutNotice = "signedOut.notice"
    static let signedOutError = "signedOut.error"
    static let accountMenu = "account.menu"
    static let accountName = "account.displayName"
    static let signOut = "account.signOut"
    static let devicesTab = "tab.devices"
    static let claimDevice = "devices.claim"
    static let devicesLoading = "devices.loading"
    static let devicesEmpty = "devices.empty"
    static let devicesError = "devices.error"
    static let devicesNotice = "devices.notice"
    static let devicesCooksProblem = "devices.cooksProblem"
    static func deviceRow(_ id: String) -> String { "device.row.\(id)" }
    static func deviceName(_ id: String) -> String { "device.name.\(id)" }
    static func deviceConnection(_ id: String) -> String { "device.connection.\(id)" }
    static func deviceCooking(_ id: String) -> String { "device.cooking.\(id)" }
    static func deviceRename(_ id: String) -> String { "device.rename.\(id)" }
    static func deviceRelease(_ id: String) -> String { "device.release.\(id)" }
    static let detailRename = "deviceDetail.rename"
    static let detailRelease = "deviceDetail.release"
    static let detailTemperatureUnit = "deviceDetail.temperatureUnit"
    static let detailTemperatureUnitProblem = "deviceDetail.temperatureUnitProblem"
    static let confirmRelease = "release.confirm"
    static let claimDeviceID = "claim.deviceID"
    static let claimCode = "claim.claimCode"
    static let claimName = "claim.name"
    static let claimLocation = "claim.location"
    static let claimSubmit = "claim.submit"
    static let claimCancel = "claim.cancel"
    static let claimProblem = "claim.problem"
    static let renameName = "rename.name"
    static let renameSave = "rename.save"
    static let renameCancel = "rename.cancel"
    static let renameProblem = "rename.problem"
    static func deviceStartCook(_ id: String) -> String { "device.startCook.\(id)" }
    static let detailStartCook = "deviceDetail.startCook"
    static let detailOpenCook = "deviceDetail.openCook"
    static let cooksTab = "tab.cooks"
    static let cooksLoading = "cooks.loading"
    static let cooksEmpty = "cooks.empty"
    static let cooksError = "cooks.error"
    static let cooksMoreProblem = "cooks.moreProblem"
    static let cooksLoadMore = "cooks.loadMore"
    static let cooksFilter = "cooks.filter"
    static let cooksFilterSummary = "cooks.filterSummary"
    static let cooksClearFilters = "cooks.clearFilters"
    static let cooksStartCook = "cooks.startCook"
    static let cooksStartNote = "cooks.startNote"
    static func cookRow(_ id: String) -> String { "cook.row.\(id)" }
    static func cookName(_ id: String) -> String { "cook.name.\(id)" }
    static func cookStatus(_ id: String) -> String { "cook.status.\(id)" }
    static let cookDetailLoading = "cookDetail.loading"
    static let cookDetailNotFound = "cookDetail.notFound"
    static let cookDetailError = "cookDetail.error"
    static let cookDetailStatus = "cookDetail.status"
    static let cookDetailEnded = "cookDetail.ended"
    static let cookDetailStop = "cookDetail.stop"
    static let cookDetailStopProblem = "cookDetail.stopProblem"
    static let cookDetailEditTargets = "cookDetail.editTargets"
    static let cookDetailAlertsOff = "cookDetail.alertsOff"
    static let cookDetailOpenSettings = "cookDetail.openSettings"
    static func editTarget(_ key: String) -> String { "editTargets.target.\(key)" }
    static let editTargetsSave = "editTargets.save"
    static let editTargetsProblem = "editTargets.problem"
    static let cookDetailSmokerTarget = "cookDetail.smokerTarget"
    static let cookDetailSmokerRange = "cookDetail.smokerRange"
    static let cookDetailSmokerReady = "cookDetail.smokerReady"
    static let cookDetailEditSmoker = "cookDetail.editSmoker"
    static let editSmokerTarget = "editSmoker.target"
    static let editSmokerRange = "editSmoker.range"
    static let editSmokerSave = "editSmoker.save"
    static let editSmokerProblem = "editSmoker.problem"
    static let accountSmokerRange = "account.smokerRange"
    static let defaultSmokerRangeField = "defaultSmokerRange.field"
    static let defaultSmokerRangeSave = "defaultSmokerRange.save"
    static let defaultSmokerRangeProblem = "defaultSmokerRange.problem"
    static let chart = "chart.chart"
    static let chartLoading = "chart.loading"
    static let chartNotAvailable = "chart.notAvailable"
    static let chartError = "chart.error"
    static let chartRetry = "chart.retry"
    static let chartEmpty = "chart.empty"
    static let liveBadge = "live.badge"
    static func liveChannel(_ channel: String) -> String { "live.channel.\(channel)" }
    static func liveTarget(_ channel: String) -> String { "live.target.\(channel)" }
    static let liveReadingTime = "live.readingTime"
    static let liveConnectionLog = "live.connectionLog"
    /// #656: the API requests still waiting, under the live proof.
    static let waitingRequests = "live.waitingRequests"
    static let liveFirstReading = "live.firstReading"
    static let liveSignedOut = "live.signedOut"
    static let liveTestMenu = "live.test.menu"
    static let liveTestDrop = "live.test.drop"
    static let liveTestReconnect = "live.test.reconnect"
    static let liveTestAdvanceClock = "live.test.advanceClock"
    static let liveTestCookStopped = "live.test.cookStopped"
    static let confirmStop = "stop.confirm"
    static let startDevice = "startCook.device"
    static let startName = "startCook.name"
    static func startTarget(_ key: String) -> String { "startCook.target.\(key)" }
    static let startSubmit = "startCook.submit"
    static let startCancel = "startCook.cancel"
    static let startProblem = "startCook.problem"
    static let startOpenActive = "startCook.openActive"
    static let startOpenSaved = "startCook.openSaved"
    // Cuts and Milestones (#357). `form` is "startCook" or "editTargets";
    // a Cut and a Milestone are numbered from 0 in the form's order.
    static func addCut(_ form: String) -> String { "\(form).addCut" }
    static func cutField(_ form: String, _ cut: Int, _ field: String) -> String { "\(form).cut.\(cut).\(field)" }
    static func milestoneField(_ form: String, _ cut: Int, _ milestone: Int, _ field: String) -> String {
        "\(form).cut.\(cut).milestone.\(milestone).\(field)"
    }
    static func cookDetailCut(_ port: Int) -> String { "cookDetail.cut.\(port)" }
    static func cookDetailMilestone(_ id: String) -> String { "cookDetail.milestone.\(id)" }
    static func cookDetailMilestoneState(_ id: String) -> String { "cookDetail.milestone.\(id).state" }
    static func cookDetailAcknowledge(_ id: String) -> String { "cookDetail.acknowledge.\(id)" }
    static let cookDetailAcknowledgeProblem = "cookDetail.acknowledgeProblem"
    static func cookDetailAlarm(_ id: String) -> String { "cookDetail.alarm.\(id)" }
    static func cookDetailAcknowledgeAlarm(_ id: String) -> String { "cookDetail.acknowledgeAlarm.\(id)" }
    static let cookDetailAcknowledgeAlarmProblem = "cookDetail.acknowledgeAlarmProblem"
}

/// The app name and version, at the top of the signed-out screens.
struct AppHeader: View {
    let root: RootModel

    var body: some View {
        VStack(spacing: 8) {
            Text(root.title)
                .font(.largeTitle.bold())
                .accessibilityIdentifier(AccessibilityID.title)
            Text(root.versionText)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier(AccessibilityID.version)
        }
    }
}

#Preview("Not configured") {
    RootView(
        root: RootModel(appVersion: AppVersion(marketingVersion: "0.1.0", buildNumber: "1")),
        session: .notConfigured()
    )
}
