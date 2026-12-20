import XCTest

/// The verify-meatgeek skill's iOS journeys (.claude/skills/verify-meatgeek,
/// "iOS"): the real app in the simulator against dev, signed in as the
/// account `az` is signed in as. The app's Debug-only `InjectedTokenProvider`
/// takes that account's API token from `MEATGEEK_VERIFY_ACCESS_TOKEN`, so no
/// Microsoft page is driven; everything after sign-in is the real API,
/// SignalR and Cosmos.
///
/// Only the `Verify` test plan runs these, through the skill's
/// `scripts/ios.sh`, which passes the token and the inputs as
/// `TEST_RUNNER_MEATGEEK_VERIFY_*` and sends the Verification Device's
/// Readings. Without a token every test here skips, so the `Live` plan (which
/// skips this class too) can never run them by accident.
///
/// The Device is only ever the Verification Device the inputs name, never the
/// owner's own. Screenshots and accessibility trees go to the result bundle;
/// none is taken while the claim form shows the claim code.
final class VerifyUITests: XCTestCase {
    typealias ID = LiveProofUITests.ID

    private var env: [String: String] { ProcessInfo.processInfo.environment }

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let token = env["MEATGEEK_VERIFY_ACCESS_TOKEN"], !token.isEmpty else {
            throw XCTSkip("MEATGEEK_VERIFY_ACCESS_TOKEN is not set: run .claude/skills/verify-meatgeek/scripts/ios.sh")
        }
    }

    /// The app, launched signed in with the injected token.
    @MainActor
    private func launch() throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["MEATGEEK_VERIFY_ACCESS_TOKEN"] = env["MEATGEEK_VERIFY_ACCESS_TOKEN"]
        app.launchEnvironment["MEATGEEK_LIVE_LOG"] = "1"
        app.launch()
        let menu = app.buttons[ID.accountMenu]
        let signInButton = app.buttons[ID.signIn]
        let outcome = try Live.firstOf("launch", bound: LiveBound.app, [
            ("signed in", { menu.exists }),
            ("signed out", { signInButton.exists }),
        ])
        if outcome == "signed out" {
            throw LiveFailure("the app launched signed out: a Release build, or a token it could not read")
        }
        return app
    }

    /// A screenshot and the accessibility tree, both kept in the result bundle.
    @MainActor
    static func shot(_ app: XCUIApplication, _ name: String) {
        Live.screenshot(app, name)
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "\(name).tree.txt"
        tree.lifetime = .keepAlways
        XCTContext.runActivity(named: "Tree \(name)") { $0.add(tree) }
    }

    /// Cook history: the Cooks tab lists the account's Cooks; a finished
    /// Cook (`MEATGEEK_VERIFY_COOK_ID`, the newest completed one, which the
    /// runner reads from the API) opens and reads Completed. Read-only.
    @MainActor
    func testCookHistory() throws {
        guard let cookID = env["MEATGEEK_VERIFY_COOK_ID"], !cookID.isEmpty else {
            throw XCTSkip("MEATGEEK_VERIFY_COOK_ID is not set")
        }
        let steps = LiveSteps()
        let app = try steps.run("1. launch signed in") { try launch() }
        try steps.run("2. the Cooks tab lists the finished cook") {
            try Live.openTab(app, id: "tab.cooks", title: "Cooks")
            let row = app.descendants(matching: .any)["cook.row.\(cookID)"]
            let failed = app.staticTexts["cooks.error"]
            let outcome = try Live.firstOf("cooks list", bound: LiveBound.app, [
                ("listed", { row.exists }),
                ("error", { failed.exists }),
            ])
            if outcome == "error" { throw LiveFailure("GET /cooks failed: \"\(failed.label)\"") }
            Self.shot(app, "1-cooks-list")
            row.tap()
        }
        try steps.run("3. the cook screen reads Completed") {
            let proof = Proof(app: app, inputs: .verify(deviceID: "", claim: .alreadyClaimed), steps: steps)
            _ = try proof.waitStatus("the finished cook's status", ["Status, Completed"])
            XCTAssertFalse(app.buttons[ID.cookStop].exists, "a finished cook offers Stop cook")
            Self.shot(app, "2-cook-detail")
        }
    }

    /// Start and stop a Cook on the Verification Device
    /// (`MEATGEEK_VERIFY_DEVICE_ID`): claims it first when it is not the
    /// account's (with `MEATGEEK_VERIFY_CLAIM_CODE`), starts a cook from its
    /// screen, sees a Reading the runner's simdevice pushed, stops the cook.
    /// The device stays claimed. A cook this run started is stopped whatever
    /// step fails.
    @MainActor
    func testStartStopCook() throws {
        guard let deviceID = env["MEATGEEK_VERIFY_DEVICE_ID"], !deviceID.isEmpty else {
            throw XCTSkip("MEATGEEK_VERIFY_DEVICE_ID is not set")
        }
        let code = env["MEATGEEK_VERIFY_CLAIM_CODE"] ?? ""
        let inputs = LiveInputs.verify(
            deviceID: deviceID,
            claim: LiveInputs.isClaimCode(code) ? .code(code) : .alreadyClaimed,
            runID: env["MEATGEEK_VERIFY_RUN_ID"]
        )
        let steps = LiveSteps()
        let app = try steps.run("1. launch signed in") { try launch() }
        let proof = Proof(app: app, inputs: inputs, steps: steps)
        proof.cookNamePrefix = "verify ios"
        _ = addUIInterruptionMonitor(withDescription: "a system alert") { alert in
            MainActor.assumeIsolated {
                proof.logAlert(alert)
                return proof.answer(alert)
            }
        }
        // The verify journey launches the app with no token handoff, so it
        // has no API fallback (#1074 is the live proof's).
        let cleanup = LiveCleanup(
            cookActive: { proof.cookActive }, stop: { try proof.stopLeftCook() },
            stopThroughAPI: { throw LiveFailure("the verify journey has no API token") },
            note: proof.log)
        cleanup.stopOnTeardown(of: self)
        try cleanup.run {
            do {
                let listed = try steps.run("2. the Devices tab lists the account's devices") {
                    try proof.openDevices()
                }
                if !listed {
                    try steps.run("3. claim the Verification Device with its code") { try proof.claim() }
                }
                Self.shot(app, "1-devices-tab")
                let startedAt = try steps.run("4. start a cook") { try proof.startCook() }
                Self.shot(app, "2-cook-started")
                try steps.run("5. a pushed reading reaches the cook screen") {
                    try proof.pushedReading(since: startedAt)
                }
                Self.shot(app, "3-cook-live")
                try steps.run("6. stop the cook") { try proof.stopCook() }
                Self.shot(app, "4-cook-stopped")
            } catch {
                proof.failureScreenshot()
                throw error
            }
        }
    }

    /// #737: an open Cook screen follows `cook_changed` with no reload. The
    /// runner (`ios.sh drive cuts-milestones`) started a Cook through the API
    /// on the Verification Device (`MEATGEEK_VERIFY_COOK_ID`), with one Cut
    /// and one Milestone (`MEATGEEK_VERIFY_MILESTONE_ID`) below simdevice's
    /// Food Port 1 temperature, and a Smoker Target of 225 °F. This test opens
    /// that Cook's screen (step 2). Before any Reading, the runner sets the
    /// Smoker Target to 240 °F through the API, as another phone would: only
    /// `cook_changed` can show it (step 3, #760). The screen shows the
    /// Milestone Pending (step 4). Only then does the runner send Readings,
    /// which reach the Milestone (step 5). Once the last Reading has landed,
    /// the runner acknowledges the Milestone through the API; with no Reading
    /// left to make the screen read the Cook again, only `cook_changed` can
    /// show it Acknowledged (step 6).
    /// Never pull-to-refresh, never reopen the screen. The runner stops the
    /// Cook whatever happens here.
    @MainActor
    func testCutsMilestones() throws {
        guard let deviceID = env["MEATGEEK_VERIFY_DEVICE_ID"], !deviceID.isEmpty,
              let cookID = env["MEATGEEK_VERIFY_COOK_ID"], !cookID.isEmpty,
              let milestoneID = env["MEATGEEK_VERIFY_MILESTONE_ID"], !milestoneID.isEmpty
        else {
            throw XCTSkip("MEATGEEK_VERIFY_DEVICE_ID, MEATGEEK_VERIFY_COOK_ID and MEATGEEK_VERIFY_MILESTONE_ID are not set")
        }
        let inputs = LiveInputs.verify(deviceID: deviceID, claim: .alreadyClaimed, runID: env["MEATGEEK_VERIFY_RUN_ID"])
        let steps = LiveSteps()
        let app = try steps.run("1. launch signed in") { try launch() }
        let proof = Proof(app: app, inputs: inputs, steps: steps)
        _ = addUIInterruptionMonitor(withDescription: "a system alert") { alert in
            MainActor.assumeIsolated {
                proof.logAlert(alert)
                return proof.answer(alert)
            }
        }
        let state = app.staticTexts["cookDetail.milestone.\(milestoneID).state"]
        let acknowledge = app.buttons["cookDetail.acknowledge.\(milestoneID)"]
        // The notification prompt can come up over a running Cook's screen and
        // hide it from existence checks: answered as it comes (#461).
        let clearing = {
            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            if let alert = [springboard.alerts.firstMatch, app.alerts.firstMatch].first(where: { $0.exists }) {
                proof.logAlert(alert)
                _ = proof.answer(alert)
            }
        }
        // The Cuts sit below the live panel and the chart in a lazy List: swipe
        // up to build the row, and again whenever the growing chart pushes it
        // out. Never down: at the top that is pull-to-refresh.
        let read = { (try? state.snapshot())?.label }
        // The Milestone's state once `accept` takes it, or nil at the bound.
        func readState(within bound: TimeInterval, accept: (String) -> Bool) -> String? {
            LiveScroll.find(
                by: Date().addingTimeInterval(bound), limit: 12,
                clearing: clearing, scroll: { !state.exists }, swipe: { app.swipeUp() }
            ) { read().flatMap { accept($0) ? $0 : nil } }.found
        }
        func waitState(_ label: String, bound: TimeInterval) throws {
            guard readState(within: bound, accept: { $0 == label }) != nil else {
                throw LiveFailure("the Milestone did not show \"\(label)\" within \(Int(bound)) s (it shows \(read().map { "\"\($0)\"" } ?? "nothing"))")
            }
        }
        do {
            try steps.run("2. open the Cook's screen from its Device") {
                guard try proof.openDevices() else {
                    throw LiveFailure("\(deviceID) is not on the Devices tab: run ios.sh drive start-stop once to claim it")
                }
                app.buttons[ID.deviceRow(deviceID)].tap()
                // A Device with a running Cook can open straight onto the Cook's
                // screen; otherwise its screen offers Open the cook.
                let open = app.buttons[ID.detailOpenCook]
                let onCook = { app.staticTexts[ID.liveBadge].exists || app.staticTexts[ID.cookStatus].exists }
                let first = try Live.firstOf("the device's screen", bound: LiveBound.app, [
                    ("the cook screen", onCook),
                    ("Open the cook", { open.exists }),
                ], clearing: clearing)
                if first == "Open the cook" {
                    open.tap()
                    _ = try Live.firstOf("the cook screen", bound: LiveBound.app, [("open", onCook)], clearing: clearing)
                }
                proof.log("Opened cook \(cookID)")
            }
            try steps.run("3. a Smoker Target set through the API shows with no Reading: 240 °F, no reload") {
                let target = app.staticTexts[ID.cookSmokerTarget]
                let want = "Smoker target, 240 °F"
                let seen = LiveScroll.find(
                    by: Date().addingTimeInterval(LiveBound.app), limit: 4,
                    clearing: clearing, scroll: { !target.exists }, swipe: { app.swipeUp() }
                ) { Live.label(target) == want ? true : nil }.found
                guard seen != nil else {
                    throw LiveFailure("the details' Smoker target did not become \"\(want)\" within \(Int(LiveBound.app)) s (it shows \(Live.label(target).map { "\"\($0)\"" } ?? "nothing"))")
                }
                Self.shot(app, "0-smoker-target")
            }
            try steps.run("4. the cook screen shows the Milestone Pending") {
                guard let seen = readState(within: LiveBound.app, accept: { _ in true }) else { throw LiveFailure("the Milestone's row did not appear within \(Int(LiveBound.app)) s") }
                // Reached already would make the rest prove nothing: the screen
                // must have read it Pending before any Reading was sent.
                guard seen == "Pending" else { throw LiveFailure("the Milestone shows \"\(seen)\" before any Reading: expected Pending") }
                Self.shot(app, "1-milestone-pending")
            }
            try steps.run("5. Readings reach the Milestone: Reached, with Acknowledge, no reload") {
                try waitState("Reached", bound: LiveBound.milestoneReached)
                try Live.waitFor(acknowledge, "Acknowledge on the reached Milestone")
                Self.shot(app, "2-milestone-reached")
            }
            try steps.run("6. acknowledged through the API with no Reading arriving: Acknowledged, no reload") {
                try waitState("Acknowledged", bound: LiveBound.milestoneAcknowledged)
                try Live.waitGone(acknowledge, "Acknowledge on the acknowledged Milestone")
                Self.shot(app, "3-milestone-acknowledged")
            }
        } catch {
            proof.failureScreenshot()
            throw error
        }
    }
}

extension LiveInputs {
    /// The verify journeys' inputs: no Microsoft credentials (the token is
    /// injected), only the Device and its claim.
    static func verify(deviceID: String, claim: Claim, runID: String? = nil) -> LiveInputs {
        LiveInputs(
            upn: "", password: "", totpSecret: "", deviceID: deviceID, claim: claim,
            runID: runID.flatMap { $0.isEmpty ? nil : $0 } ?? utcStamp(Date())
        )
    }
}
