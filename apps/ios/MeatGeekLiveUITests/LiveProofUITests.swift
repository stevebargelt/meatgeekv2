import XCTest

/// The live iOS proof (HAR-169, goal HAR-157): the real app, in the
/// simulator, against dev. The acceptance user signs in through Microsoft's
/// real pages with a TOTP code, claims the iOS device with the code it
/// reports (unless an earlier run left it claimed), starts a cook on it, sees
/// a reading the device pushed, stops the cook and releases the device. The
/// iOS twin of apps/web-e2e/live/browser-proof.live.ts; see "Live iOS proof"
/// in docs/development/live-acceptance.md.
///
/// It runs only from the `Live` test plan (apps/ios/Live.xctestplan), which
/// the `MeatGeek` scheme does not run by default, through
/// apps/ios/scripts/run-live-proof.sh, which sends the device's readings for
/// the length of the run.
///
/// Nothing secret is written out. The password, the TOTP code and the claim
/// code are pasted, never typed (XCTest logs every typed string), and never
/// printed: a pasted field is read back only to compare it in the test runner. Screenshots are taken only before Microsoft's
/// sign-in sheet is open (a failure to open it) or once sign-in has finished
/// (Microsoft's pages show the UPN), and never of the claim form (it shows the
/// claim code); the test plan keeps no automatic screenshot.
final class LiveProofUITests: XCTestCase {
    /// `AccessibilityID` in MeatGeek/RootView.swift.
    enum ID {
        static let signIn = "signedOut.signIn"
        static let signedOutError = "signedOut.error"
        static let notConfigured = "notConfigured.title"
        static let accountMenu = "account.menu"
        static let signOut = "account.signOut"
        static let devicesTab = "tab.devices"
        static let devicesLoading = "devices.loading"
        static let devicesEmpty = "devices.empty"
        static let devicesError = "devices.error"
        static let claimDevice = "devices.claim"
        static func deviceRow(_ id: String) -> String { "device.row.\(id)" }
        static let claimDeviceID = "claim.deviceID"
        static let claimCode = "claim.claimCode"
        static let claimName = "claim.name"
        static let claimSubmit = "claim.submit"
        static let claimProblem = "claim.problem"
        static let detailStartCook = "deviceDetail.startCook"
        static let detailOpenCook = "deviceDetail.openCook"
        static let detailRelease = "deviceDetail.release"
        static let confirmRelease = "release.confirm"
        static let startName = "startCook.name"
        static func startTarget(_ key: String) -> String { "startCook.target.\(key)" }
        static let startSubmit = "startCook.submit"
        static let startProblem = "startCook.problem"
        static let startOpenSaved = "startCook.openSaved"
        static let cookStatus = "cookDetail.status"
        static let cookSmokerTarget = "cookDetail.smokerTarget"
        static func cookCut(_ port: Int) -> String { "cookDetail.cut.\(port)" }
        static func cookMilestone(_ id: String) -> String { "cookDetail.milestone.\(id)" }
        static func cookMilestoneState(_ id: String) -> String { "cookDetail.milestone.\(id).state" }
        static func cookAcknowledge(_ id: String) -> String { "cookDetail.acknowledge.\(id)" }
        static let cookStop = "cookDetail.stop"
        static let cookStopProblem = "cookDetail.stopProblem"
        static let confirmStop = "stop.confirm"
        static let liveBadge = "live.badge"
        static func liveChannel(_ channel: String) -> String { "live.channel.\(channel)" }
        static let liveConnectionLog = "live.connectionLog"
        static let waitingRequests = "live.waitingRequests"
        static let chart = "chart.chart"
    }

    static let deviceName = "iOS acceptance smoker"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testLiveProof() throws {
        let steps = LiveSteps()
        let inputs = try steps.run("0. inputs") {
            try LiveInputs.read(ProcessInfo.processInfo.environment).get()
        }
        let app = XCUIApplication()
        // #401: the cook screen shows what its live connections did.
        app.launchEnvironment["MEATGEEK_LIVE_LOG"] = "1"
        // #882: the app writes its token to the runner's handshake directory,
        // so steps 5.1–5.3 call the API as the same user (`LiveAPI`).
        if let dir = inputs.handshakeDir {
            app.launchEnvironment[LiveAPI.environmentKey] = LiveAPI(dir: dir).path
        }
        let proof = Proof(app: app, inputs: inputs, steps: steps)
        // #656: a failed step names the app's requests still waiting.
        steps.waitingRequests = { Live.label(app.staticTexts[ID.waitingRequests]) }
        // #434: once signed in, and for the rest of the run (the #365
        // cleanup included), a system alert that blocks a tap (the
        // notification permission prompt the cook screen asks for) is
        // answered and named in the run's log, not dismissed silently.
        // #450: not before, so sign-in's system "wants to use … to sign in"
        // alert is never handed to a monitor.
        proof.watchAlerts = { [unowned self, unowned proof] in
            _ = addUIInterruptionMonitor(withDescription: "a system alert") { alert in
                MainActor.assumeIsolated {
                    proof.logAlert(alert)
                    return proof.answer(alert)
                }
            }
        }
        // #365: whatever step fails, a cook this run started is stopped
        // before the run ends (after the failure screenshot, which shows
        // where it stopped). #761: also when XCTest itself stops the test.
        // #1074: when the app's Stop gets no answer, the runner stops it
        // through the API itself, with the token the app handed over.
        let cleanup = LiveCleanup(
            cookActive: { proof.cookActive }, stop: { try proof.stopLeftCook() },
            stopThroughAPI: {
                guard let dir = inputs.handshakeDir else {
                    throw LiveFailure("no handshake directory, so no token from the app")
                }
                return try LiveAPI(dir: dir).stopActiveCooks(on: inputs.deviceID, configuration: .ephemeral)
            },
            note: proof.log)
        cleanup.stopOnTeardown(of: self)
        try cleanup.run {
            do {
                try proof.run()
            } catch {
                proof.failureScreenshot()
                throw error
            }
        }
    }
}

/// The proof's state across its steps: whether sign-in has finished and
/// whether the claim form is open decide whether a failure screenshot is safe.
@MainActor
final class Proof {
    typealias ID = LiveProofUITests.ID

