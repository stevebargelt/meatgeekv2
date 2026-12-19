import XCTest

/// The app in UI test mode (`MEATGEEK_UI_TEST=1`): `FakeTokenProvider` and the
/// in-process `StubAPI` stand in for MSAL and the network, so nothing here
/// reaches Entra.
final class MeatGeekUITests: XCTestCase {
    /// Element ids, from AccessibilityID in MeatGeek/RootView.swift.
    enum ID {
        static let title = "root.title"
        static let version = "root.version"
        static let notConfigured = "notConfigured.title"
        static let signIn = "signedOut.signIn"
        static let accountMenu = "account.menu"
        static let accountName = "account.displayName"
        static let signOut = "account.signOut"
        static let claimDevice = "devices.claim"
        static func deviceRow(_ id: String) -> String { "device.row.\(id)" }
        static func deviceName(_ id: String) -> String { "device.name.\(id)" }
        static func deviceConnection(_ id: String) -> String { "device.connection.\(id)" }
        static let detailRename = "deviceDetail.rename"
        static let detailTemperatureUnit = "deviceDetail.temperatureUnit"
        static let confirmRelease = "release.confirm"
        static let claimDeviceID = "claim.deviceID"
        static let claimCode = "claim.claimCode"
        static let claimName = "claim.name"
        static let claimLocation = "claim.location"
        static let claimSubmit = "claim.submit"
        static let renameName = "rename.name"
        static let renameSave = "rename.save"
        static let detailStartCook = "deviceDetail.startCook"
        static func deviceCooking(_ id: String) -> String { "device.cooking.\(id)" }
        static func cookName(_ id: String) -> String { "cook.name.\(id)" }
        static let cooksLoadMore = "cooks.loadMore"
        static let cookDetailStatus = "cookDetail.status"
        static let cookDetailEnded = "cookDetail.ended"
        static let cookDetailStop = "cookDetail.stop"
        static let cookDetailEditTargets = "cookDetail.editTargets"
        static let cookDetailAlertsOff = "cookDetail.alertsOff"
        static let cookDetailOpenSettings = "cookDetail.openSettings"
        static func editTarget(_ key: String) -> String { "editTargets.target.\(key)" }
        static let editTargetsSave = "editTargets.save"
        static let cookDetailSmokerRange = "cookDetail.smokerRange"
        static let editTargetsRange = "editTargets.range"
        static let accountSmokerRange = "account.smokerRange"
        static let defaultSmokerRangeField = "defaultSmokerRange.field"
        static let defaultSmokerRangeSave = "defaultSmokerRange.save"
        static let defaultSmokerRangeProblem = "defaultSmokerRange.problem"
        static let chart = "chart.chart"
        static let chartNotAvailable = "chart.notAvailable"
        static let chartError = "chart.error"
        static let chartRetry = "chart.retry"
        static let liveBadge = "live.badge"
        static func liveChannel(_ channel: String) -> String { "live.channel.\(channel)" }
        static func liveTarget(_ channel: String) -> String { "live.target.\(channel)" }
        static let liveTestMenu = "live.test.menu"
        static let liveTestDrop = "live.test.drop"
        static let liveTestReconnect = "live.test.reconnect"
        static let liveTestAdvanceClock = "live.test.advanceClock"
        static let liveTestCookStopped = "live.test.cookStopped"
        static let confirmStop = "stop.confirm"
        static let cooksStartCook = "cooks.startCook"
        static let cooksStartNote = "cooks.startNote"
        static let startDevice = "startCook.device"
        static let startName = "startCook.name"
        static func startTarget(_ key: String) -> String { "startCook.target.\(key)" }
        static let startSubmit = "startCook.submit"
        static func addCut(_ form: String) -> String { "\(form).addCut" }
        static func cutField(_ form: String, _ cut: Int, _ field: String) -> String { "\(form).cut.\(cut).\(field)" }
        static func milestoneField(_ form: String, _ cut: Int, _ milestone: Int, _ field: String) -> String {
            "\(form).cut.\(cut).milestone.\(milestone).\(field)"
        }
        static func cookDetailCut(_ port: Int) -> String { "cookDetail.cut.\(port)" }
    }

    /// The devices `StubDevices` (MeatGeekKit) serves in UI test mode.
    enum Stub {
        static let connectedID = "sim-device-1"
        static let connectedName = "Backyard Smoker"
        static let neverHeardID = "sim-device-2"
        static let neverHeardName = "Garage Kettle"
        static let claimableID = "sim-device-3"
        static let claimCode = "ABCD-EFGH-JKLM"
        /// `StubCooks`: the newest of its seeded completed cooks.
        static let newestSeededCookID = "seeded-cook-1"
        static let newestSeededCookName = "Seeded cook 1"
        /// `StubCooks.noChartCookID`: its chart is 404.
        static let noChartCookID = "seeded-cook-2"
        /// `StubCooks.failsOnceCookID`: its first chart request is 500.
        static let failsOnceCookID = "seeded-cook-3"
    }

    /// `StubAPI.uiTestUserName`: the name `GET /users/me` returns in UI test mode.
    static let stubUserName = "Pat Owner"

    /// Whether this run of the test bundle has launched the app once already.
    @MainActor
    static var warmedUp = false

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// The first launch after the simulator installs the app can stall in the
    /// simulator before any of the app's code runs (#905: `Timed out while
    /// acquiring background assertion`, the process started 46 s after the
    /// launch was asked for and the app logged nothing). So the first test of
    /// a run launches the app once and terminates it before its own launch.
    /// Sound because it hides no real launch failure: a failure of this launch
    /// is expected but not required, and the test's own launch, which follows,
    /// is not excused, so an app that cannot launch still fails every test.
    @MainActor
    func warmUpOnce() {
        guard !Self.warmedUp else { return }
        Self.warmedUp = true
        XCTContext.runActivity(named: "Warm-up launch, the first after install") { _ in
            continueAfterFailure = true
            defer { continueAfterFailure = false }
            XCTExpectFailure("the first launch after install can stall in the simulator", strict: false) {
                let app = XCUIApplication()
                app.launchEnvironment = ["MEATGEEK_UI_TEST": "1"]
                app.launch()
                app.terminate()
            }
        }
    }

    @MainActor
    func launchInTestMode(_ extra: [String: String] = [:]) -> XCUIApplication {
        warmUpOnce()
        let app = XCUIApplication()
        app.launchEnvironment = ["MEATGEEK_UI_TEST": "1"].merging(extra) { $1 }
        app.launch()
        return app
    }

    /// Waits for `element` to exist, with no deadline of its own: the hang
    /// guard is the test plan's execution time allowance (MeatGeek.xctestplan),
    /// as the repository's deterministic test rule asks
    /// (docs/development/deterministic-tests.md). The wait ends as soon as the
    /// element appears.
    @MainActor
    func waitUntilExists(_ element: XCUIElement, _ what: String) {
        XCTAssertTrue(element.waitForExistence(timeout: 24 * 60 * 60), "\(what) never appeared")
    }

    /// Waits for `element` to be gone, bounded like `waitUntilExists`.
    @MainActor
    func waitUntilGone(_ element: XCUIElement, _ what: String) {
        XCTAssertTrue(element.waitForNonExistence(timeout: 24 * 60 * 60), "\(what) never went away")
    }

