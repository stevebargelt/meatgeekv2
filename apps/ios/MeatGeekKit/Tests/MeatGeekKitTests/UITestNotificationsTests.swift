import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// #884: UI test mode on the system's notification center, the seam the UI
/// tests acknowledge a Milestone's Notification through: the environment it
/// keeps for a launch iOS starts itself, the Notification it schedules, and
/// the app it builds (signed in, the notified cook, each acknowledge heard).
@Suite("UI test mode: the system's notifications")
@MainActor
struct UITestNotificationsTests {
    typealias N = UITestNotifications
    static let mode = [UITestMode.environmentKey: "1", N.systemKey: "1"]

    @Test("a UI-test launch in the mode keeps its keys; a launch iOS starts runs on them; another UI-test launch drops them")
    func keptEnvironment() {
        let (defaults, done) = NotificationFixtures.defaults()
        defer { done() }
        let launched = Self.mode.merging([N.postMilestoneKey: "c/m/5"]) { $1 }

        #expect(N.environment(launched: launched, defaults: defaults) == launched)
        #expect(N.environment(launched: ["OTHER": "x"], defaults: defaults) == Self.mode.merging(["OTHER": "x"]) { $1 })

        let plain = [UITestMode.environmentKey: "1"]
        #expect(N.environment(launched: plain, defaults: defaults) == plain)
        #expect(N.environment(launched: [:], defaults: defaults) == [:])
    }

    @Test("a live-proof or verify launch after the mode drops the kept keys and runs on its own environment")
    func liveLaunchDropsKept() {
        let (defaults, done) = NotificationFixtures.defaults()
        defer { done() }
        _ = N.environment(launched: Self.mode, defaults: defaults)

        let live = ["MEATGEEK_LIVE_LOG": "1"]
        #expect(N.environment(launched: live, defaults: defaults) == live)
        #expect(N.environment(launched: ["OTHER": "x"], defaults: defaults) == ["OTHER": "x"])
    }

    @Test("nothing kept: a launch iOS starts runs on its own environment")
    func nothingKept() {
        let (defaults, done) = NotificationFixtures.defaults()
        defer { done() }
        #expect(N.environment(launched: ["OTHER": "x"], defaults: defaults) == ["OTHER": "x"])
        #expect(!N.isEnabled([:]))
        #expect(!N.isEnabled([N.systemKey: "1"]))
        #expect(N.isEnabled(Self.mode))
    }

    @Test("the Milestone Notification to schedule: <cook id>/<milestone id>/<seconds>, in the mode only")
    func scheduledMilestone() {
        let asked = N.scheduledMilestone(Self.mode.merging([N.postMilestoneKey: "cook-a/milestone-b/5"]) { $1 })
        #expect(asked?.alert == MilestoneAlert(cookID: "cook-a", milestoneID: "milestone-b"))
        #expect(asked?.delay == 5)
        for value in ["cook-a/milestone-b", "cook-a//5", "/milestone-b/5", "cook-a/milestone-b/0", "cook-a/milestone-b/x", "a/b/5/6"] {
            #expect(N.scheduledMilestone(Self.mode.merging([N.postMilestoneKey: value]) { $1 }) == nil, "\(value)")
        }
        #expect(N.scheduledMilestone([UITestMode.environmentKey: "1", N.postMilestoneKey: "a/b/5"]) == nil)
    }

    @Test("its payload has the push's keys, which the app reads back as the same Milestone")
    func payload() {
        let alert = MilestoneAlert(cookID: N.notifiedCookID, milestoneID: N.notifiedMilestoneID)
        let info: [AnyHashable: Any] = N.userInfo(alert)
        #expect(AlertResponse(action: AlertPayload.acknowledgeAction, userInfo: info) == .acknowledge(alert))
    }

    @Test("#927: the MG884 steps' Darwin names (StarvedLaunchTests pins MeatGeekUITests' Notified.trace to the same)")
    func traceDarwinNames() {
        #expect(N.traceDarwinName("didReceive.\(AlertPayload.acknowledgeAction)") == "com.meatgeek.uitest.mg884.didReceive.ACKNOWLEDGE_MILESTONE")
        #expect(N.traceDarwinName("beginBackgroundTask") == "com.meatgeek.uitest.mg884.beginBackgroundTask")
    }

    @Test("in the mode: signed in at launch, on the given port; Acknowledge reaches the stub, which reports 200 for the notified cook and 409 for a stopped one")
    func app() async {
        let port = FakeNotifications(.granted)
        let heard = Recorder<String>()
        let app = UITestMode.makeApp(environment: Self.mode, system: (port, { cookID, milestoneID, status in
            heard.record(N.acknowledgeRecord(cookID: cookID, milestoneID: milestoneID, status: status))
        }))
        await app.session.restoreIfNotStarted()
        guard case .signedIn = app.session.state else {
            Issue.record("not signed in: \(app.session.state)")
            return
        }

        await port.chooseAcknowledge(MilestoneAlert(cookID: N.notifiedCookID, milestoneID: N.notifiedMilestoneID))
        guard case .acknowledged(let cook) = app.notifications.lastAcknowledgement else {
            Issue.record("not acknowledged: \(String(describing: app.notifications.lastAcknowledgement))")
            return
        }
        #expect(cook.id == N.notifiedCookID)
        #expect(cook.cuts?.first?.milestones.first?.state == .acknowledged)

        await port.chooseAcknowledge(MilestoneAlert(cookID: "seeded-cook-1", milestoneID: "seeded-milestone-1"))
        #expect(port.acknowledgeFailures.map(\.message) == [MilestoneAcknowledgement.notActiveMessage])
        #expect(heard.all == [
            "POST /cooks/notified-cook/milestones/notified-milestone/acknowledge 200",
            "POST /cooks/seeded-cook-1/milestones/seeded-milestone-1/acknowledge 409",
        ])
    }

    @Test("out of the mode the given port is not used, the session starts signed out, and there is no notified cook")
    func notInMode() async throws {
        let port = FakeNotifications(.granted)
        let app = UITestMode.makeApp(environment: [UITestMode.environmentKey: "1"], system: (port, { _, _, _ in }))
        await app.session.restoreIfNotStarted()
        guard case .signedOut = app.session.state else {
            Issue.record("not signed out: \(app.session.state)")
            return
        }
        await port.chooseAcknowledge(MilestoneAlert(cookID: "seeded-cook-1", milestoneID: "seeded-milestone-1"))
        #expect(app.notifications.lastAcknowledgement == nil)
        // The app's own stub, once signed in, has no notified cook.
        await app.session.signIn()
        let output = try await app.session.perform { api in
            try await api.getCook(.init(path: .init(cookId: N.notifiedCookID)))
        }
        guard case .notFound = output else {
            Issue.record("the notified cook is served: \(output)")
            return
        }
    }

    @Test("the notified cook: running, its Milestone reached")
    func notifiedCook() async throws {
        let (api, _) = StubAPI.uiTestWithLive(clock: StubClock(), notifiedCook: true)
        let cook = try await api.getCook(.init(path: .init(cookId: N.notifiedCookID))).ok.body.json
        #expect(cook.status == .active)
        #expect(cook.cuts?.first?.milestones.map(\.id) == [N.notifiedMilestoneID])
        #expect(cook.cuts?.first?.milestones.first?.state == .reached)
    }
}