    let app: XCUIApplication
    let inputs: LiveInputs
    let steps: LiveSteps
    private var signedIn = false
    /// Microsoft's UPN page is up: from here until signed in, a screen can
    /// show what was pasted.
    private var sheetOpen = false
    private var onClaimForm = false
    /// From the tap on Start until the cook screen shows it Completed: a
    /// cook this run started may be active (#365).
    private(set) var cookActive = false
    /// #461: step 4 answered a system alert with Allow (taken to be the
    /// notification prompt), so step 5 does not wait for the prompt.
    private var promptAnswered = false
    /// #881: the live badge's label when step 5 saw the panel Live with a
    /// reading, for step 7.
    private var liveBadgeSeen: String?
    /// Called once, when step 1 (sign-in) has passed: the test case registers
    /// its interruption monitor for the rest of the run (#434, #450).
    var watchAlerts: () -> Void = {}
    /// The started cook's name, before the run id. VerifyUITests names its own.
    var cookNamePrefix = "acceptance ios"

    init(app: XCUIApplication, inputs: LiveInputs, steps: LiveSteps) {
        self.app = app
        self.inputs = inputs
        self.steps = steps
    }

    /// One line of the run's log: notes and METRIC lines, never an input's value.
    func log(_ line: String) { print(line) }

    private var row: XCUIElement { app.buttons[ID.deviceRow(inputs.deviceID)] }
    private var status: XCUIElement { app.staticTexts[ID.cookStatus] }
    /// The cook's status label, or nil when the row is not in the hierarchy.
    /// A snapshot (`Live.label`), not `status.label`: the List rebuilds the
    /// row as the chart above it loads, and `.label` on a row that left
    /// between `exists` and the read fails the test outright ("Failed to get
    /// matching snapshot"). Every label or value on the cook screen is read
    /// so (#761).
    private var statusLabel: String? { Live.label(status) }

    func run() throws {
        try steps.run("1. sign in on the real Microsoft pages") { try signIn() }
        watchAlerts()
        let listed = try steps.run("2. the Devices tab lists the acceptance user's devices") { try openDevices() }
        if listed {
            print("SKIP 3. claim the device with its code: \(inputs.deviceID) is already the acceptance user's")
        } else {
            try steps.run("3. claim the device with its code") { try claim() }
        }
        Live.screenshot(app, "1-devices-tab")
        let startedAt = try steps.run("4. start a cook") { try startCook() }
        try steps.run("5. a pushed reading reaches the cook screen") { try pushedReading(since: startedAt) }
        if let dir = inputs.handshakeDir {
            // #882 (owner checks 624.1–624.3): while the steady sender still
            // sends, so a Milestone below Food Port 1 is reached.
            let elsewhere = ElsewhereSteps(proof: self, api: LiveAPI(dir: dir))
            try steps.run("5.1. a Cut changed through the API (renamed, a Milestone added) shows on the cook screen, no refresh") {
                try elsewhere.cutChanged()
            }
            try steps.run("5.2. a reached Milestone acknowledged through the API shows its Smoker Target on the cook screen") {
                try elsewhere.acknowledgedElsewhere()
            }
            try steps.run("5.3. a Smoker Target applied on the cook screen survives a later Save cuts through the API") {
                try elsewhere.survivesSave()
            }
            let burstSent = try steps.run("6. back from the background, the cook screen's chart shows the Readings sent meanwhile") {
                try catchUp(BackgroundHandshake(dir: dir))
            }
            try steps.run("7. with no more Readings, the live panel leaves Live for Online or Offline with the Reading's age") {
                try leftLive(burstSent: burstSent)
            }
        } else {
            print("SKIP 5.1–5.3. changes made through the API: no \(LiveInputs.handshakeDirKey) for the app's token file")
            print("SKIP 6. back from the background: no \(LiveInputs.handshakeDirKey) (run-live-proof.sh sets it)")
            print("SKIP 7. the live panel leaves Live: the Readings stop only after step 6's burst")
        }
        try steps.run("8. stop the cook") {
            try stopCook()
            Live.screenshot(app, "3-cook-ended")
        }
        try steps.run("9. release the device") { try release() }
    }

    /// On failure: a screenshot before Microsoft's sign-in sheet is open
    /// (nothing has been pasted) or once signed in, and never while the claim
    /// form (which can hold the claim code) is open.
    func failureScreenshot() {
        guard signedIn || !sheetOpen else { return }
        if onClaimForm || app.textFields[ID.claimCode].exists {
            log("No failure screenshot: the claim form can show the claim code")
            return
        }
        Live.screenshot(app, "failure")
    }

    // MARK: Steps

    private func signIn() throws {
        app.launch()
        let signInButton = app.buttons[ID.signIn]
        let menu = app.buttons[ID.accountMenu]
        let unavailable = app.staticTexts[ID.signedOutError]
        let atLaunch = try Live.firstOf("launch", bound: LiveBound.app, [
            ("signed out", { signInButton.exists }),
            ("signed in", { menu.exists }),
            ("sign-in unavailable", { unavailable.exists }),
            ("not configured", { self.app.staticTexts[ID.notConfigured].exists }),
        ])
        switch atLaunch {
        case "sign-in unavailable":
            throw LiveFailure("the app cannot sign in: \(unavailable.label)")
        case "not configured":
            throw LiveFailure("the app has no Entra client id (MEATGEEK_CLIENT_ID in apps/ios/Config/Dev.xcconfig)")
        case "signed in":
            // MSAL's cache kept an account from an earlier run on this simulator.
            log("Signed in at launch from an earlier run: signing out first")
            menu.tap()
            let signOut = app.buttons[ID.signOut]
            try Live.waitFor(signOut, "Sign out in the account menu")
            signOut.tap()
            try Live.waitFor(signInButton, "the signed-out screen after Sign out")
        default:
            break
        }
        signInButton.tap()
        let microsoft = MicrosoftSignIn(app: app, inputs: inputs, note: log)
        try microsoft.openSheet()
        sheetOpen = true
        try microsoft.run()
        signedIn = true
    }

