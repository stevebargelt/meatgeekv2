import XCTest

/// #882 (replaces owner checks 624.1, 624.2 and 624.3): a change made
/// elsewhere during an Active Cook shows the same on the open Cook screen,
/// with no pull to refresh and no reopening. "Elsewhere" is `LiveAPI`: the
/// calls the web app makes (`PUT /cooks/{cookId}/targets`,
/// `POST …/acknowledge`), as the same acceptance user, while the screen shows
/// the Cook. The proof's steps 5.1–5.3, between step 5 (a pushed Reading) and
/// step 6 (the background), while the runner's steady sender still sends a
/// Reading every 2 s: a Milestone below simdevice's Food Port 1 (150 °F, +0.5
/// °F a Reading) is reached on the next two Readings.
///
/// The screen is only ever swiped up from where it is, never down at its top
/// (that is pull to refresh); the step returns to the live panel at the end,
/// as step 6 expects. Each failure names its sub-step and what the screen said.
@MainActor
final class ElsewhereSteps {
    typealias ID = LiveProofUITests.ID

    /// The Milestone ids and values the steps send. Food Port 1 never
    /// reaches 300 or 305 °F in a run; it is above 100 °F from its first
    /// Reading.
    enum Value {
        static let cutID = "proof-cut"
        static let wrapID = "proof-wrap"
        static let restID = "proof-rest"
        /// 624.2: reached at once, acknowledged through the API.
        static let apiAckID = "proof-api-ack"
        static let apiAckTarget = 275.0
        /// 624.3: reached at once, acknowledged on the Cook screen.
        static let appAckID = "proof-app-ack"
        static let appAckTarget = 230.0
        static let reachedAt = 100.0
    }

    let proof: Proof
    let api: LiveAPI
    private var app: XCUIApplication { proof.app }
    /// Found by step 5.1.
    private var cookID = ""

    init(proof: Proof, api: LiveAPI) {
        self.proof = proof
        self.api = api
    }

    // MARK: Steps

    /// 624.1: a Cut set, then renamed with a Milestone added, through the API.
    func cutChanged() throws {
        let cook = try sub("5.1a. find the cook through the API") { try api.activeCook(on: proof.inputs.deviceID) }
        guard let id = cook["id"] as? String else { throw LiveFailure("5.1a. GET /cooks answered a cook with no id") }
        cookID = id
        let target = cook["smokerTarget"] as? Double
        try sub("5.1b. a Cut set through the API shows") {
            try api.putTargets(cookID, smokerTarget: target, cuts: [
                Self.cut(name: "Brisket", milestones: [Self.milestone(Value.wrapID, 300, "Wrap", smokerTarget: 275)]),
            ])
            try waitLabel(app.staticTexts[ID.cookCut(1)], "Food Port 1: Brisket · beef", "the Cut", bound: LiveBound.pushedRead)
            try waitLabel(app.staticTexts[ID.cookMilestone(Value.wrapID)], "300 °F · Wrap · smoker 275 °F", "its Milestone")
        }
        try sub("5.1c. the Cut renamed, with a Milestone added, through the API shows") {
            try api.putTargets(cookID, smokerTarget: target, cuts: [
                Self.cut(name: "Pork butt", milestones: [
                    Self.milestone(Value.wrapID, 300, "Wrap", smokerTarget: 275),
                    Self.milestone(Value.restID, 305, "Rest"),
                ]),
            ])
            try waitLabel(
                app.staticTexts[ID.cookCut(1)], "Food Port 1: Pork butt · beef", "the renamed Cut", bound: LiveBound.pushedRead
            )
            try waitLabel(app.staticTexts[ID.cookMilestone(Value.restID)], "305 °F · Rest", "the added Milestone")
            try waitLabel(app.staticTexts[ID.cookMilestone(Value.wrapID)], "300 °F · Wrap · smoker 275 °F", "the kept Milestone")
        }
        Live.screenshot(app, "2-elsewhere-1-cut-changed")
        proof.log("A Cut set, renamed and given a Milestone through the API showed on the cook screen, no refresh")
    }