    /// Waits for `element`'s value to be `value`, bounded like `waitUntilExists`.
    @MainActor
    func waitUntilValue(_ element: XCUIElement, _ value: String, _ what: String) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", value), object: element
        )
        let result = XCTWaiter().wait(for: [expectation], timeout: 24 * 60 * 60)
        XCTAssertEqual(result, .completed, "\(what) never became \(value): \(element.value ?? "nil")")
    }

    /// Waits for `element` to have keyboard focus, bounded like `waitUntilExists`.
    @MainActor
    func waitUntilFocused(_ element: XCUIElement, _ what: String) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: element
        )
        let result = XCTWaiter().wait(for: [expectation], timeout: 24 * 60 * 60)
        XCTAssertEqual(result, .completed, "\(what) never had keyboard focus")
    }

    /// Waits for `element`'s label to contain `text`, bounded like `waitUntilExists`.
    @MainActor
    func waitUntilLabelContains(_ element: XCUIElement, _ text: String, _ what: String) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label CONTAINS %@", text), object: element
        )
        let result = XCTWaiter().wait(for: [expectation], timeout: 24 * 60 * 60)
        XCTAssertEqual(result, .completed, "\(what) never contained \(text): \(element.label)")
    }

    /// Waits for `element`'s label to be `label`, bounded like `waitUntilExists`.
    @MainActor
    func waitUntilLabel(_ element: XCUIElement, _ label: String, _ what: String) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", label), object: element
        )
        let result = XCTWaiter().wait(for: [expectation], timeout: 24 * 60 * 60)
        XCTAssertEqual(result, .completed, "\(what) never became \(label): \(element.label)")
    }

    /// Keeps a screenshot of the app in the test's result bundle, under `name`.
    @MainActor
    func screenshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Taps one of the cook screen's UI test hooks (MeatGeek/LivePanelView.swift,
    /// `LiveTestMenu`), in the navigation bar's "UI test" menu.
    @MainActor
    func liveTestHook(_ app: XCUIApplication, _ id: String) {
        let menu = app.buttons[ID.liveTestMenu]
        waitUntilExists(menu, "the UI test menu")
        menu.tap()
        let hook = app.buttons[id]
        waitUntilExists(hook, "the \(id) hook")
        hook.tap()
    }

    /// The most swipes `scrollUntilExists`, `scrollDownUntilExists` and the
    /// chart loop in `testStartCookListOpenStop` make before failing: more
    /// than the longest screen needs, so a stale accessibility id fails well
    /// inside a minute instead of swiping until the test plan's execution
    /// time allowance reports "may have hung".
    static let maxSwipes = 15

    /// Scrolls to the text field `id`, gives it the caret and types `text`.
    @MainActor
    func typeInto(_ app: XCUIApplication, _ id: String, _ text: String) {
        let field = app.textFields[id]
        scrollUntilExists(app, field, id)
        type(text, into: field, id, in: app)
    }

    /// How `type(_:into:_:caret:in:)` puts the caret in a field.
    enum Caret {
        /// A tap on the field.
        case tap
        /// A tap at the field's trailing edge: the caret lands after its text,
        /// so delete keys typed next clear it.
        case tapAtEnd
        /// No tap: a sheet that opens with the caret in the field, where a
        /// tap could be swallowed by the presentation (#560).
        case alreadyThere
    }

    /// How long `type(_:into:_:caret:in:)` waits for focus after its first tap
    /// before tapping once more. Real time, bounded: the tap that missed
    /// (#921) landed while the form scrolled or the keyboard moved, and a
    /// field that took the tap has focus within a second. A second tap on a
    /// field that is about to take focus is harmless. The wait after it has
    /// no deadline of its own, as `waitUntilExists`.
    static let focusRetap: TimeInterval = 5

    /// Every keystroke goes through here (#921): `typeText` on a field
    /// without keyboard focus fails at once ("Neither element nor any
    /// descendant has keyboard focus"), and a tap can land while the form
    /// is still scrolling or the keyboard is moving. So this puts the caret
    /// in `field` as `caret` says, taps once more if focus has not come
    /// after `focusRetap`, waits for focus and a keyboard on screen, bounded
    /// like `waitUntilExists`, and only then types. The activity names
    /// `what`, so a wait the test plan's allowance stops says which field.
    @MainActor
    func type(
        _ text: String, into field: XCUIElement, _ what: String, caret: Caret = .tap, in app: XCUIApplication
    ) {
        XCTContext.runActivity(named: "Type into \(what)") { _ in
            let tap = {
                switch caret {
                case .tap: field.tap()
                case .tapAtEnd: field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
                case .alreadyThere: break
                }
            }
            if caret != .alreadyThere {
                tap()
                let focused = XCTNSPredicateExpectation(
                    predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: field
                )
                if XCTWaiter().wait(for: [focused], timeout: Self.focusRetap) != .completed { tap() }
            }
            waitUntilFocused(field, what)
            waitUntilExists(app.keyboards.firstMatch, "the keyboard for \(what)")
            field.typeText(text)
        }
    }

    /// Scrolls the screen up until `element` exists: a list builds its rows as
    /// they scroll into view. Fails at the caller's line after `maxSwipes`.
    @MainActor
    func scrollUntilExists(
        _ app: XCUIApplication, _ element: XCUIElement, _ what: String,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        swipeUntilExists(element, what, file: file, line: line) { app.swipeUp() }
    }

    /// Swipes with `swipe` until `element` exists, at most `maxSwipes` times.
    @MainActor
    private func swipeUntilExists(
        _ element: XCUIElement, _ what: String,
        file: StaticString, line: UInt, swipe: () -> Void
    ) {
        var swipes = 0
        while !element.exists {
            guard swipes < Self.maxSwipes else {
                XCTFail("\(what) not found after \(Self.maxSwipes) swipes", file: file, line: line)
                return
            }
            swipe()
            swipes += 1
        }
    }

    /// Waits for the chart's accessibility value (`ChartSeries.summary`:
    /// Probe Lines, point count, latest values) to match `predicate`, bounded
    /// like `waitUntilExists`.
    @MainActor
    func waitUntilChart(_ app: XCUIApplication, _ predicate: String, _ what: String) {
        let chart = app.descendants(matching: .any)[ID.chart]
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: predicate), object: chart)
        let result = XCTWaiter().wait(for: [expectation], timeout: 24 * 60 * 60)
        XCTAssertEqual(result, .completed, "\(what): the chart never matched \(predicate): \(chart.exists ? String(describing: chart.value) : "no chart")")
    }

    /// Scrolls the screen down (back towards the top) until `element`
    /// exists. Fails at the caller's line after `maxSwipes`.
    @MainActor
    func scrollDownUntilExists(
        _ app: XCUIApplication, _ element: XCUIElement, _ what: String,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        swipeUntilExists(element, what, file: file, line: line) { app.swipeDown() }
    }

    @MainActor
    func openTab(_ app: XCUIApplication, _ title: String) {
        let tab = app.tabBars.buttons[title]
        waitUntilExists(tab, "the \(title) tab")
        tab.tap()
    }

    /// Signs in on the fakes and waits for the signed-in tabs.
    @MainActor
    func signIn(_ app: XCUIApplication) {
        let signIn = app.buttons[ID.signIn]
        waitUntilExists(signIn, "the Sign in with Microsoft button")
        signIn.tap()
        waitUntilExists(app.buttons[ID.accountMenu], "the account menu on the signed-in screen")
    }

    @MainActor
    func testLaunchShowsTitleAndVersion() throws {
        let app = launchInTestMode()

        let title = app.staticTexts[ID.title]
        waitUntilExists(title, "the root title")
        XCTAssertEqual(title.label, "MeatGeek")

        let version = app.staticTexts[ID.version]
        XCTAssertTrue(version.exists, "the version line is not on screen")
        XCTAssertTrue(
            version.label.hasPrefix("Version "),
            "unexpected version line: \(version.label)"
        )
    }

    /// Signed out → Sign in → the account menu has the stub user's name from
    /// GET /users/me → Sign out → signed out again.
    @MainActor
    func testSignInShowsProfileNameThenSignOut() throws {
        let app = launchInTestMode()

        let signIn = app.buttons[ID.signIn]
        waitUntilExists(signIn, "the Sign in with Microsoft button")
        XCTAssertEqual(signIn.label, "Sign in with Microsoft")
        signIn.tap()

        let menu = app.buttons[ID.accountMenu]
        waitUntilExists(menu, "the account menu")
        menu.tap()
        let name = app.descendants(matching: .any)[ID.accountName]
        waitUntilExists(name, "the signed-in user's name in the account menu")
        XCTAssertEqual(name.label, Self.stubUserName)

        app.buttons[ID.signOut].tap()

        waitUntilExists(app.buttons[ID.signIn], "the signed-out screen after sign-out")
        XCTAssertFalse(app.buttons[ID.accountMenu].exists)
    }

    /// Account menu → Default smoker range (#371): ± 25 °F until set; 15
    /// saves through PUT /users/me (`StubProfile`) and the menu shows it.
    @MainActor
    func testDefaultSmokerRangeInSettings() throws {
        let app = launchInTestMode()
        signIn(app)

        let menu = app.buttons[ID.accountMenu]
        waitUntilExists(menu, "the account menu")
        menu.tap()
        let item = app.buttons[ID.accountSmokerRange]
        waitUntilExists(item, "Default smoker range in the account menu")
        XCTAssertEqual(item.label, "Default smoker range: ± 25 °F")
        item.tap()

        let field = app.textFields[ID.defaultSmokerRangeField]
        waitUntilExists(field, "the default smoker range form")
        XCTAssertEqual(field.value as? String, "25")
        type(
            String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2) + "15", into: field,
            "the default smoker range field", caret: .tapAtEnd, in: app
        )
        app.buttons[ID.defaultSmokerRangeSave].tap()
        waitUntilGone(field, "the form after saving")
        XCTAssertFalse(app.descendants(matching: .any)[ID.defaultSmokerRangeProblem].exists)

        menu.tap()
        waitUntilExists(item, "Default smoker range after saving")
        XCTAssertEqual(item.label, "Default smoker range: ± 15 °F")
    }

    /// An Owner with no MeatGeek profile (GET /users/me 404, #546): the menu
    /// still offers Default smoker range at ± 25 °F; saving 15 creates the
    /// profile with PUT /users/me, and the menu then shows the profile.
    @MainActor
    func testDefaultSmokerRangeCreatesProfile() throws {
        let app = launchInTestMode(["MEATGEEK_UI_TEST_NO_PROFILE": "1"])
        signIn(app)

        let menu = app.buttons[ID.accountMenu]
        waitUntilExists(menu, "the account menu")
        menu.tap()
        let noProfile = app.descendants(matching: .any)["You have no MeatGeek profile yet."]
        waitUntilExists(noProfile, "the no-profile line in the account menu")
        let item = app.buttons[ID.accountSmokerRange]
        waitUntilExists(item, "Default smoker range in the account menu with no profile")
        XCTAssertEqual(item.label, "Default smoker range: ± 25 °F")
        item.tap()

        let field = app.textFields[ID.defaultSmokerRangeField]
        waitUntilExists(field, "the default smoker range form")
        XCTAssertEqual(field.value as? String, "25")
        type(
            String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2) + "15", into: field,
            "the default smoker range field", caret: .tapAtEnd, in: app
        )
        app.buttons[ID.defaultSmokerRangeSave].tap()
        waitUntilGone(field, "the form after saving")
        XCTAssertFalse(app.descendants(matching: .any)[ID.defaultSmokerRangeProblem].exists)

        menu.tap()
        waitUntilExists(item, "Default smoker range after creating the profile")
        XCTAssertEqual(item.label, "Default smoker range: ± 15 °F")
        XCTAssertEqual(app.descendants(matching: .any)[ID.accountName].label, "UI Test Account")
        XCTAssertFalse(noProfile.exists)
    }

    /// Devices: the two seeded devices with their connection → claim
    /// sim-device-3 → it is listed → rename it on its detail screen → release
    /// it from the list with confirmation → it is gone.
    @MainActor
    func testDevicesClaimRenameRelease() throws {
        let app = launchInTestMode()
        signIn(app)
        openTab(app, "Devices")

        // The list, with each Device's state and latest Reading aged on UI
        // test mode's fixed clock (#297).
        let connected = app.staticTexts[ID.deviceConnection(Stub.connectedID)]
        waitUntilExists(connected, "the connected device's status")
        XCTAssertEqual(connected.label, "Live · last Reading 12 s ago")
        XCTAssertEqual(app.staticTexts[ID.deviceName(Stub.connectedID)].label, Stub.connectedName)
        XCTAssertEqual(
            app.staticTexts[ID.deviceConnection(Stub.neverHeardID)].label, "Offline · no Readings yet"
        )
        XCTAssertEqual(app.staticTexts[ID.deviceName(Stub.neverHeardID)].label, Stub.neverHeardName)
        XCTAssertFalse(app.staticTexts[ID.deviceName(Stub.claimableID)].exists)

        // Claim: the code is typed lower case with spaces and shows formatted.
        app.buttons[ID.claimDevice].tap()
        let deviceID = app.textFields[ID.claimDeviceID]
        waitUntilExists(deviceID, "the claim form")
        // The form opens with the caret in Device ID; no tap, which the
        // sheet's presentation could swallow (#560).
        type(Stub.claimableID, into: deviceID, "Device ID on the claim form", caret: .alreadyThere, in: app)
        let code = app.textFields[ID.claimCode]
        type("abcd efgh jklm", into: code, "the claim code field", in: app)
        waitUntilValue(code, Stub.claimCode, "the formatted claim code")
        type("Brisket Box", into: app.textFields[ID.claimName], "Name on the claim form", in: app)
        type("Shed", into: app.textFields[ID.claimLocation], "Location on the claim form", in: app)
        app.buttons[ID.claimSubmit].tap()

        let claimed = app.staticTexts[ID.deviceName(Stub.claimableID)]
        waitUntilExists(claimed, "the claimed device in the list")
        XCTAssertEqual(claimed.label, "Brisket Box")
        XCTAssertEqual(
            app.staticTexts[ID.deviceConnection(Stub.claimableID)].label, "Online · no Readings yet"
        )

        // Rename, from the device's detail screen.
        app.buttons[ID.deviceRow(Stub.claimableID)].tap()
        let rename = app.buttons[ID.detailRename]
        waitUntilExists(rename, "the device detail screen")
        rename.tap()
        let newName = app.textFields[ID.renameName]
        waitUntilExists(newName, "the rename form")
        // As on the claim form: the sheet opens with the caret in Name (#560).
        let current = newName.value as? String ?? ""
        type(
            String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count) + "Pork Shed", into: newName,
            "Name on the rename form", caret: .alreadyThere, in: app
        )
        app.buttons[ID.renameSave].tap()
        waitUntilGone(newName, "the rename form")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        let renamed = app.staticTexts[ID.deviceName(Stub.claimableID)]
        waitUntilExists(renamed, "the renamed device in the list")
        XCTAssertEqual(renamed.label, "Pork Shed")

        // Release, from the row's context menu, with confirmation. Not the
        // swipe action: on a loaded CI runner a synthesized swipeLeft() can
        // spring back without leaving the actions open, and the test then
        // waits on a Release button that never comes (#709). A press is held
        // for its whole duration, so the menu opens however slow the runner.
        app.buttons[ID.deviceRow(Stub.claimableID)].press(forDuration: 1.5)
        let release = app.buttons["Release"]
        waitUntilExists(release, "Release in the row's context menu")
        release.tap()
        // iOS lists a confirmation dialog's button twice in the accessibility
        // tree; either one confirms.
        let confirm = app.buttons.matching(identifier: ID.confirmRelease).firstMatch
        waitUntilExists(confirm, "the release confirmation")
        XCTAssertEqual(confirm.label, "Yes, release")
        confirm.tap()

        // The list is back (the dialog has gone) and the released row is not on it.
        waitUntilExists(app.buttons[ID.deviceRow(Stub.connectedID)], "the list after the release")
        waitUntilGone(app.buttons[ID.deviceRow(Stub.claimableID)], "the released device's row")
        XCTAssertTrue(app.buttons[ID.deviceRow(Stub.neverHeardID)].exists)
    }

    /// Start a Cook from the Cooks tab (#572): Start a cook → the form's
    /// Device picker offers both free stub devices, the never-heard one
    /// marked Offline → pick it → name the cook → Start → the new cook's
    /// screen, active on that device → back, it tops the list.
    @MainActor
    func testStartCookFromCooksTab() throws {
        let app = launchInTestMode()
        signIn(app)

        let start = app.buttons[ID.cooksStartCook]
        waitUntilExists(start, "Start a cook on the Cooks tab")
        // On once the devices and their Active Cooks are read.
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: start)
        XCTAssertEqual(XCTWaiter().wait(for: [enabled], timeout: 24 * 60 * 60), .completed, "Start a cook stayed greyed out")
        XCTAssertFalse(app.staticTexts[ID.cooksStartNote].exists, "a note says Start a cook is greyed out")
        start.tap()

        let picker = app.buttons[ID.startDevice]
        waitUntilExists(picker, "the Device picker on the start form")
        picker.tap()
        waitUntilExists(app.buttons[Stub.connectedName], "the connected device in the picker")
        let offline = app.buttons["\(Stub.neverHeardName) · Offline"]
        waitUntilExists(offline, "the offline device, marked Offline")
        screenshot(app, "start-cook-device-picker")
        offline.tap()

        let name = app.textFields[ID.startName]
        waitUntilExists(name, "the name field")
        type("Cooks Tab Ribs", into: name, "the cook's name", in: app)
        app.buttons[ID.startSubmit].tap()

        let status = app.staticTexts[ID.cookDetailStatus]
        waitUntilExists(status, "the new cook's detail screen")
        XCTAssertEqual(status.label, "Status, Active")
        XCTAssertTrue(app.staticTexts["Device, \(Stub.neverHeardName)"].exists, "the cook is not on the chosen device")

        app.navigationBars.buttons.element(boundBy: 0).tap()
        let listed = app.staticTexts.matching(
            NSPredicate(format: "identifier BEGINSWITH 'cook.name.' AND label == 'Cooks Tab Ribs'")
        ).firstMatch
        waitUntilExists(listed, "the new cook on the Cooks list")
    }

    /// Cooks, the main path: the Cooks tab lists the seeded history → Devices
    /// → Start cook on a device with a name and a probe target → its detail
    /// shows it active, a pushed reading in the live panel and a point for it
    /// on the chart → the device row says it is cooking → the Cooks tab lists
    /// it on top → an ended seeded cook's chart shows its bucketed series →
    /// open the new cook → Stop, confirmed → it is completed and its chart is
    /// read again.
    @MainActor
    func testStartCookListOpenStop() throws {
        let app = launchInTestMode()
        signIn(app)

        // Cooks is the first tab: the seeded history, one page and "Load more".
        let seeded = app.staticTexts[ID.cookName(Stub.newestSeededCookID)]
        waitUntilExists(seeded, "the seeded cooks on the Cooks tab")
        XCTAssertEqual(seeded.label, Stub.newestSeededCookName)

        // Start a cook from the device's detail screen.
        openTab(app, "Devices")
        let row = app.buttons[ID.deviceRow(Stub.connectedID)]
        waitUntilExists(row, "the connected device's row")
        row.tap()
        let start = app.buttons[ID.detailStartCook]
        waitUntilExists(start, "Start cook on the device detail screen")
        start.tap()

        let name = app.textFields[ID.startName]
        waitUntilExists(name, "the start cook form")
        type("UI Test Brisket", into: name, "the cook's name", in: app)
        type("230", into: app.textFields[ID.startTarget("grill")], "the Smoker Target", in: app)
        // One Cut on Food Port 1 with a 150 °F Milestone that sets the Smoker
        // Target to 240 °F when acknowledged (#357).
        let addCut = app.buttons[ID.addCut("startCook")]
        scrollUntilExists(app, addCut, "Add cut")
        addCut.tap()
        typeInto(app, ID.cutField("startCook", 0, "name"), "Brisket")
        typeInto(app, ID.cutField("startCook", 0, "meat"), "beef")
        typeInto(app, ID.milestoneField("startCook", 0, 0, "temperature"), "150")
        typeInto(app, ID.milestoneField("startCook", 0, 0, "action"), "Wrap")
        typeInto(app, ID.milestoneField("startCook", 0, 0, "smoker"), "240")
        screenshot(app, "2-start-cook-form")
        app.buttons[ID.startSubmit].tap()

        // The new cook's detail, active, with its target.
        let status = app.staticTexts[ID.cookDetailStatus]
        waitUntilExists(status, "the new cook's detail screen")
        // LabeledContent reads as one element: "<label>, <value>".
        XCTAssertEqual(status.label, "Status, Active")

        // Live readings, pushed by the stub hub once the panel connects:
        // smoker and probe 1, and "—" for the probes the device did not send.
        let badge = app.staticTexts[ID.liveBadge]
        let smoker = app.staticTexts[ID.liveChannel("smoker")]
        waitUntilLabel(smoker, "Smoker, 225 °F", "the pushed smoker reading")
        XCTAssertEqual(app.staticTexts[ID.liveChannel("food1")].label, "Food 1, 150 °F")
        XCTAssertEqual(app.staticTexts[ID.liveChannel("food2")].label, "Food 2, —")
        XCTAssertEqual(app.staticTexts[ID.liveChannel("food4")].label, "Food 4, —")
        // The Smoker Target set on the form, beside the smoker's reading;
        // no probe has one.
        let liveSmokerTarget = app.staticTexts[ID.liveTarget("smoker")]
        waitUntilExists(liveSmokerTarget, "the Smoker Target on the live screen")
        XCTAssertEqual(liveSmokerTarget.label, "Smoker, Target 230 °F")
        XCTAssertFalse(app.staticTexts[ID.liveTarget("food1")].exists)
        waitUntilLabelContains(badge, "Live · last Reading ", "the live badge")
        screenshot(app, "4-live-panel-live")

        // Below the live panel, the chart: the stub's chart of an active cook
        // is empty, so what it draws is the pushed reading, one point.
        let chart = app.descendants(matching: .any)[ID.chart]
        waitUntilExists(chart, "the chart")
        XCTAssertEqual(chart.label, "Temperature chart")
        waitUntilChart(
            app, "value == 'Smoker, Food 1; 1 point; latest Smoker 225 °F, Food 1 150 °F; lowest Smoker 225 °F'",
            "the pushed point"
        )

        // The connection drops and automatic reconnect gives up: the panel
        // says so and keeps the last reading until it negotiates again.
        liveTestHook(app, ID.liveTestDrop)
        waitUntilLabel(badge, "Reconnecting…", "the reconnecting badge")
        XCTAssertEqual(smoker.label, "Smoker, 225 °F")
        screenshot(app, "5-live-panel-reconnecting")
        liveTestHook(app, ID.liveTestReconnect)
        waitUntilLabel(smoker, "Smoker, 226 °F", "a reading on the new connection")
        waitUntilLabelContains(badge, "Live · last Reading ", "the live badge after recovering")
        waitUntilChart(
            app, "value == 'Smoker, Food 1; 2 points; latest Smoker 226 °F, Food 1 151 °F; lowest Smoker 225 °F'",
            "the second pushed point"
        )
        screenshot(app, "7-chart-active-cook")

        // Three minutes with no reading: no longer Live (#297), with the
        // latest Reading's age. The stub stamps its second push 2 ms after
        // the clock, so 3 min on reads 2 min 59.998 s: "2 min 59 s". The stub
        // Device list last said Live, which the old Reading contradicts, so
        // the panel says "Status unknown".
        liveTestHook(app, ID.liveTestAdvanceClock)
        waitUntilLabel(badge, "Status unknown · last Reading 2 min 59 s ago", "the not-Live badge")
        screenshot(app, "6-live-panel-not-live")

        // Below the live panel and the chart: the cook's fields and its Cut.
        // Food 1 read 150 and 151 °F, so the 150 °F Milestone is reached.
        let cut = app.staticTexts[ID.cookDetailCut(1)]
        scrollUntilExists(app, cut, "the Cut on Food Port 1")
        XCTAssertEqual(cut.label, "Food Port 1: Brisket · beef")
        let milestoneState = app.staticTexts.matching(
            NSPredicate(format: "identifier BEGINSWITH 'cookDetail.milestone.' AND identifier ENDSWITH '.state'")
        ).firstMatch
        waitUntilLabel(milestoneState, "Reached", "the reached Milestone")
        screenshot(app, "3-active-cook-detail")
        // Acknowledge it: acknowledged, and its Smoker Target applied.
        let acknowledge = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'cookDetail.acknowledge.'")
        ).firstMatch
        XCTAssertTrue(acknowledge.exists, "Acknowledge is not offered on the reached Milestone")
        acknowledge.tap()
        waitUntilLabel(milestoneState, "Acknowledged", "the acknowledged Milestone")
        XCTAssertFalse(acknowledge.exists, "Acknowledge is still offered")
        XCTAssertTrue(app.staticTexts["Smoker target, 240 °F"].exists, "the Milestone's Smoker Target was not applied")

        // Back on the device list, the device is cooking it.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let cooking = app.buttons[ID.deviceCooking(Stub.connectedID)]
        waitUntilExists(cooking, "Cooking: on the device row")
        XCTAssertEqual(cooking.label, "Cooking: UI Test Brisket")
        // It opens the cook, not the device.
        cooking.tap()
        let fromRow = app.staticTexts[ID.cookDetailStatus]
        waitUntilExists(fromRow, "the cook's detail screen from the device row")
        XCTAssertEqual(fromRow.label, "Status, Active")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        waitUntilExists(app.buttons[ID.deviceCooking(Stub.connectedID)], "the device list again")

        // The Cooks tab lists it first; open it there.
        openTab(app, "Cooks")
        let listed = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'cook.row.' AND label CONTAINS 'UI Test Brisket'")
        ).firstMatch
        waitUntilExists(listed, "the new cook on the Cooks tab")
        screenshot(app, "1-cooks-list")

        // An ended seeded cook: its chart is the stored series, 6 h of
        // one-minute buckets with probe 2 unplugged for two stretches.
        app.staticTexts[ID.cookName(Stub.newestSeededCookID)].tap()
        waitUntilChart(
            app, "value BEGINSWITH 'Smoker, Food 1, Food 2; 360 points; latest Smoker '", "the seeded cook's buckets"
        )
        // Touch and hold it where probe 2 has a gap (2:00 to 2:45 of 6 h): a
        // rule and each Probe Line's value there, which stay after the finger lifts.
        app.descendants(matching: .any)[ID.chart]
            .coordinate(withNormalizedOffset: CGVector(dx: 0.42, dy: 0.5)).press(forDuration: 1)
        screenshot(app, "8-chart-ended-cook-selection")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        waitUntilExists(listed, "the Cooks tab again")
        listed.tap()

        let openedStatus = app.staticTexts[ID.cookDetailStatus]
        waitUntilExists(openedStatus, "the cook's detail screen from the list")
        XCTAssertEqual(openedStatus.label, "Status, Active")
        // This screen's own push (the fourth hub start, 228 °F), one point.
        waitUntilChart(
            app, "value == 'Smoker, Food 1; 1 point; latest Smoker 228 °F, Food 1 153 °F; lowest Smoker 228 °F'",
            "this screen's pushed point"
        )

        // Change the Smoker Target on the running cook: the live screen
        // shows the new one once the sheet closes, with no refresh.
        scrollUntilExists(app, app.buttons[ID.cookDetailEditTargets], "Edit targets")
        app.buttons[ID.cookDetailEditTargets].tap()
        let editSmoker = app.textFields[ID.editTarget("grill")]
        waitUntilExists(editSmoker, "the edit targets form")
        XCTAssertEqual(editSmoker.value as? String, "240")
        // The form holds the cook's Cut to edit.
        XCTAssertEqual(app.textFields[ID.cutField("editTargets", 0, "name")].value as? String, "Brisket")
        // The cursor at the end of "240", then the new value over it.
        type(
            String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3) + "250", into: editSmoker,
            "the Smoker Target on the edit targets form", caret: .tapAtEnd, in: app
        )
        screenshot(app, "10-edit-targets")
        app.buttons[ID.editTargetsSave].tap()
        let changedTarget = app.staticTexts[ID.liveTarget("smoker")]
        scrollDownUntilExists(app, changedTarget, "the Smoker Target on the live screen")
        waitUntilLabel(changedTarget, "Smoker, Target 250 °F", "the changed target on the live screen")

        // The Smoker Range on the same sheet (#371, #1068): a changed range
        // alone saves, and the screen shows it once the sheet closes. There
        // is no separate Change smoker button.
        XCTAssertFalse(app.buttons["cookDetail.editSmoker"].exists, "Change smoker is still offered")
        scrollUntilExists(app, app.buttons[ID.cookDetailEditTargets], "Edit targets")
        app.buttons[ID.cookDetailEditTargets].tap()
        let smokerRange = app.textFields[ID.editTargetsRange]
        waitUntilExists(smokerRange, "the Smoker Range on the edit targets form")
        XCTAssertEqual(app.textFields[ID.editTarget("grill")].value as? String, "250")
        XCTAssertEqual(smokerRange.value as? String, "25")
        type(
            String(repeating: XCUIKeyboardKey.delete.rawValue, count: 2) + "15", into: smokerRange,
            "the Smoker Range on the edit targets form", caret: .tapAtEnd, in: app
        )
        screenshot(app, "10b-edit-targets-range")
        app.buttons[ID.editTargetsSave].tap()
        let range = app.staticTexts[ID.cookDetailSmokerRange]
        scrollDownUntilExists(app, range, "the Smoker Range on the cook screen")
        waitUntilLabel(range, "Smoker range, ± 15 °F", "the changed range")
        scrollDownUntilExists(app, changedTarget, "the Smoker Target on the live screen")
        waitUntilLabel(changedTarget, "Smoker, Target 250 °F", "the target kept while the range changed")

        // Stop, with confirmation: below the chart and the fields.
        scrollUntilExists(app, app.buttons[ID.cookDetailStop], "Stop cook")
        app.buttons[ID.cookDetailStop].tap()
        // iOS lists a confirmation dialog's button twice in the accessibility
        // tree; either one confirms.
        let confirm = app.buttons.matching(identifier: ID.confirmStop).firstMatch
        waitUntilExists(confirm, "the stop confirmation")
        XCTAssertEqual(confirm.label, "Yes, stop cook")
        confirm.tap()

        waitUntilLabel(app.staticTexts[ID.cookDetailStatus], "Status, Completed", "the cook's status")
        XCTAssertTrue(app.staticTexts[ID.cookDetailEnded].exists, "the end time is not shown")
        XCTAssertFalse(app.buttons[ID.cookDetailStop].exists, "Stop is still offered")
        XCTAssertFalse(app.buttons[ID.cookDetailEditTargets].exists, "Edit targets is offered on an ended cook")

        // Completed: the chart is read again, and is now the stored series:
        // the stub buckets the four pushes by minute (225 and 226 at 18:00,
        // 227 and 228 after the clock moved 3 min). The pushed point falls
        // inside the last bucket, so it is not drawn twice.
        let stoppedChart = app.descendants(matching: .any)[ID.chart]
        scrollDownUntilExists(app, stoppedChart, "the chart")
        // All of it, below the navigation bar, for the screenshot.
        var swipes = 0
        while stoppedChart.frame.minY < app.navigationBars.firstMatch.frame.maxY {
            guard swipes < Self.maxSwipes else {
                XCTFail("the chart still under the navigation bar after \(Self.maxSwipes) swipes")
                return
            }
            app.swipeDown()
            swipes += 1
        }
        waitUntilChart(
            app, "value == 'Smoker, Food 1; 2 points; latest Smoker 227.5 °F, Food 1 152.5 °F; lowest Smoker 225 °F'",
            "the reloaded chart"
        )
        screenshot(app, "9-chart-after-stop")
    }

    /// The chart's other states on the stub: a cook with no chart says so; a
    /// failed read shows the problem, and Retry reads it again.
    @MainActor
    func testChartNotAvailableAndRetry() throws {
        let app = launchInTestMode()
        signIn(app)

        let noChart = app.staticTexts[ID.cookName(Stub.noChartCookID)]
        waitUntilExists(noChart, "the seeded cook with no chart")
        noChart.tap()
        let notAvailable = app.staticTexts[ID.chartNotAvailable]
        waitUntilExists(notAvailable, "Chart not available")
        XCTAssertEqual(notAvailable.label, "Chart not available")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        let failsOnce = app.staticTexts[ID.cookName(Stub.failsOnceCookID)]
        waitUntilExists(failsOnce, "the seeded cook whose chart fails once")
        failsOnce.tap()
        let problem = app.staticTexts[ID.chartError]
        waitUntilExists(problem, "the chart's problem")
        XCTAssertTrue(problem.label.contains("Internal server error"), "unexpected problem: \(problem.label)")
        screenshot(app, "chart-error")
        app.buttons[ID.chartRetry].tap()
        waitUntilChart(app, "value BEGINSWITH 'Smoker, Food 1, Food 2; 360 points;'", "the chart after Retry")
        XCTAssertFalse(app.staticTexts[ID.chartError].exists, "the problem is still shown")
    }

    /// Another client stops the cook while its screen is open: `cook_stopped`
    /// ends it here, and the live panel goes.
    @MainActor
    func testCookStoppedEndsTheLiveCook() throws {
        let app = launchInTestMode()
        signIn(app)
        openTab(app, "Devices")
        let row = app.buttons[ID.deviceRow(Stub.connectedID)]
        waitUntilExists(row, "the connected device's row")
        row.tap()
        let start = app.buttons[ID.detailStartCook]
        waitUntilExists(start, "Start cook on the device detail screen")
        start.tap()
        let name = app.textFields[ID.startName]
        waitUntilExists(name, "the start cook form")
        type("Stopped Elsewhere", into: name, "the cook's name", in: app)
        app.buttons[ID.startSubmit].tap()

        waitUntilLabel(app.staticTexts[ID.liveChannel("smoker")], "Smoker, 225 °F", "the pushed smoker reading")
        liveTestHook(app, ID.liveTestCookStopped)

        waitUntilLabel(app.staticTexts[ID.cookDetailStatus], "Status, Completed", "the cook's status")
        XCTAssertTrue(app.staticTexts[ID.cookDetailEnded].exists, "the end time is not shown")
        XCTAssertFalse(app.staticTexts[ID.liveBadge].exists, "the live panel is still shown")
        XCTAssertFalse(app.buttons[ID.cookDetailStop].exists, "Stop is still offered")
    }

    /// #547: the Owner sets a device to Celsius on its detail screen; the
    /// choice is saved (it is still Celsius when the screen opens again), and
    /// a cook started on it reads in °C, its Edit targets sheet's Smoker
    /// Target and Smoker Range too.
    @MainActor
    func testDeviceTemperatureUnitChangesToCelsius() throws {
        let app = launchInTestMode()
        signIn(app)
        openTab(app, "Devices")
        let row = app.buttons[ID.deviceRow(Stub.connectedID)]
        waitUntilExists(row, "the connected device's row")
        row.tap()

        let unit = app.buttons[ID.detailTemperatureUnit]
        scrollUntilExists(app, unit, "the Temperature unit picker")
        XCTAssertTrue(unit.label.contains("Fahrenheit"), unit.label)
        unit.tap()
        let celsius = app.buttons["Celsius"]
        waitUntilExists(celsius, "the Celsius choice")
        celsius.tap()
        waitUntilLabelContains(unit, "Celsius", "the saved unit")
        screenshot(app, "device-celsius")

        // Saved: back to the list and in again, still Celsius.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        waitUntilExists(row, "the list again")
        row.tap()
        scrollUntilExists(app, unit, "the Temperature unit picker again")
        XCTAssertTrue(unit.label.contains("Celsius"), unit.label)

        let start = app.buttons[ID.detailStartCook]
        scrollUntilExists(app, start, "Start cook on the device detail screen")
        start.tap()
        let name = app.textFields[ID.startName]
        waitUntilExists(name, "the start cook form")
        type("Celsius Cook", into: name, "the cook's name", in: app)
        app.buttons[ID.startSubmit].tap()

        waitUntilLabelContains(app.staticTexts[ID.liveChannel("smoker")], "°C", "the pushed smoker reading in °C")
        scrollUntilExists(app, app.buttons[ID.cookDetailEditTargets], "Edit targets")
        app.buttons[ID.cookDetailEditTargets].tap()
        waitUntilExists(app.textFields[ID.editTargetsRange], "the Smoker Range on the edit targets form")
        XCTAssertTrue(
            app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] %@", "± °C")).firstMatch.exists,
            "the Smoker Range on the edit targets form is not in °C"
        )
        XCTAssertTrue(
            app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH[c] %@", "Smoker target (°C")).firstMatch.exists,
            "the Smoker target on the edit targets form is not in °C"
        )
    }

    /// Notification permission declined (`StubNotifications`,
    /// MEATGEEK_UI_TEST_NOTIFICATIONS=denied): a running cook's screen says
    /// alerts are off and links to Settings.
    @MainActor
    func testDeclinedAlertsSayOffOnTheCookScreen() throws {
        let app = launchInTestMode(["MEATGEEK_UI_TEST_NOTIFICATIONS": "denied"])
        signIn(app)
        openTab(app, "Devices")
        let row = app.buttons[ID.deviceRow(Stub.connectedID)]
        waitUntilExists(row, "the connected device's row")
        row.tap()
        let start = app.buttons[ID.detailStartCook]
        waitUntilExists(start, "Start cook on the device detail screen")
        start.tap()
        let name = app.textFields[ID.startName]
        waitUntilExists(name, "the start cook form")
        type("No Alerts", into: name, "the cook's name", in: app)
        app.buttons[ID.startSubmit].tap()

        let off = app.staticTexts[ID.cookDetailAlertsOff]
        scrollUntilExists(app, off, "the alerts-off notice")
        XCTAssertTrue(off.label.hasPrefix("Notifications are off."), off.label)
        XCTAssertTrue(app.buttons[ID.cookDetailOpenSettings].exists, "no link to Settings")
        screenshot(app, "alerts-off")
    }

    /// A tapped alert that launched the app (`StubNotifications`,
    /// MEATGEEK_UI_TEST_TAPPED_ALERT) opens its cook once signed in.
    @MainActor
    func testTappedAlertOpensItsCook() throws {
        let app = launchInTestMode(["MEATGEEK_UI_TEST_TAPPED_ALERT": "seeded-cook-1"])
        // Not `signIn(app)`: the cook's screen opens at once, over the list
        // whose navigation bar has the account menu.
        let signIn = app.buttons[ID.signIn]
        waitUntilExists(signIn, "the Sign in with Microsoft button")
        signIn.tap()
        let status = app.staticTexts[ID.cookDetailStatus]
        waitUntilExists(status, "the tapped alert's cook")
        XCTAssertEqual(status.label, "Status, Completed")
        XCTAssertTrue(app.navigationBars[Stub.newestSeededCookName].exists, "not the tapped alert's cook")
    }

    // MARK: A Milestone's Notification, through SpringBoard (#884)

    /// UI test mode on the system's notification center
    /// (`UITestNotifications` in MeatGeekKit): the app runs the handler a
    /// pushed Notification reaches (`SystemNotifications`), schedules a
    /// Milestone Notification with the push's category and payload, and shows
    /// each acknowledge the stub API answered as a Notification of its own.
    /// Delivery by APNs and how a Focus shows a Notification are Apple's,
    /// and not tested here.
    enum Notified {
        static let systemKey = "MEATGEEK_UI_TEST_SYSTEM_NOTIFICATIONS"
        static let postKey = "MEATGEEK_UI_TEST_POST_MILESTONE"
        /// `UITestNotifications.notifiedCookID` and its reached Milestone.
        static let cookID = "notified-cook"
        static let milestoneID = "notified-milestone"
        /// In `UITestNotifications.milestoneTitle`.
        static let milestoneText = "Brisket reached 203°F"
        /// `UITestNotifications.scheduledTitle`.
        static let scheduled = "UI test: Milestone Notification scheduled"
        /// `UITestNotifications.acknowledgeRecord`: what the stub shows for one acknowledge.
        static func stubAcknowledge(_ cookID: String, _ milestoneID: String, _ status: Int) -> String {
            "POST /cooks/\(cookID)/milestones/\(milestoneID)/acknowledge \(status)"
        }
        /// `UITestNotifications.acknowledgedDarwinName`.
        static let acknowledgedDarwinName = "com.meatgeek.uitest.acknowledged"
        /// #927: `UITestNotifications.traceDarwinName` of the MG884 steps the
        /// app mirrors in this mode, each with the MG884 line it stands for
        /// (`StarvedLaunch` reads those), in the order the app posts them.
        static let trace: [(darwinName: String, line: String)] = [
            ("com.meatgeek.uitest.mg884.didReceive.ACKNOWLEDGE_MILESTONE", "didReceive ACKNOWLEDGE_MILESTONE"),
            ("com.meatgeek.uitest.mg884.beginBackgroundTask", "beginBackgroundTask"),
        ]
        /// #927: how long after the Acknowledge press the app's acknowledge
        /// may take before the test decides why it has not come. Real time:
        /// RunningBoard kills a starved app 30 s after its background time
        /// began (S4 in #915), and the slowest pass in #915 (T2) answered
        /// about 30 s after the stub started; 90 s covers both, and two
        /// attempts fit this test's 10 minutes (one passes in 50 to 105 s).
        static let acknowledgeWait: TimeInterval = 90
        /// `MilestoneAcknowledgement.notActiveMessage`: the app's answer for a stopped cook.
        static let cookEnded = "This cook has ended, so its Milestones can no longer be acknowledged."
    }

    /// The home screen, which shows the Notifications and iOS's permission prompt.
    @MainActor
    static var springboard: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    /// A Notification on screen whose text contains `text`.
    @MainActor
    func notification(_ text: String) -> XCUIElement {
        Self.springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Launches the app on the system's notification center with a Milestone
    /// Notification for `cookID` and `milestoneID` due `seconds` later, answers
    /// iOS's permission prompt when it shows (only on the first launch after
    /// install), and waits until the Notification is scheduled.
    @MainActor
    func launchWithMilestoneNotification(_ cookID: String, _ milestoneID: String, in seconds: Int) -> XCUIApplication {
        // An earlier test's stub acknowledge must not pass this one: wait for
        // its banner to go (SpringBoard hides a banner after a few seconds).
        waitUntilGone(notification("POST /cooks/"), "an earlier test's stub acknowledge")
        let app = launchInTestMode([
            Notified.systemKey: "1",
            Notified.postKey: "\(cookID)/\(milestoneID)/\(seconds)",
        ])
        let scheduled = notification(Notified.scheduled)
        let allow = Self.springboard.alerts.buttons["Allow"]
        while !scheduled.exists {
            if allow.exists { allow.tap() }
            // Real time, bounded: SpringBoard shows either the permission
            // prompt or the scheduled Notification, and XCUITest cannot wait
            // for one of two elements; each pass waits at most 1 s for the
            // second, the test plan's allowance bounds the loop.
            _ = scheduled.waitForExistence(timeout: 1)
        }
        return app
    }

    /// Chooses Acknowledge on the Milestone Notification from Notification
    /// Center, not from its banner: a banner shows for a few seconds and then
    /// goes up into Notification Center, so a long press on it raced its
    /// leaving (#884: the stopped-Cook test found the banner after 8 s, and
    /// the press then opened nothing). Notification Center lists the
    /// Notification from its delivery until it is acted on (the app presents
    /// it with `.list`), whether a banner showed or not.
    @MainActor
    func acknowledgeFromNotification() {
        openNotificationCenter()
        acknowledgeInNotificationCenter()
    }

    /// Chooses Acknowledge on the Milestone Notification in Notification
    /// Center, which is already open.
    @MainActor
    func acknowledgeInNotificationCenter() {
        XCTContext.runActivity(named: "Acknowledge from Notification Center") { _ in
            let delivered = notification(Notified.milestoneText)
            // Bounded by the test plan's allowance: the Notification is due a
            // few seconds after it was scheduled, by SpringBoard's clock, and
            // Notification Center lists it once it is delivered.
            waitUntilExists(delivered, "the Milestone Notification, delivered, in Notification Center")
            longPressNotification(Notified.milestoneText) { self.pressWhenHittable($0) }
            let acknowledge = Self.springboard.buttons["Acknowledge"]
            waitUntilExists(acknowledge, "the Notification's Acknowledge action")
            // Choosing an action closes Notification Center: no swipe up
            // after it, which would go to the home screen instead.
            acknowledge.tap()
        }
    }

    /// Long-presses the Notification whose text contains `text`, once it is
    /// hittable. #905: after Notification Center opened, the press waited 9 s
    /// for SpringBoard to idle while the list settled, then failed with
    /// `Failed to compute hit point`: the element it had found was no longer
    /// where it was. The hittable wait cannot close that gap (the press does
    /// its own wait for idle after it), so the retry is what fixes it.
    ///
    /// #944: the press found the Notification, then waited 105 s in
    /// SpringBoard's check for interrupting elements, and the Notification
    /// was gone when it looked again (`No matches found`). That is excused
    /// once too: the press queries the Notification again, and when it is not
    /// listed within 10 s, swipes Notification Center open again first. With
    /// the app swiped away that swipe is over the home screen and opens the
    /// cover sheet (#903), where the press shows no actions: the test then
    /// fails at the test plan's allowance, waiting for Acknowledge.
    ///
    /// Only those two failures (`PressFailure`) are excused, once, and
    /// `press` is called again; any other failure, or a second failure of the
    /// press, fails the test. `press` is `pressWhenHittable` except in
    /// `testAPressFailureIsRetriedOnlyOnceAndOnlyWhenExcused`.
    @MainActor
    func longPressNotification(_ text: String, press: @MainActor (XCUIElement) -> Void) {
        let failure = FirstPressFailure()
        let options = XCTExpectedFailure.Options()
        options.isStrict = false
        options.issueMatcher = { issue in
            guard let kind = PressFailure.classify(issue.compactDescription) else { return false }
            failure.record(kind)
            return true
        }
        continueAfterFailure = true
        XCTExpectFailure("the Notification moved or went between the query and the press", options: options) {
            press(notification(text))
        }
        continueAfterFailure = false
        switch failure.kind {
        case nil:
            return
        case .lostHitPoint:
            XCTContext.runActivity(named: "press retried once: lost hit point") { _ in }
        case .gone:
            XCTContext.runActivity(named: "press retried once: the Notification was gone") { _ in
                // Real time, bounded: a fresh query sees the Notification at
                // once when Notification Center still lists it.
                if !notification(text).waitForExistence(timeout: 10) {
                    openNotificationCenter()
                }
            }
        }
        press(notification(text))
    }

    /// #905, #944: the retry around the press, with a press that fails as
    /// XCTest reported it (no app launched). A lost hit point and a gone
    /// Notification (not listed, so Notification Center is swiped open again)
    /// are pressed once more; anything else is pressed once and fails.
    @MainActor
    func testAPressFailureIsRetriedOnlyOnceAndOnlyWhenExcused() {
        func presses(failingFirstWith failure: String) -> Int {
            var presses = 0
            longPressNotification("no such Notification") { _ in
                presses += 1
                if presses == 1 { record(XCTIssue(type: .assertionFailure, compactDescription: failure)) }
            }
            return presses
        }
        XCTAssertEqual(presses(failingFirstWith: "Failed to compute hit point for BannerNotification"), 2)
        XCTAssertEqual(presses(failingFirstWith: "Failed to get matching snapshot: No matches found for query"), 2)
        XCUIDevice.shared.press(.home)
        XCTExpectFailure("a press failure that is not excused fails the test") {
            XCTAssertEqual(presses(failingFirstWith: "Failed to synthesize event: Timed out"), 1)
        }
    }

    /// The first failure XCTest's issue matcher excused, read after the
    /// block it watched.
    final class FirstPressFailure: @unchecked Sendable {
        private let lock = NSLock()
        private var value: PressFailure?
        func record(_ kind: PressFailure) { lock.withLock { if value == nil { value = kind } } }
        var kind: PressFailure? { lock.withLock { value } }
    }

    /// Waits until `element` is hittable, bounded like `waitUntilExists`, then
    /// presses it for a second.
    @MainActor
    func pressWhenHittable(_ element: XCUIElement) {
        let hittable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: element)
        XCTAssertEqual(XCTWaiter().wait(for: [hittable], timeout: 24 * 60 * 60), .completed, "never hittable")
        element.press(forDuration: 1)
    }

    /// Notification Center: a swipe down from the top left of the screen
    /// (the top right opens Control Center).
    @MainActor
    func openNotificationCenter() {
        let springboard = Self.springboard
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.005))
        top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.7)))
    }

    /// 293.6: the app open, Acknowledge on the Milestone's Notification
    /// acknowledges that cook's Milestone at the API.
    @MainActor
    func testAcknowledgeMilestoneFromNotificationWithTheAppOpen() throws {
        let app = launchWithMilestoneNotification(Notified.cookID, Notified.milestoneID, in: 3)
        acknowledgeFromNotification()
        waitUntilExists(
            notification(Notified.stubAcknowledge(Notified.cookID, Notified.milestoneID, 200)),
            "the stub API's acknowledge of the notified cook's Milestone"
        )
        XCTAssertEqual(app.state, .runningForeground)
    }

    /// 293.5: the app swiped away, Acknowledge on the Milestone's Notification
    /// starts it in the background, which acknowledges that cook's Milestone
    /// at the API.
    ///
    /// #927: iOS runs the background-launched app at priority 4, and a busy
    /// host can starve it until RunningBoard kills it at 30 s (#915). On that
    /// failure alone (`StarvedLaunch`) the whole scenario runs once more, and
    /// the run records the activity `starved: retried once`, which the
    /// `ui-tests` job's summary counts (.github/scripts/ios-check-targets.sh).
    /// Any other failure fails at once. Two attempts need more than the test
    /// plan's 5 minutes, so this test alone is allowed 10.
    @MainActor
    func testAcknowledgeMilestoneFromNotificationWithTheAppSwipedAway() throws {
        executionTimeAllowance = 10 * 60
        if acknowledgeWithTheAppSwipedAway(retryIfStarved: true) == .starved {
            _ = acknowledgeWithTheAppSwipedAway(retryIfStarved: false)
        }
    }

    enum SwipedAwayAttempt { case acknowledged, starved, failed }

    /// One run of the swiped-away scenario. When the app's acknowledge never
    /// comes, it records why (the app's process, the MG884 steps the app
    /// mirrored) and returns `.starved` when that is starvation and
    /// `retryIfStarved`; otherwise it fails the test.
    @MainActor
    func acknowledgeWithTheAppSwipedAway(retryIfStarved: Bool) -> SwipedAwayAttempt {
        // Real time: the Notification must be delivered after the terminate
        // is done, and a terminate has taken 8 s on a simulator, so it is due
        // 30 s later.
        let app = launchWithMilestoneNotification(Notified.cookID, Notified.milestoneID, in: 30)
        // #903: Notification Center is opened over the app, before the
        // terminate. Opened after it, over the home screen or on the lock
        // screen, it is the cover sheet, where a long press on the delivered
        // Milestone only expanded its stack and a second press opened no
        // actions (runs D1, D2, E1 in #915). Kept open across the terminate,
        // the press shows Acknowledge (run E2).
        openNotificationCenter()
        app.terminate()
        // #903: from the press until the app has acknowledged, the test
        // waits on Darwin notifications only. Each element query snapshots
        // SpringBoard at a high priority, and iOS runs the background-
        // launched app at priority 4, so a polling test took the CPU the app
        // needed, and RunningBoard killed it when its 30 s ran out (S4 in #915).
        let acknowledged = XCTDarwinNotificationExpectation(notificationName: Notified.acknowledgedDarwinName)
        let trace = Notified.trace.map { (XCTDarwinNotificationExpectation(notificationName: $0.darwinName), $0.line) }
        acknowledgeInNotificationCenter()
        if XCTWaiter().wait(for: [acknowledged], timeout: Notified.acknowledgeWait) != .completed {
            // Each step's notification came during the wait, or never: 1 s
            // only lets the expectation see one already posted.
            let seen = trace.filter { XCTWaiter().wait(for: [$0.0], timeout: 1) == .completed }.map(\.1)
            let verdict = StarvedLaunch.classify(seen)
            let why = "no acknowledge \(Int(Notified.acknowledgeWait)) s after the press; "
                + "the app's process: \(Self.process(app.state)); MG884 steps it posted: \(seen); \(verdict)"
            if verdict == .starved && retryIfStarved {
                print("starved: retried once: \(why)")
                XCTContext.runActivity(named: "starved: retried once: \(why)") { _ in }
                return .starved
            }
            XCTFail(why)
            return .failed
        }
        waitUntilExists(
            notification(Notified.stubAcknowledge(Notified.cookID, Notified.milestoneID, 200)),
            "the stub API's acknowledge of the notified cook's Milestone"
        )
        XCTAssertNotEqual(app.state, .runningForeground, "Acknowledge opened the app")
        return .acknowledged
    }

    /// Whether the app's process still exists, for a failure's record.
    static func process(_ state: XCUIApplication.State) -> String {
        switch state {
        case .notRunning: "gone (killed)"
        case .runningBackgroundSuspended: "exists, suspended"
        case .runningBackground: "exists, in the background (stalled)"
        case .runningForeground: "exists, in the foreground"
        case .unknown: "unknown"
        @unknown default: "unknown (\(state.rawValue))"
        }
    }

    /// #293, #378: the cook has stopped; Acknowledge on the Milestone's
    /// Notification gets the API's 409, and the app says the cook has ended.
    @MainActor
    func testAcknowledgeMilestoneFromNotificationAfterTheCookStopped() throws {
        _ = launchWithMilestoneNotification(Stub.newestSeededCookID, "seeded-milestone-1", in: 3)
        acknowledgeFromNotification()
        waitUntilExists(
            notification(Notified.stubAcknowledge(Stub.newestSeededCookID, "seeded-milestone-1", 409)),
            "the stub API's acknowledge of the stopped cook's Milestone"
        )
        waitUntilDelivered(Notified.cookEnded, "the app's answer that the cook has ended")
    }

    /// Waits for a Notification containing `text`, as a banner or else in
    /// Notification Center. #905: the app's answer came right behind the stub's
    /// 409 banner and was never seen as a banner of its own in 5 minutes;
    /// Notification Center lists it either way. Real time, bounded: 10 s is
    /// longer than a banner shows, and the wait in Notification Center is
    /// bounded by the test plan's allowance. Home closes Notification Center,
    /// so the next test's launch starts from the home screen.
    @MainActor
    func waitUntilDelivered(_ text: String, _ what: String) {
        if notification(text).waitForExistence(timeout: 10) { return }
        openNotificationCenter()
        waitUntilExists(notification(text), "\(what), in Notification Center")
        XCUIDevice.shared.press(.home)
    }

    @MainActor
    func testNotConfiguredShowsNoSignIn() throws {
        let app = launchInTestMode(["MEATGEEK_UI_TEST_NOT_CONFIGURED": "1"])

        let heading = app.staticTexts[ID.notConfigured]
        waitUntilExists(heading, "the not-configured screen")
        XCTAssertEqual(heading.label, "Sign-in is not configured")
        XCTAssertFalse(app.buttons[ID.signIn].exists)
    }

    /// The built app's Info.plist: MSAL's redirect scheme, no Authenticator
    /// query schemes (the broker is off, HAR-171), and the config from
    /// Config/Dev.xcconfig with each `//` intact (xcconfig would read an
    /// unescaped one as a comment).
    func testBuiltInfoPlistHasSchemesAndConfig() throws {
        // Set by MeatGeek.xctestplan from the MeatGeek target's build settings:
        // $(BUILT_PRODUCTS_DIR)/$(INFOPLIST_PATH), the Info.plist in the build
        // products (on the Mac's disk, which the simulator can read).
        let path = try XCTUnwrap(
            ProcessInfo.processInfo.environment["MEATGEEK_APP_INFOPLIST"],
            "MEATGEEK_APP_INFOPLIST is not set: run through the MeatGeek scheme's test plan"
        )
        let plistURL = URL(filePath: path)
        let data = try Data(contentsOf: plistURL)
        let info = try XCTUnwrap(
            PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
            "\(plistURL.path) is not a dictionary"
        )

        let urlTypes = try XCTUnwrap(info["CFBundleURLTypes"] as? [[String: Any]])
        let schemes = urlTypes.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        XCTAssertEqual(schemes, ["msauth.com.meatgeek.ios", "meatgeek"])
        // The lock-screen activity (#271): Live Activities, updated often.
        XCTAssertEqual(info["NSSupportsLiveActivities"] as? Bool, true)
        XCTAssertEqual(info["NSSupportsLiveActivitiesFrequentUpdates"] as? Bool, true)
        XCTAssertNil(info["LSApplicationQueriesSchemes"], "MSAL needs msauthv2/msauthv3 only for the broker")

        let baseURL = try XCTUnwrap(info["MeatGeekAPIBaseURL"] as? String)
        XCTAssertEqual(baseURL, "https://meatgeek-v2-dev-func-259d4bf5b628.azurewebsites.net/api")
        XCTAssertEqual(URL(string: baseURL)?.host(), "meatgeek-v2-dev-func-259d4bf5b628.azurewebsites.net")
        XCTAssertEqual(
            info["MeatGeekAPIScope"] as? String,
            "api://348570b2-44e5-41a6-ad15-2a7032366130/access_as_user"
        )
        XCTAssertEqual(info["MeatGeekTenantID"] as? String, "7466b411-ac2e-49a0-b5d5-b1e866d26bac")
        // The client id, and that the whole config parses to ready, are checked
        // by BuiltAppConfigTests in MeatGeekKitTests through AppConfig.parse.
    }
}