    /// Opens the Devices tab and waits for its list. Returns whether the
    /// device is on it already (an earlier run stopped before releasing it).
    func openDevices() throws -> Bool {
        try Live.openTab(app, id: ID.devicesTab, title: "Devices")
        let loading = app.descendants(matching: .any)[ID.devicesLoading]
        let empty = app.staticTexts[ID.devicesEmpty]
        let failed = app.staticTexts[ID.devicesError]
        let anyRow = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'device.row.'")).firstMatch
        let row = self.row
        let outcome = try Live.firstOf("devices list", bound: LiveBound.app, [
            ("loaded", { !loading.exists && (row.exists || empty.exists || anyRow.exists) }),
            ("error", { failed.exists }),
        ])
        if outcome == "error" {
            throw LiveFailure("GET /devices failed: the Devices tab says \"\(failed.label)\"")
        }
        let listed = row.exists
        switch (listed, inputs.claim) {
        case (true, _):
            log("Device \(inputs.deviceID) is still the acceptance user's from an earlier run: not claiming it again")
        case (false, .alreadyClaimed):
            throw LiveFailure(
                "simdevice claim-code reports \(inputs.deviceID) claimed, but it is not on the acceptance user's "
                    + "Devices tab: another user holds it. Release it as that user."
            )
        case (false, .code):
            log("Device \(inputs.deviceID) is not the acceptance user's: claiming it")
        }
        return listed
    }

    func claim() throws {
        guard case .code(let code) = inputs.claim else {
            throw LiveFailure("no claim code to claim \(inputs.deviceID) with")
        }
        app.buttons[ID.claimDevice].tap()
        onClaimForm = true
        let deviceID = app.textFields[ID.claimDeviceID]
        try Live.waitFor(deviceID, "the claim form")
        // The form opens with the caret in Device ID (#560).
        try Live.type(inputs.deviceID, into: deviceID, of: app, "Device ID on the claim form", tap: false)
        try Live.paste(code, into: app.textFields[ID.claimCode], of: app, "the claim code field", shown: .reformatted)
        try Live.type(LiveProofUITests.deviceName, into: app.textFields[ID.claimName], of: app, "Name on the claim form")
        let submit = app.buttons[ID.claimSubmit]
        let problem = app.staticTexts[ID.claimProblem]
        let row = self.row
        var tapsAgain = 0
        var lastProblem: String?
        while true {
            submit.tap()
            if let lastProblem {
                // Claim clears the last problem as it sends: wait for that, so
                // the wait below never reads the last tap's problem. A claim
                // the API refuses at once can put a new problem back before a
                // poll sees the gap: a different text is that new problem.
                guard LivePoll.holds(by: Date().addingTimeInterval(LiveBound.app), {
                    !problem.exists || (Live.label(problem).map { $0 != lastProblem } ?? false)
                }) else {
                    throw LiveFailure(
                        "the last claim's problem was still there \(Int(LiveBound.app)) s after Claim was tapped again"
                    )
                }
            }
            let outcome = try Live.firstOf("claim", bound: ClaimAgain.bound, [
                ("claimed", { !deviceID.exists && row.exists }),
                ("refused", { problem.exists }),
            ])
            if outcome == "claimed" { break }
            let label = Live.label(problem)
            guard ClaimAgain.tapAgain(after: label, tapsAgainSoFar: tapsAgain) else {
                // Any other problem: the app has cleared the code field, as
                // the API answered.
                throw LiveFailure(
                    "claiming \(inputs.deviceID) was refused: \(label ?? "its problem left the screen unread")"
                        + (tapsAgain > 0 ? " (after Claim was tapped \(tapsAgain) more time(s))" : "")
                )
            }
            tapsAgain += 1
            lastProblem = label
            log("Claiming the device got no answer: tapping Claim again (\(tapsAgain) of \(ClaimAgain.taps))")
        }
        log("METRIC ios-claim-taps-again \(tapsAgain)")
        onClaimForm = false
        log("Claimed device \(inputs.deviceID)")
    }

    /// Starts a cook from the device's screen, stopping one an earlier run
    /// left running first. Returns when Start was tapped.
    func startCook() throws -> Date {
        row.tap()
        let start = app.buttons[ID.detailStartCook]
        let open = app.buttons[ID.detailOpenCook]
        let found = try Live.firstOf("device screen", bound: LiveBound.app, [
            ("Start cook", { start.exists }),
            ("a cook left running", { open.exists }),
        ])
        if found == "a cook left running" {
            log("Stopping a cook an earlier run left running on \(inputs.deviceID)")
            open.tap()
            _ = try waitStatus("the leftover cook's screen", ["Status, Active"])
            try stopCook()
            app.navigationBars.buttons.element(boundBy: 0).tap()
            try Live.waitFor(start, "Start cook on the device screen after stopping the leftover cook")
        }
        start.tap()
        let cookName = "\(cookNamePrefix) \(inputs.runID)"
        let name = app.textFields[ID.startName]
        try Live.waitFor(name, "the start cook form")
        try Live.type(cookName, into: name, of: app, "the cook's name")
        try Live.type("225", into: app.textFields[ID.startTarget("grill")], of: app, "the Smoker Target")
        let startedAt = Date()
        app.buttons[ID.startSubmit].tap()
        cookActive = true
        let problem = app.staticTexts[ID.startProblem]
        // #461: the notification prompt can come up before the cook screen
        // shows, and hides it from these checks: answered as it comes.
        let outcome = try Live.firstOf("start", bound: LiveBound.app, [
            // The live badge sits at the top of the cook screen; the status row is
            // below the chart and not built until scrolled to (#469).
            ("the cook screen", { self.status.exists || self.app.staticTexts[ID.liveBadge].exists }),
            ("refused", { problem.exists }),
        ], clearing: answerAlertOver)
        if outcome == "refused" {
            // A twin update that failed still saved the cook (503
            // DEVICE_TWIN_UPDATE_FAILED, whose form offers Open the cook):
            // the cleanup stops it. Any other refusal saved nothing.
            cookActive = app.buttons[ID.startOpenSaved].exists
            throw LiveFailure("starting the cook was refused: \(problem.label)")
        }
        // The status shows as the cook screen opens, then the List drops its row
        // as the chart above it loads: waitStatus swipes to it (#469).
        _ = try waitStatus("the new cook's status", ["Status, Active"])
        // Step 5 reads the live panel at the top: back up to it.
        let badge = app.staticTexts[ID.liveBadge]
        _ = LiveScroll.reveal(limit: 5, shows: { badge.exists }, swipe: { app.swipeDown() })
        log("Started cook \"\(cookName)\" on \(inputs.deviceID)")
        return startedAt
    }