    /// 624.2: a reached Milestone acknowledged through the API: the screen
    /// shows it Acknowledged and its Smoker Target applied.
    func acknowledgedElsewhere() throws {
        try sub("5.2a. a Milestone below Food Port 1, added through the API, shows Reached") {
            try addMilestone(Self.milestone(Value.apiAckID, Value.reachedAt, "Spritz", smokerTarget: Value.apiAckTarget))
            try waitLabel(
                app.staticTexts[ID.cookMilestoneState(Value.apiAckID)], "Reached", "the Milestone's state",
                bound: LiveBound.reachedElsewhere
            )
        }
        try sub("5.2b. acknowledged through the API, it shows Acknowledged and the Smoker Target \(Self.fahrenheit(Value.apiAckTarget))") {
            let cook = try api.acknowledge(cookID, milestone: Value.apiAckID)
            guard cook["smokerTarget"] as? Double == Value.apiAckTarget else {
                throw LiveFailure("the API's acknowledge answered smokerTarget \(String(describing: cook["smokerTarget"] ?? "none"))")
            }
            try waitLabel(
                app.staticTexts[ID.cookMilestoneState(Value.apiAckID)], "Acknowledged", "the Milestone's state",
                bound: LiveBound.pushedRead
            )
            try waitSmokerTarget(Value.apiAckTarget)
        }
        Live.screenshot(app, "2-elsewhere-2-acknowledged")
        proof.log("A Milestone acknowledged through the API showed Acknowledged, with its Smoker Target, no refresh")
    }

