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
            let tab = app.buttons["tab.cooks"]
            try Live.waitFor(tab, "the Cooks tab")
            tab.tap()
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
        try LiveCleanup.run(
            {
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
            },
            cookActive: { proof.cookActive },
            stop: { try proof.stopLeftCook() },
            note: proof.log
        )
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