    /// The live panel is live with a smoker value, then shows a newer reading
    /// than the first it showed: one that reached the screen while it was
    /// open, which only a push does (the panel reads
    /// `GET /temperatures/current` once, when it connects). simdevice's
    /// synthetic probe 1 climbs 0.5 °F a reading, so every reading reads
    /// differently.
    func pushedReading(since startedAt: Date) throws {
        answerNotificationPrompt()
        let badge = app.staticTexts[ID.liveBadge]
        let smoker = app.staticTexts[ID.liveChannel("smoker")]
        let food1 = app.staticTexts[ID.liveChannel("food1")]
        var first: String?
        let pushed = LivePoll.find(by: startedAt.addingTimeInterval(LiveBound.push)) { () -> Int? in
            // One snapshot per element, never `.exists` then `.label` (#761).
            guard let live = try? badge.snapshot(), live.value as? String == "live",
                let reading = Live.label(smoker), !reading.hasSuffix("—")
            else {
                return nil
            }
            // #881: step 7 checks it read "Live · last Reading <age> ago".
            liveBadgeSeen = live.label
            let shown = "\(reading); \(Live.label(food1) ?? "Food 1, —")"
            guard let earlier = first else {
                first = shown
                log("The cook screen is live, showing \(shown)")
                return nil
            }
            guard shown != earlier else { return nil }
            log("The cook screen shows a newer reading, \(shown): pushed while it was open")
            return Int(Date().timeIntervalSince(startedAt) * 1000)
        }
        guard let ms = pushed else {
            logConnection()
            let state = (try? badge.snapshot()).map { "\($0.label) (\($0.value as? String ?? "?"))" } ?? "no live panel"
            let seen = Live.label(smoker) ?? "no smoker"
            throw LiveFailure(
                "the cook screen did not show a pushed reading within \(Int(LiveBound.push)) s of Start "
                    + "(badge \(state), \(seen))"
                    + (first.map { "; it showed \($0) and no newer reading arrived" } ?? "")
            )
        }
        log("METRIC ios-push-ms \(ms)")
        Live.screenshot(app, "2-cook-pushed-reading")
        // #401: after a pass too, so a run that gave up an attempt and then
        // recovered within the bound still shows which call hung.
        logConnection(scrollBack: true)
    }

    /// #879 (replaces owner check 873.1): the app goes to the background,
    /// which drops its live connection; the runner sends a burst of Readings
    /// with the Smoker Probe at 150 °F (`BackgroundHandshake`); the proof waits
    /// out the rollup, brings the app back, and the chart, with no pull to
    /// refresh, shows the burst as its lowest Smoker value. The burst reaches
    /// the app only through the catch-up read on reconnect (#873): it was
    /// pushed while the app had no connection. Each failure names its
    /// sub-step. When the chart misses the burst, the catch-up read came
    /// before the rollup had stored it (#960): step 6d pulls to refresh until
    /// the chart shows it, up to `LiveBound.rollupCap` after `sent`, and the
    /// run's `METRIC rollup:` line says which way it showed and after how long.
    ///
    /// Returns when the proof read the runner's `sent`: the burst is the
    /// run's last Reading (#881), so step 7's wait counts from then.
    func catchUp(_ handshake: BackgroundHandshake) throws -> Date {
        let chart = app.descendants(matching: .any)[ID.chart]
        let lowest = { BackgroundHandshake.lowestSmoker(in: (try? chart.snapshot())?.value as? String) }
        let swipes = LiveScroll.reveal(limit: 3, shows: { chart.exists }, swipe: { app.swipeUp() })
        guard let before = LivePoll.find(by: Date().addingTimeInterval(LiveBound.app), look: lowest) else {
            throw LiveFailure("6a. before the background: the cook screen shows no chart with a Smoker line")
        }
        guard before > BackgroundHandshake.burstSmoker else {
            throw LiveFailure(
                "6a. before the background: the chart's lowest Smoker is already \(Self.degrees(before)) °F, "
                    + "so the burst at \(Self.degrees(BackgroundHandshake.burstSmoker)) °F would prove nothing"
            )
        }
        log("Before the background, the chart's lowest Smoker is \(Self.degrees(before)) °F")

        XCUIDevice.shared.press(.home)
        // A failure from here on leaves the app in the foreground again, so
        // the cleanup (#365) can stop the cook from its screen.
        var back: Date?
        defer { if back == nil { app.activate() } }
        // #899: each poll logs the state; the wait turns the run loop, or
        // `state` never changes from `.runningForeground` (`turningRunLoop`).
        let home = Date()
        var tries = BackgroundTries()
        // #978, #1003: a Home press at times does nothing on CI's simulator,
        // and once bringing Springboard forward did nothing either. Each
        // third of the bound with the app still in the foreground, try the
        // next escape: Springboard, then another app (Settings).
        let (away, _) = LivePoll.holds(
            by: home.addingTimeInterval(LiveBound.background),
            escalatingAt: BackgroundTries.escalations(from: home, bound: LiveBound.background),
            from: home, sleep: LivePoll.turningRunLoop,
            escalate: { index, after in
                tries.escape(index, after: after) { escape, how in
                    log("6b. still in the foreground: \(how)")
                    XCUIApplication(bundleIdentifier: escape.bundleID).activate()
                }
            }
        ) {
            let state = self.app.state
            log("6b. \(LiveSteps.seconds(since: home)) s after Home, the app's state is \(Self.name(state))")
            tries.read(Self.name(state))
            return [.runningBackground, .runningBackgroundSuspended].contains(state)
        }
        guard away else {
            throw LiveFailure(Self.notInBackground(tries.attempts))
        }
        log(Self.reachedBackground(tries.attempts))
        try handshake.sayBackgrounded(at: Date())
        log("The app is in the background; the runner sends the burst")

        let answer = LivePoll.find(by: Date().addingTimeInterval(LiveBound.burst)) { handshake.answer() }
        let burstSent = Date()
        switch answer {
        case nil:
            throw LiveFailure("6c. the runner sent no burst within \(Int(LiveBound.burst)) s (no sent or failed file)")
        case .failed(let why)?:
            throw LiveFailure("6c. the runner could not send the burst: \(why)")
        case .sent(let last)?:
            log(
                "The runner sent \(BackgroundHandshake.burstCount) Readings at "
                    + "\(Self.degrees(BackgroundHandshake.burstSmoker)) °F, the last stamped \(last)"
            )
        }
        // The rollup: waited out in full, its reason at `LiveBound.rollup`.
        Thread.sleep(forTimeInterval: LiveBound.rollup)

        let returned = Date()
        back = returned
        app.activate()
        let caught = LivePoll.find(by: returned.addingTimeInterval(LiveBound.app)) { () -> Double? in
            lowest().flatMap { $0 <= BackgroundHandshake.burstSmoker ? $0 : nil }
        }
        if let caught {
            log("Back from the background, the chart's lowest Smoker is \(Self.degrees(caught)) °F after "
                + "\(LiveSteps.seconds(since: returned)) s, with no pull to refresh")
            log(Self.rollupLine(seconds: Date().timeIntervalSince(burstSent), refreshes: 0))
            Live.screenshot(app, "2b-chart-caught-up")
            for _ in 0..<swipes { app.swipeDown() }
            return burstSent
        }
        let shown = lowest().map { "\(Self.degrees($0)) °F" } ?? "no Smoker line"
        logConnection()
        // #960: the catch-up read came before the rollup stored the burst (on
        // dev the feed's host drains and restarts every few minutes). Pull to
        // refresh, from the top of the cook screen, about every 10 s, looking
        // at the chart between pulls, until `rollupCap` after `sent`.
        log("6d. back from the background, the chart's lowest Smoker stayed \(shown) for \(Int(LiveBound.app)) s: "
            + "pulling to refresh until the stored chart holds the burst")
        let badge = app.staticTexts[ID.liveBadge]
        // #1036: the app's requests that waited with no answer, noted before
        // each pull, so a miss names the API, not the rollup, when it did not answer.
        var unanswered: [String] = []
        let outcome = LiveRefresh.find(by: burstSent.addingTimeInterval(LiveBound.rollupCap), refresh: {
            unanswered = Unanswered.adding(Unanswered.requests(in: steps.waitingRequests()), to: unanswered)
            _ = LiveScroll.reveal(limit: 5, shows: { badge.exists }, swipe: { app.swipeDown() })
            app.swipeDown()
            _ = LiveScroll.reveal(limit: 3, shows: { chart.exists }, swipe: { app.swipeUp() })
        }) { () -> Double? in
            lowest().flatMap { $0 <= BackgroundHandshake.burstSmoker ? $0 : nil }
        }
        guard let refreshed = outcome.found else {
            unanswered = Unanswered.adding(Unanswered.requests(in: steps.waitingRequests()), to: unanswered)
            throw LiveFailure(
                Self.rollupMissed(
                    shown: shown, waited: outcome.waited, refreshes: outcome.refreshes, unanswered: unanswered
                )
            )
        }
        log("After \(outcome.refreshes) pull(s) to refresh, the chart's lowest Smoker is \(Self.degrees(refreshed)) °F "
            + "(the catch-up read came before the rollup stored the burst)")
        log(Self.rollupLine(seconds: Date().timeIntervalSince(burstSent), refreshes: outcome.refreshes))
        Live.screenshot(app, "2b-chart-caught-up")
        return burstSent
    }