    /// 624.3: a Smoker Target applied on the screen (Acknowledge on a reached
    /// Milestone) survives a later Save cuts elsewhere, which sends the Cook's
    /// Smoker Target as it reads it then (apps/web/src/cooks/cook-cuts.tsx).
    func survivesSave() throws {
        let acknowledge = app.buttons[ID.cookAcknowledge(Value.appAckID)]
        try sub("5.3a. a Milestone below Food Port 1, added through the API, offers Acknowledge") {
            try addMilestone(Self.milestone(Value.appAckID, Value.reachedAt, "Wrap", smokerTarget: Value.appAckTarget))
            try waitShown(acknowledge, "Acknowledge on the reached Milestone", bound: LiveBound.reachedElsewhere)
        }
        try sub("5.3b. Acknowledge on the cook screen applies the Smoker Target \(Self.fahrenheit(Value.appAckTarget))") {
            // An element tap: XCTest scrolls it into view where it is now.
            acknowledge.tap()
            try waitLabel(app.staticTexts[ID.cookMilestoneState(Value.appAckID)], "Acknowledged", "the Milestone's state")
            try waitSmokerTarget(Value.appAckTarget)
        }
        try sub("5.3c. a later Save cuts through the API (the Cut renamed) keeps it") {
            let latest = try api.cook(cookID)
            var cuts = LiveAPI.cutInputs(of: latest)
            guard !cuts.isEmpty else { throw LiveFailure("GET /cooks/{cookId} answered no Cuts") }
            cuts[0]["name"] = "Pork shoulder"
            let saved = try api.putTargets(cookID, smokerTarget: latest["smokerTarget"] as? Double, cuts: cuts)
            guard saved["smokerTarget"] as? Double == Value.appAckTarget else {
                throw LiveFailure("the API's save answered smokerTarget \(String(describing: saved["smokerTarget"] ?? "none"))")
            }
            // The rename on screen: the screen has read the Cook after the save.
            try waitLabel(
                app.staticTexts[ID.cookCut(1)], "Food Port 1: Pork shoulder · beef", "the renamed Cut",
                bound: LiveBound.pushedRead
            )
            let shown = Live.label(app.staticTexts[ID.cookSmokerTarget])
            guard let shown, Self.smokerTargetLabels(Value.appAckTarget).contains(shown) else {
                throw LiveFailure(
                    "after the save, the Smoker target reads \(shown.map { "\"\($0)\"" } ?? "nothing"), "
                        + "not \(Self.fahrenheit(Value.appAckTarget))"
                )
            }
        }
        Live.screenshot(app, "2-elsewhere-3-target-kept")
        // Step 6 starts from the live panel at the top.
        let badge = app.staticTexts[ID.liveBadge]
        _ = LiveScroll.reveal(limit: 8, shows: { badge.exists }, swipe: { app.swipeDown() })
        proof.log("A Smoker Target applied on the cook screen survived a later save of the Cuts through the API")
    }

    // MARK: Helpers

    /// Runs `body`, prefixing a failure with `name` (the sub-step).
    private func sub<T>(_ name: String, _ body: () throws -> T) throws -> T {
        do {
            return try body()
        } catch {
            throw LiveFailure("\(name): \(error)")
        }
    }

    /// The Cook as it is now, with `milestone` added to its first Cut, saved
    /// through the API with the Smoker Target it has, as Save cuts does.
    private func addMilestone(_ milestone: [String: Any]) throws {
        let latest = try api.cook(cookID)
        var cuts = LiveAPI.cutInputs(of: latest)
        guard !cuts.isEmpty else { throw LiveFailure("GET /cooks/{cookId} answered no Cuts") }
        cuts[0]["milestones"] = (cuts[0]["milestones"] as? [[String: Any]] ?? []) + [milestone]
        try api.putTargets(cookID, smokerTarget: latest["smokerTarget"] as? Double, cuts: cuts)
    }

    /// A system alert over the app is answered and named (#461), as step 4 does.
    private func clearing() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if let alert = [springboard.alerts.firstMatch, app.alerts.firstMatch].first(where: { $0.exists }) {
            proof.logAlert(alert)
            _ = proof.answer(alert)
        }
    }

    /// Waits up to `bound` for `element`'s label to be one of `labels`,
    /// swiping up (never down) while it is not in the hierarchy: the Cuts and
    /// the details sit below the live panel and the chart in a lazy List.
    private func waitLabel(
        _ element: XCUIElement, _ labels: [String], _ what: String, bound: TimeInterval = LiveBound.app
    ) throws {
        let read = { Live.label(element) }
        let (found, swipes) = LiveScroll.find(
            by: Date().addingTimeInterval(bound), limit: 12, clearing: clearing,
            scroll: { !element.exists }, swipe: { self.app.swipeUp() }
        ) { read().flatMap { labels.contains($0) ? $0 : nil } }
        guard found != nil else {
            throw LiveFailure(
                "\(what) did not read \(labels.map { "\"\($0)\"" }.joined(separator: " or ")) within \(Int(bound)) s "
                    + "(it reads \(read().map { "\"\($0)\"" } ?? "nothing"), swiped up \(swipes) time(s))"
            )
        }
    }

    private func waitLabel(
        _ element: XCUIElement, _ label: String, _ what: String, bound: TimeInterval = LiveBound.app
    ) throws {
        try waitLabel(element, [label], what, bound: bound)
    }

    /// `waitLabel` for an element's presence.
    private func waitShown(_ element: XCUIElement, _ what: String, bound: TimeInterval) throws {
        let (found, swipes) = LiveScroll.find(
            by: Date().addingTimeInterval(bound), limit: 12, clearing: clearing,
            scroll: { !element.exists }, swipe: { self.app.swipeUp() }
        ) { element.exists ? true : nil }
        guard found != nil else {
            throw LiveFailure("\(what) did not show within \(Int(bound)) s (swiped up \(swipes) time(s))")
        }
    }

    /// The details' Smoker target reads `fahrenheit`, in the Device's unit.
    private func waitSmokerTarget(_ fahrenheit: Double) throws {
        try waitLabel(app.staticTexts[ID.cookSmokerTarget], Self.smokerTargetLabels(fahrenheit), "the Smoker target")
    }

    // MARK: Values

    /// The details' Smoker target row, as one label: "Smoker target, 275 °F",
    /// or in °C when the Device reads Celsius (every value here is a whole
    /// number of both).
    nonisolated static func smokerTargetLabels(_ value: Double) -> [String] {
        let celsius = ((value - 32) * 5 / 9).rounded()
        return ["Smoker target, \(fahrenheit(value))", "Smoker target, \(Int(celsius)) °C"]
    }

    nonisolated static func fahrenheit(_ value: Double) -> String { "\(Int(value)) °F" }

    /// A `CutInput` on Food Port 1.
    nonisolated static func cut(name: String, milestones: [[String: Any]]) -> [String: Any] {
        ["id": Value.cutID, "name": name, "meatType": "beef", "foodPort": 1, "milestones": milestones]
    }

    /// A `MilestoneInput`.
    nonisolated static func milestone(
        _ id: String, _ temperature: Double, _ action: String, smokerTarget: Double? = nil
    ) -> [String: Any] {
        var milestone: [String: Any] = ["id": id, "temperature": temperature, "action": action]
        if let smokerTarget { milestone["smokerTarget"] = smokerTarget }
        return milestone
    }
}