    /// #960: step 6's rollup lag, for the run's summary (a METRIC line).
    nonisolated static func rollupLine(seconds: TimeInterval, refreshes: Int) -> String {
        "METRIC rollup: burst on the chart after \(Int(seconds.rounded())) s"
            + (refreshes == 0 ? " (the catch-up read, no pull to refresh)" : " (\(refreshes) pull(s) to refresh)")
    }

    /// #960: step 6d's failure, once the pulls to refresh up to `rollupCap`
    /// did not show the burst. #1036: when a chart read (`GET …/chart`)
    /// waited with no answer meanwhile (`unanswered`), the API did not
    /// answer, and the message says so instead of blaming the rollup. Other
    /// requests left unanswered (a negotiate) say nothing of the chart: they
    /// are listed, and the rollup is still blamed.
    nonisolated static func rollupMissed(
        shown: String, waited: TimeInterval, refreshes: Int, unanswered: [String]
    ) -> String {
        let missed = "6d. back from the background, the chart's lowest Smoker stayed \(shown) for \(Int(LiveBound.app)) s, "
            + "not the burst's \(degrees(BackgroundHandshake.burstSmoker)) °F: a pull to refresh did not show it either"
        let waitedFor = "waited \(Int(waited.rounded())) s more, \(refreshes) pull(s) to refresh"
        let listed = "(" + unanswered.joined(separator: "; ") + ")"
        if unanswered.contains(where: { $0.hasPrefix("GET ") && $0.hasSuffix("/chart") }) {
            return missed + ", and the app's requests got no answer meanwhile " + listed
                + ", so the API did not answer, not the rollup's lag; " + waitedFor
        }
        let others = unanswered.isEmpty ? "" : "; the app's other requests got no answer meanwhile " + listed
        return missed + ", so the stored chart did not hold the burst \(Int(LiveBound.rollupCap)) s after it was sent "
            + "(the rollup's lag, not the app); " + waitedFor + others
    }

    /// #881 (replaces owner check 293.19): step 5 saw the live badge read
    /// "Live · last Reading <age> ago" while Readings arrived. The burst of
    /// step 6 was the run's last Reading (the runner does not start its
    /// sender again), so once 3 reading intervals have passed the panel
    /// leaves Live and, at its next re-read of the Device (every 30 s), says
    /// Online or Offline with the Reading's age. The wait counts from the
    /// runner's `sent` (`LiveBound.leftLive`), most of it already spent in
    /// step 6's rollup wait. Each failure names its sub-step and what the
    /// badge said.
    func leftLive(burstSent: Date) throws {
        let badge = app.staticTexts[ID.liveBadge]
        guard let seen = liveBadgeSeen, LiveBadgeText.parse(seen)?.word == LiveBadgeText.live else {
            throw LiveFailure(
                "7a. while Readings arrived (step 5) the live badge read \(liveBadgeSeen.map { "\"\($0)\"" } ?? "nothing"), "
                    + "not \"Live · last Reading <age> ago\""
            )
        }
        log("While Readings arrived, the live badge read \"\(seen)\"")
        _ = LiveScroll.reveal(limit: 5, shows: { badge.exists }, swipe: { app.swipeDown() })
        var last: String?
        let left = LivePoll.find(by: burstSent.addingTimeInterval(LiveBound.leftLive)) { () -> (String, Int)? in
            // One snapshot, never `.exists` then `.label` (#761).
            guard let shown = try? badge.snapshot() else { return nil }
            last = shown.label
            // The label says it, and so does the badge's state (`LiveBadge`'s
            // accessibility value, `LivePanelState`).
            guard let parsed = LiveBadgeText.parse(shown.label), parsed.leftLive,
                let state = shown.value as? String, state == parsed.word.lowercased()
            else { return nil }
            return (shown.label, parsed.ageSeconds)
        }
        let since = Int(Date().timeIntervalSince(burstSent))
        guard let found = left else {
            throw LiveFailure(
                "7b. \(Int(LiveBound.leftLive)) s after the run's last Reading was sent, "
                    + LiveBadgeText.notLeft(last)
            )
        }
        let (label, age) = found
        // The burst's Reading, not an older one: the burst's stamps are at
        // most `readingFromThisRun` before the runner's `sent`.
        guard age <= since + Int(LiveBound.readingFromThisRun) else {
            throw LiveFailure(
                "7c. the live badge reads \"\(label)\", a Reading older than this run's last "
                    + "(sent \(since) s ago)"
            )
        }
        log("With no more Readings, the live badge reads \"\(label)\", \(since) s after the run's last Reading was sent")
        Live.screenshot(app, "2c-panel-left-live")
    }

    /// #1003: what step 6b tries after Home while the app stays in the
    /// foreground, in order, each a third of `LiveBound.background` after
    /// the last: bring Springboard forward, then open another installed app.
    /// Bringing MeatGeek back is unchanged (`app.activate()`).
    enum Escape: CaseIterable {
        case springboard, settings

        var bundleID: String {
            switch self {
            case .springboard: "com.apple.springboard"
            case .settings: "com.apple.Preferences"
            }
        }

        func attempt(after: TimeInterval) -> String {
            let seconds = String(format: "%.1f", after)
            return switch self {
            case .springboard: "Springboard activated after \(seconds) s"
            case .settings: "Settings opened after \(seconds) s"
            }
        }
    }

    /// #1003: one try of step 6b (Home, or an `Escape`) and the app's last
    /// state read after it ("" when none was read before the next try).
    struct Attempt: Equatable {
        let how: String
        var state: String
    }

    /// #1003: step 6b's tries so far (Home first), each with the app's last
    /// state read after it. Step 6b and its offline tests drive this same
    /// code: which escape comes next, and only while the app is still in the
    /// foreground.
    struct BackgroundTries {
        private(set) var attempts = [Attempt(how: "Home", state: "")]

        /// When each `Escape` is offered: each third of `bound` after `home`.
        nonisolated static func escalations(from home: Date, bound: TimeInterval) -> [Date] {
            let steps = Double(Escape.allCases.count + 1)
            return Escape.allCases.indices.map { home.addingTimeInterval(bound * Double($0 + 1) / steps) }
        }

        /// A state read after the latest try.
        mutating func read(_ state: String) {
            attempts[attempts.count - 1].state = state
        }

        /// Escalation `index`, `after` seconds after Home: while the last
        /// state read is `runningForeground`, `open`s `Escape.allCases[index]`
        /// (with its log text), records it, and answers true; otherwise false.
        mutating func escape(_ index: Int, after: TimeInterval, open: (Escape, String) -> Void) -> Bool {
            guard Proof.stillForeground(attempts[attempts.count - 1].state) else { return false }
            let escape = Escape.allCases[index]
            let how = escape.attempt(after: after)
            open(escape, how)
            attempts.append(Attempt(how: how, state: ""))
            return true
        }
    }

    /// #978, #1003: step 6b's failure names each try and the state the app
    /// was in after it.
    nonisolated static func notInBackground(_ attempts: [Attempt]) -> String {
        "6b. the app is not in the background \(Int(LiveBound.background)) s after Home (attempts: "
            + attempts.map { "\($0.how) → \($0.state.isEmpty ? "no state read" : $0.state)" }
            .joined(separator: "; ") + ")"
    }

    /// #978: step 6b escapes only while the app's last read state is
    /// `runningForeground` (a try that did nothing), not for a state on its
    /// way out or `notRunning`.
    nonisolated static func stillForeground(_ state: String) -> Bool {
        state == name(.runningForeground)
    }

    /// #978, #1003: step 6b's PASS line, which the run summary copies: which
    /// try moved the app, and the state it reached.
    nonisolated static func reachedBackground(_ attempts: [Attempt]) -> String {
        guard let last = attempts.last else { return "PASS 6b. no try moved the app" }
        let how = attempts.count == 1 ? "the first Home" : last.how
        return "PASS 6b. the app reached the background: \(how) moved it to \(last.state)"
    }

    /// An app state as step 6b logs it.
    nonisolated static func name(_ state: XCUIApplication.State) -> String {
        switch state {
        case .unknown: "unknown"
        case .notRunning: "notRunning"
        case .runningBackgroundSuspended: "runningBackgroundSuspended"
        case .runningBackground: "runningBackground"
        case .runningForeground: "runningForeground"
        @unknown default: "state \(state.rawValue)"
        }
    }

    /// A temperature as the chart's summary writes it: no ".0".
    nonisolated static func degrees(_ value: Double) -> String {
        value == value.rounded() && abs(value) < 1e9 ? String(Int(value)) : String(value)
    }

    /// #434: the cook screen asks for notification permission the first time
    /// it shows a running cook, so the system's prompt comes up just after
    /// Start. Unless step 4 already answered an alert with Allow (#461), when
    /// it only says so, waits up to `LiveBound.alert` for it, over the app as
    /// SpringBoard's or the app's own alert, and answers Allow, naming it in
    /// the log. Then taps the cook's status, which does nothing on its own:
    /// an alert neither query found blocks that tap, and the interruption
    /// monitor answers and names it. The tap is at the label's coordinate, so
    /// it happens even when that alert makes the label not hittable, and from
    /// one snapshot of it (`Live.tapOnce`), as the List can drop the row as
    /// the chart above it loads (#761): a tap beside it does nothing either.
    private func answerNotificationPrompt() {
        if promptAnswered {
            log("Step 4 answered a system alert with Allow: not waiting for the notification prompt")
        } else if let alert = LivePoll.find(by: Date().addingTimeInterval(LiveBound.alert), look: { systemAlert }) {
            logAlert(alert)
            if !answer(alert) { log("It has no Allow button: left it up") }
        } else {
            log("No system alert came up within \(Int(LiveBound.alert)) s of the cook screen")
        }
        Live.tapOnce(status, in: app)
    }

    /// #461: a system alert over the app, if one is up, is named in the
    /// log and answered Allow; one with no Allow button fails the wait, naming
    /// it. For step 4's waits from the tap on Start and for `waitStatus`, on
    /// a cook screen just opened (`LivePoll.find`'s `clearing`): the leftover
    /// cook's screen is the first running cook the app shows, so the prompt
    /// can come up there (#469). The interruption monitor never sees an
    /// alert while the proof only checks whether elements exist. Once it has
    /// answered one, it looks no more (the prompt comes once; the monitor
    /// answers anything later, at the next tap).
    private func answerAlertOver() throws {
        // Each time one is up: an Allow tap that did not take leaves the prompt
        // over the cook screen, hiding it from every check after it.
        guard let alert = systemAlert else { return }
        logAlert(alert)
        guard answer(alert) else {
            throw LiveFailure("a system alert with no Allow button is over the app: \"\(alert.label)\"")
        }
        promptAnswered = true
    }

    /// A system alert over the app, as SpringBoard's or the app's own, if any.
    private var systemAlert: XCUIElement? {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        return [springboard.alerts.firstMatch, app.alerts.firstMatch].first { $0.exists }
    }

    /// Names a system alert over the app in the run's log.
    func logAlert(_ alert: XCUIElement) {
        log("A system alert is over the app: \"\(alert.label)\"")
    }

    /// Taps Allow on a system alert that offers it (the notification
    /// permission prompt). Whether it did.
    func answer(_ alert: XCUIElement) -> Bool {
        let allow = alert.buttons["Allow"]
        guard allow.exists else { return false }
        allow.tap()
        log("Answered it: Allow")
        return true
    }

    /// #401: into the run's log, the app's connection log (one line per
    /// negotiate and hub start of the cook screen's and the lock screen's
    /// connections, with times) and any system alert over the app, such as
    /// the notification permission prompt. `scrollBack` swipes the cook
    /// screen back down as far as it swiped up, for the steps after it.
    private func logConnection(scrollBack: Bool = false) {
        if let alert = systemAlert { logAlert(alert) } else { log("No system alert is over the app") }
        let connectionLog = app.staticTexts[ID.liveConnectionLog]
        let swipes = LiveScroll.reveal(limit: 3, shows: { connectionLog.exists }, swipe: { app.swipeUp() })
        defer {
            if scrollBack { for _ in 0..<swipes { app.swipeDown() } }
        }
        guard let text = Live.label(connectionLog) else {
            log("No connection log on the cook screen")
            return
        }
        log("The app's connection log:")
        for line in text.split(separator: "\n") { log("  \(line)") }
    }

    /// #469: waits up to `LiveBound.app` for the open cook screen's status to
    /// read one of `labels`, and returns the one it reads. A cook that has
    /// run a while (one an earlier run left) shows its live panel and a long
    /// chart above the status, and the List builds no row before it scrolls
    /// into view: so while the live panel shows and the status does not, the
    /// wait swipes up, at most 5 times, also when the status showed and then
    /// left the hierarchy as the chart loaded above it. Answers the
    /// notification prompt if it comes up meanwhile (#461).
    func waitStatus(_ what: String, _ labels: [String]) throws -> String {
        let badge = app.staticTexts[ID.liveBadge]
        let status = self.status
        let (found, swipes) = try LiveScroll.find(
            by: Date().addingTimeInterval(LiveBound.app), limit: 5, clearing: answerAlertOver,
            scroll: { !status.exists && badge.exists }, swipe: { self.app.swipeUp() }
        ) { () -> String? in
            self.statusLabel.flatMap { labels.contains($0) ? $0 : nil }
        }
        if swipes > 0 { log("Swiped up \(swipes) time(s) to the cook's status") }
        guard let found else {
            let seen = statusLabel.map { "it reads \($0)" } ?? "no status in view"
            throw LiveFailure(
                "\(what): the status did not read \(labels.joined(separator: " or ")) within "
                    + "\(Int(LiveBound.app)) s (\(seen), swiped up \(swipes) time(s))"
            )
        }
        return found
    }

    /// Stop cook, confirmed, on the open cook's screen: it shows Completed.
    /// #1036: when the app says the stop got no answer, the proof does what
    /// that message tells a User to, tapping Stop cook again, up to
    /// `StopAgain.taps` more times; any other problem fails the step.
    func stopCook() throws {
        let problem = app.staticTexts[ID.cookStopProblem]
        var tapsAgain = 0
        var lastProblem: String?
        while true {
            try tapStopAndConfirm()
            if let lastProblem {
                // The last tap's problem leaves once the new stop is under way
                // (Stopping… for its ~20 s of attempts). A stop that fails at
                // once can put a new problem back before a poll sees the gap:
                // a different text is that new problem, read below.
                guard LivePoll.holds(by: Date().addingTimeInterval(LiveBound.app), {
                    !problem.exists || (Live.label(problem).map { $0 != lastProblem } ?? false)
                }) else {
                    throw LiveFailure(
                        "the last stop's problem was still there \(Int(LiveBound.app)) s after Stop cook was tapped again"
                    )
                }
            }
            let outcome = try Live.firstOf("stop", bound: LiveBound.app, [
                ("completed", { self.statusLabel == "Status, Completed" }),
                ("refused", { problem.exists }),
            ])
            if outcome == "completed" { break }
            let label = Live.label(problem)
            guard StopAgain.tapAgain(after: label, tapsAgainSoFar: tapsAgain) else {
                throw LiveFailure(
                    "stopping the cook failed: \(label ?? "its problem left the screen unread")"
                        + (tapsAgain > 0 ? " (after Stop cook was tapped \(tapsAgain) more time(s))" : "")
                )
            }
            tapsAgain += 1
            lastProblem = label
            log("Stopping the cook got no answer: tapping Stop cook again (\(tapsAgain) of \(StopAgain.taps))")
        }
        log("METRIC ios-stop-taps-again \(tapsAgain)")
        cookActive = false
        log("Stopped the cook")
    }

    /// Stop cook on the open cook's screen, then the confirmation's Stop.
    private func tapStopAndConfirm() throws {
        let stop = app.buttons[ID.cookStop]
        _ = LiveScroll.reveal(limit: 5, shows: { stop.exists }, swipe: { app.swipeUp() })
        try Live.waitFor(stop, "Stop cook on the cook screen")
        // An element tap, not `Live.tapOnce` (#761): XCTest scrolls Stop cook
        // into view and taps it where it is now, where a tap from a stale
        // snapshot could land on Edit targets just above it. A row that left
        // the hierarchy meanwhile stops the test; LiveCleanup's teardown still
        // runs.
        stop.tap()
        // iOS lists a confirmation dialog's button twice; either confirms.
        let confirm = app.buttons.matching(identifier: ID.confirmStop).firstMatch
        try Live.waitFor(confirm, "the stop confirmation")
        confirm.tap()
    }

    /// #365's cleanup, after a failed step: stops the cook this run started,
    /// from its screen if that is still open, else from the device's screen.
    func stopLeftCook() throws {
        let saved = app.buttons[ID.startOpenSaved]
        if !status.exists && saved.exists {
            // The start form of a cook saved without its twin update.
            saved.tap()
            try Live.waitFor(status, "the cook screen, from the start form's Open the cook")
        }
        if !status.exists {
            let open = app.buttons[ID.detailOpenCook]
            if !open.exists {
                // Not on the device's screen yet: one screen back.
                let back = app.navigationBars.buttons.element(boundBy: 0)
                if back.exists { back.tap() }
            }
            try Live.waitFor(open, "Open cook on the device screen, to stop the cook this run left active")
            open.tap()
        }
        // A stop that landed after its step gave up shows Completed: nothing
        // is left to stop.
        let found = try waitStatus("the left cook's status", ["Status, Active", "Status, Completed"])
        if found == "Status, Completed" {
            cookActive = false
            log("The cook this run started is already stopped")
            return
        }
        try stopCook()
    }

    /// Release, from the device's screen, confirmed: back on the list, the
    /// device is gone.
    func release() throws {
        // From the cook's screen back to the device's.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let start = app.buttons[ID.detailStartCook]
        let open = app.buttons[ID.detailOpenCook]
        _ = try Live.firstOf("device screen", bound: LiveBound.app, [
            ("Start cook", { start.exists }),
            ("Open cook", { open.exists }),
        ])
        // #634: since #552 shows the Configuration section always (before,
        // only for a device with a configuration), Release sits below the
        // fold, and the List builds no row before it scrolls into view.
        let release = app.buttons[ID.detailRelease]
        let swipes = LiveScroll.reveal(limit: 3, shows: { release.exists }, swipe: { app.swipeUp() })
        if swipes > 0 { log("Swiped up \(swipes) time(s) to Release on the device screen") }
        try Live.waitFor(release, "Release on the device screen")
        release.tap()
        let confirm = app.buttons.matching(identifier: ID.confirmRelease).firstMatch
        try Live.waitFor(confirm, "the release confirmation")
        confirm.tap()
        try Live.waitFor(app.buttons[ID.claimDevice], "the Devices list after the release")
        try Live.waitGone(row, "\(inputs.deviceID)'s row on the Devices tab")
        log("Released device \(inputs.deviceID)")
    }
}

/// #1036: on 2026-12-19 (run 50469927636) every dev Functions instance was
/// recycled, and for about a minute from 09:43:40 UTC no request reached the
/// API: both of Stop's attempts (`Resend`, 10 s × 2) got no answer, and the
/// app said "Stopping the cook got no answer. It may have stopped: tap Stop
/// cook again to check, which is safe either way." The proof taps it again,
/// as a User would, up to `taps` more times: each tap is about 20 s of
/// attempts, so the last tap comes about a minute after the first and its
/// last attempt about 70 s after the first attempt.
enum StopAgain {
    /// How the app's no-answer problem begins (`CookDetailModel.stopNoAnswerMessage`,
    /// whose text MeatGeekKitTests' CooksTests pins).
    static let noAnswer = "Stopping the cook got no answer."
    /// How many more times Stop cook is tapped after a stop with no answer.
    static let taps = 3

    /// Whether Stop cook is tapped once more after a stop showed `problem`.
    static func tapAgain(after problem: String?, tapsAgainSoFar: Int) -> Bool {
        guard let problem, problem.hasPrefix(noAnswer) else { return false }
        return tapsAgainSoFar < taps
    }
}

/// #1036: on 2026-12-16 (run 49851032389) step 3's claim got no answer, and
/// the claim form said "The MeatGeek API did not answer within 15 seconds.
/// Try again." The form keeps the code until the API answers, and a second
/// claim with the same code by the same user answers 200 with the stored
/// device (the API makes `claimDevice` idempotent), so the proof taps Claim
/// again, as a User would, up to `taps` more times.
enum ClaimAgain {
    /// How the app's no-answer problem begins (`NoAnswerError.message`, whose
    /// text MeatGeekKitTests' RequestPolicyTests pins).
    static let noAnswer = "The MeatGeek API did not answer within"
    /// How many more times Claim is tapped after a claim with no answer.
    static let taps = 2
    /// How long one tap of Claim may take to end in the device's row or a
    /// problem: the claim's two 15 s attempts (`RequestPolicy`, which sends
    /// an idempotent POST twice), then the Devices list's re-read.
    static let bound: TimeInterval = 45

    /// Whether Claim is tapped once more after a claim showed `problem`.
    static func tapAgain(after problem: String?, tapsAgainSoFar: Int) -> Bool {
        guard let problem, problem.hasPrefix(noAnswer) else { return false }
        return tapsAgainSoFar < taps
    }
}

/// #1036: on 2026-12-18 (run 50265033818) step 6d failed blaming the rollup,
/// but App Insights shows the rollup ran twice a minute throughout, while no
/// HTTP request reached the API from 09:43:22 UTC (every host stopped) to
/// 09:50:45: the app's pulls to refresh, its negotiate and the cleanup's Stop
/// all got no answer. Step 6d now notes, at each pull, the app's requests
/// left waiting with no answer (`live.waitingRequests`, one line each, as
/// `GET /cooks/c1/chart sent 12.3 s ago, token after 0.0 s, no answer`), and
/// when any was, says the API did not answer instead of the rollup's lag.
enum Unanswered {
    /// A request waiting this long is not one just sent: a healthy read
    /// answers in well under a second.
    static let after: TimeInterval = 5

    /// The `METHOD /path` of each request in `waiting` that has waited
    /// `after` or more with no answer, in order, each once.
    static func requests(in waiting: String?) -> [String] {
        var seen: [String] = []
        for line in (waiting ?? "").split(separator: "\n") {
            let parts = line.components(separatedBy: " sent ")
            guard parts.count == 2, line.hasSuffix("no answer"),
                let ago = parts[1].components(separatedBy: " s ago").first.flatMap(Double.init),
                ago >= after, !seen.contains(parts[0])
            else { continue }
            seen.append(parts[0])
        }
        return seen
    }

    /// `seen` with the requests of `more` it does not hold yet.
    static func adding(_ more: [String], to seen: [String]) -> [String] {
        seen + more.filter { !seen.contains($0) }
    }
}
