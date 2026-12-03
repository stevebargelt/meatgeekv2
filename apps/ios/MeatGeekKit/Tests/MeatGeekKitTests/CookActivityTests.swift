import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// The lock-screen activity (#271): what it shows (`CookActivityPresenter`),
/// the link a tap opens (`CookLink`), and which activities the app starts,
/// updates and ends (`CookActivityTracker`, through `CooksModel`), over a
/// fake `LiveActivities` port, the fake hub and the stub API. Nothing here
/// waits in real time.

// MARK: - Fake port

@MainActor
final class FakeLiveActivities: LiveActivities {
    enum Call: Equatable {
        case start(cookID: String)
        case update(id: String)
        case end(id: String)
        case dismiss(id: String)
    }

    struct Refused: Error {}

    /// Live Activities off in Settings: every start throws.
    var refuses = false
    /// A build without the broadcast capability: a start with a channel throws.
    var refusesChannels = false
    /// What the system is already showing (e.g. from an earlier launch).
    var shown: [RunningCookActivity] = []
    private(set) var calls: [Call] = []
    var states: [String: CookActivityContentState] = [:]
    private(set) var attributes: [String: CookActivityAttributes] = [:]
    private var next = 0

    func running() -> [RunningCookActivity] { shown }

    /// The broadcast channel each started activity subscribed to (#250).
    private(set) var channels: [String: String?] = [:]

    func start(_ attributes: CookActivityAttributes, _ state: CookActivityContentState, channel: String?) throws -> String {
        calls.append(.start(cookID: attributes.cookId))
        if refuses { throw Refused() }
        if refusesChannels, channel != nil { throw Refused() }
        next += 1
        let id = "activity-\(next)"
        self.attributes[id] = attributes
        states[id] = state
        channels[id] = channel
        shown.append(.init(id: id, cookID: attributes.cookId))
        return id
    }

    func update(_ id: String, _ state: CookActivityContentState) {
        calls.append(.update(id: id))
        states[id] = state
    }

    func state(_ id: String) -> CookActivityContentState? { states[id] }

    func end(_ id: String, _ state: CookActivityContentState) {
        calls.append(.end(id: id))
        states[id] = state
        shown.removeAll { $0.id == id }
    }

    func dismiss(_ id: String) {
        calls.append(.dismiss(id: id))
        shown.removeAll { $0.id == id }
    }

    /// Push-to-start tokens: what `issueStartToken(_:)` yields. One stream,
    /// as the system has one; each read of `pushToStartTokens` counts.
    private let startTokens = AsyncStream<Data>.makeStream()
    private(set) var startTokenReads = 0
    var pushToStartTokens: AsyncStream<Data> {
        startTokenReads += 1
        return startTokens.stream
    }
    func issueStartToken(_ token: Data) { startTokens.continuation.yield(token) }

    /// Each activity's update tokens: what `issuePushToken(_:for:)` yields.
    /// `finishPushTokens(for:)` ends the stream, as the system adapter does
    /// for an activity it cannot list yet; the next read starts a new one.
    private var pushTokenStreams: [String: AsyncStream<Data>.Continuation] = [:]
    private(set) var pushTokenReads: [String] = []
    func pushTokens(_ id: String) -> AsyncStream<Data> {
        pushTokenReads.append(id)
        let made = AsyncStream<Data>.makeStream()
        pushTokenStreams[id] = made.continuation
        return made.stream
    }
    func issuePushToken(_ token: Data, for id: String) { pushTokenStreams[id]?.yield(token) }
    func finishPushTokens(for id: String) { pushTokenStreams.removeValue(forKey: id)?.finish() }
}

// MARK: - Presenter

@Suite("Lock-screen activity: what it shows")
struct CookActivityPresenterTests {
    static let attributes = CookActivityAttributes(
        cookId: "cook-1", cookName: "Brisket", startTime: "2026-11-22T12:00:00.000Z"
    )

    static func state(
        smoker: Double? = 224, food1: Double? = nil, food2: Double? = nil, food3: Double? = nil, food4: Double? = nil,
        targets: Components.Schemas.TargetTemperatures? = nil, unit: TemperatureUnit = .fahrenheit
    ) -> CookActivityContentState {
        CookActivityContentState(
            smokerTemp: smoker, food1Temp: food1, food2Temp: food2, food3Temp: food3, food4Temp: food4,
            targetTemps: targets, temperatureUnit: unit
        )
    }

    @Test("the cook's name, its start, the smoker against its target and each probe against its target")
    func full() {
        let shown = CookActivityPresenter.present(
            Self.attributes,
            Self.state(smoker: 224, food1: 187, food2: 150.4, targets: .init(grill: 225, probe1: 203))
        )
        #expect(shown.cookName == "Brisket")
        #expect(shown.startedAt == Date(timeIntervalSince1970: 1_795_348_800))
        #expect(shown.smoker == "224° / 225°")
        #expect(shown.probes == [.init(label: "Food 1", text: "187° → 203°"), .init(label: "Food 2", text: "150°")])
        #expect(shown.url == URL(string: "meatgeek://cook/cook-1"))
    }

    @Test("a probe with no reading is left out, even with a target")
    func probeWithoutReading() {
        let shown = CookActivityPresenter.present(
            Self.attributes, Self.state(food1: nil, food3: 160, targets: .init(probe1: 203, probe3: 195))
        )
        #expect(shown.probes == [.init(label: "Food 3", text: "160° → 195°")])
    }

    @Test("the smoker with no target is its reading; with no reading, a dash")
    func smokerWithoutTargetOrReading() {
        #expect(CookActivityPresenter.present(Self.attributes, Self.state(smoker: 224.6)).smoker == "225°")
        #expect(CookActivityPresenter.present(Self.attributes, Self.state(smoker: nil, targets: .init(grill: 225))).smoker == "— / 225°")
    }

    @Test("#371: the smoker shows its Smoker Range after its target, in the device's unit; the island keeps reading and target")
    func smokerRange() {
        var state = Self.state(smoker: 224, targets: .init(grill: 225))
        state.smokerRange = 25
        let shown = CookActivityPresenter.present(Self.attributes, state)
        #expect(shown.smoker == "224° / 225° ±25°")
        #expect(shown.island == .init(label: "Smoker", shortLabel: "Smoker", text: "224° / 225°"))
        #expect(shown.islandTrailing == "224° / 225°")

        // A difference: 25 °F is 13.9 °C, with no 32° offset; one decimal,
        // as the cook screen shows it.
        state.temperatureUnit = .celsius
        #expect(CookActivityPresenter.present(Self.attributes, state).smoker == "107° / 107° ±13.9°")
        var cook = CookFixtures.cook("c", status: .active)
        cook.smokerRange = 25
        #expect(SmokerText.range(cook, unit: .celsius) == "± 13.9 °C")

        // A range above 0 never reads "±0°".
        state.smokerRange = 0.4
        state.temperatureUnit = .fahrenheit
        #expect(CookActivityPresenter.present(Self.attributes, state).smoker == "224° / 225° ±0.4°")
        state.smokerRange = 0.36
        state.temperatureUnit = .celsius
        #expect(CookActivityPresenter.present(Self.attributes, state).smoker == "107° / 107° ±0.2°")

        // No range with no target; no range sent, none shown.
        var untargeted = Self.state(smoker: 224)
        untargeted.smokerRange = 25
        #expect(CookActivityPresenter.present(Self.attributes, untargeted).smoker == "224°")
        #expect(CookActivityPresenter.present(Self.attributes, Self.state(smoker: 224, targets: .init(grill: 225))).smoker == "224° / 225°")
    }

    @Test("temperatures are in the device's unit")
    func celsius() {
        let shown = CookActivityPresenter.present(
            Self.attributes,
            Self.state(smoker: 224, food1: 187, targets: .init(grill: 225, probe1: 203), unit: .celsius)
        )
        #expect(shown.smoker == "107° / 107°")
        #expect(shown.probes == [.init(label: "Food 1", text: "86° → 95°")])
        #expect(CookActivityPresenter.degrees(32, unit: .celsius) == "0°")
        #expect(CookActivityPresenter.degrees(31.5, unit: .celsius) == "0°")
    }

    @Test("a cook's attributes and content hold its id, name, start, Smoker Target and Range, next pending Milestone and Cut name per port, reading and unit")
    func fromCook() throws {
        var cook = CookFixtures.cook("cook-1", status: .active, name: "Brisket", started: fixedNow)
        cook.smokerTarget = 225
        cook.smokerRange = 15
        cook.cuts = [CookFixtures.cut(._2, milestones: [(203, .pending, nil), (165, .pending, nil)])]
        let attributes = CookActivityPresenter.attributes(for: cook)
        #expect(attributes == .init(cookId: "cook-1", cookName: "Brisket", startTime: "2026-11-22T18:00:00.000Z"))

        let empty = CookActivityPresenter.content(for: cook, reading: nil, unit: .celsius, now: fixedNow)
        #expect(empty == .init(
            targetTemps: .init(grill: 225, probe2: 165), smokerRange: 15, temperatureUnit: .celsius,
            cutNames: .init(probe2: "Brisket"), updatedAt: "2026-11-22T18:00:00.000Z"
        ))

        let reading = LiveReading(LiveFixtures.temperature(at: 5, smoker: 224, food1: 150, food2: 180))
        let state = CookActivityPresenter.content(for: cook, reading: reading, unit: .fahrenheit, now: fixedNow)
        #expect(state.smokerTemp == 224)
        #expect(state.food1Temp == 150)
        #expect(state.food2Temp == 180)
        #expect(state.readingTime == LiveFixtures.iso(5))
        #expect(state.temperatureUnit == .fahrenheit)
        #expect(state.ended == nil)

        // #371: the range goes only with a Smoker Target, as the server sends it.
        cook.smokerTarget = nil
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).smokerRange == nil)
    }

    @Test("#296: the cook's open Alarm goes into the content as the server sends it; a cleared one, or a stopped cook's, does not")
    func alarmFromCook() {
        var cook = CookFixtures.cook("cook-1", status: .active, name: "Brisket", started: fixedNow)
        cook.smokerTarget = 300
        let raised = Components.Schemas.Alarm(
            id: "smokerOutOfRange:x", kind: .smokerOutOfRange, raisedAt: fixedNow, temperature: 350
        )
        cook.alarms = [raised]
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == .init(
            kind: .smokerOutOfRange, raisedAt: "2026-11-22T18:00:00.000Z", temperature: 350
        ))

        var acknowledged = raised
        acknowledged.acknowledgedAt = fixedNow.addingTimeInterval(30)
        cook.alarms = [acknowledged]
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == .init(
            kind: .smokerOutOfRange, raisedAt: "2026-11-22T18:00:00.000Z", temperature: 350,
            acknowledgedAt: "2026-11-22T18:00:30.000Z"
        ))

        var cleared = raised
        cleared.clearedAt = fixedNow.addingTimeInterval(60)
        cook.alarms = [cleared]
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == nil)

        // #298: only a Smoker out of Range Alarm goes on the lock screen.
        let lost = Components.Schemas.Alarm(
            id: "foodProbeLost:2", kind: .foodProbeLost, raisedAt: fixedNow, foodPort: ._2, cutId: "cut-1"
        )
        cook.alarms = [lost]
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == nil)
        cook.alarms = [lost, raised]
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == .init(
            kind: .smokerOutOfRange, raisedAt: "2026-11-22T18:00:00.000Z", temperature: 350
        ))

        cook.alarms = [raised]
        cook.status = .completed
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).alarm == nil)
    }

    @Test("a Cut's newest reached Milestone goes into the content with its time, as its target when none is pending; an acknowledged one does not; a stopped cook is ended")
    func reachedAndEndedFromCook() {
        var cook = CookFixtures.cook("cook-1", status: .active, name: "Brisket", started: fixedNow)
        cook.smokerTarget = 225
        cook.cuts = [
            CookFixtures.cut(._1, milestones: [
                (160, .reached, fixedNow), (203, .reached, fixedNow.addingTimeInterval(60)),
            ]),
            CookFixtures.cut(._3, id: "cut-3", milestones: [(165, .pending, nil)]),
        ]
        let state = CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow)
        #expect(state.targetsReached == .init(probe1: "2026-11-22T18:01:00.000Z"))
        #expect(state.targetTemps == .init(grill: 225, probe1: 203, probe3: 165))

        cook.cuts = [CookFixtures.cut(._1, milestones: [(203, .acknowledged, fixedNow)])]
        let acknowledged = CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow)
        #expect(acknowledged.targetsReached == nil)
        #expect(acknowledged.targetTemps == .init(grill: 225))

        cook.status = .completed
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).ended == true)
        #expect(CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow).endedAt == nil)
        cook.endTime = fixedNow.addingTimeInterval(-3600)
        let ended = CookActivityPresenter.content(for: cook, reading: nil, unit: .fahrenheit, now: fixedNow)
        #expect(ended.endedAt == "2026-11-22T17:00:00.000Z")
        #expect(CookActivityPresenter.gone(shown: nil, now: fixedNow) == .init(
            temperatureUnit: .fahrenheit, updatedAt: "2026-11-22T18:00:00.000Z", ended: true
        ))
    }

    @Test("an activity ended with no reading of its own keeps the temperatures it shows; a gone cook's keeps all it shows")
    func endingKeepsLastTemperatures() {
        let shown = CookActivityContentState(
            smokerTemp: 224, food1Temp: 204, targetTemps: .init(probe1: 203), temperatureUnit: .celsius,
            readingTime: "2026-11-22T17:59:00.000Z", updatedAt: "2026-11-22T17:59:00.000Z"
        )
        let end = CookActivityContentState(
            targetTemps: .init(probe1: 203), temperatureUnit: .celsius, updatedAt: "2026-11-22T18:00:00.000Z", ended: true
        )
        let kept = CookActivityPresenter.ending(end, shown: shown)
        #expect(kept.smokerTemp == 224)
        #expect(kept.food1Temp == 204)
        #expect(kept.readingTime == "2026-11-22T17:59:00.000Z")
        #expect(kept.updatedAt == "2026-11-22T18:00:00.000Z")
        #expect(kept.ended == true)
        #expect(CookActivityPresenter.ending(end, shown: nil) == end)

        // An end with its own reading keeps it.
        var withReading = end
        withReading.smokerTemp = 230
        #expect(CookActivityPresenter.ending(withReading, shown: shown) == withReading)

        let gone = CookActivityPresenter.gone(shown: shown, now: fixedNow)
        #expect(gone.smokerTemp == 224)
        #expect(gone.food1Temp == 204)
        #expect(gone.targetTemps == .init(probe1: 203))
        #expect(gone.temperatureUnit == .celsius)
        #expect(gone.ended == true)
        #expect(gone.updatedAt == "2026-11-22T18:00:00.000Z")
    }
}

// MARK: - Reached, the Dynamic Island, stale and ended (#272)

@Suite("Lock-screen activity: reached marks, the Dynamic Island, stale and ended")
struct CookActivityStatesTests {
    static let attributes = CookActivityPresenterTests.attributes
    static let utc = TimeZone(identifier: "UTC")!
    static let enUS = Locale(identifier: "en_US")

    /// 18:00:00 UTC on the test day, plus `seconds`.
    static func iso(_ seconds: TimeInterval) -> String {
        (try? APIDateTranscoder().encode(fixedNow.addingTimeInterval(seconds))) ?? ""
    }

    static func state(
        smoker: Double? = 224, food1: Double? = nil, food2: Double? = nil, food3: Double? = nil, food4: Double? = nil,
        targets: Components.Schemas.TargetTemperatures? = nil,
        reached: Components.Schemas.CookActivityTargetsReached? = nil,
        updatedAt: String? = iso(0), ended: Bool? = nil, unit: TemperatureUnit = .fahrenheit
    ) -> CookActivityContentState {
        CookActivityContentState(
            smokerTemp: smoker, food1Temp: food1, food2Temp: food2, food3Temp: food3, food4Temp: food4,
            targetTemps: targets, temperatureUnit: unit, targetsReached: reached, updatedAt: updatedAt, ended: ended
        )
    }

    static func present(_ state: CookActivityContentState, isStale: Bool = false) -> CookActivityPresentation {
        CookActivityPresenter.present(attributes, state, isStale: isStale, locale: enUS, timeZone: utc)
    }

    @Test("a reached probe shows its reading, its target, the mark and the local time it was reached")
    func reachedMark() {
        let shown = Self.present(Self.state(
            food1: 204, food2: 150, targets: .init(probe1: 203, probe2: 165), reached: .init(probe1: Self.iso(42 * 60))
        ))
        #expect(shown.probes == [
            .init(label: "Food 1", text: "204° · 203° ✓ 6:42\u{202F}PM"),
            .init(label: "Food 2", text: "150° → 165°"),
        ])
        let tokyo = CookActivityPresenter.present(
            Self.attributes,
            Self.state(food1: 204, targets: .init(probe1: 203), reached: .init(probe1: Self.iso(42 * 60))),
            locale: Self.enUS, timeZone: TimeZone(identifier: "Asia/Tokyo")!
        )
        #expect(tokyo.probes.first?.text == "204° · 203° ✓ 3:42\u{202F}AM")
    }

    @Test("#380: a probe is labelled with its Cut's name, \"Food N\" with none or a blank one; the compact island keeps \"F1\"")
    func cutNames() {
        var state = Self.state(food1: 187, food2: 150, food3: 120, targets: .init(probe1: 203))
        state.cutNames = .init(probe1: "Brisket point", probe2: "  ", probe3: "Brisket point")
        let shown = Self.present(state)
        #expect(shown.probes == [
            .init(label: "Brisket point", text: "187° → 203°", id: "Food 1"),
            .init(label: "Food 2", text: "150°"),
            .init(label: "Brisket point", text: "120°", id: "Food 3"),
        ])
        #expect(Set(shown.probes.map(\.id)).count == 3)
        #expect(shown.island == .init(label: "Brisket point", shortLabel: "F1", text: "187° → 203°"))
    }

    @Test("#380: the content state decodes only its own fields, so an older build drops a push with a field added after it")
    func decodesOnlyKnownFields() throws {
        let known = Data(#"{"temperatureUnit":"fahrenheit","cutNames":{"probe1":"Brisket point"}}"#.utf8)
        let state = try JSONDecoder().decode(Components.Schemas.CookActivityContentState.self, from: known)
        #expect(state.cutNames == .init(probe1: "Brisket point"))

        // What a build from before #380 sees in `cutNames`: a field it was not built with.
        let added = Data(#"{"temperatureUnit":"fahrenheit","addedLater":{"probe1":"Brisket point"}}"#.utf8)
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(Components.Schemas.CookActivityContentState.self, from: added)
        }
    }

    @Test("#296: an open Alarm shows at the top in the device's unit, \"Acknowledged\" once it is; none once the cook has ended")
    func alarm() {
        var state = Self.state(smoker: 350, targets: .init(grill: 300))
        #expect(Self.present(state).alarm == nil)

        state.alarm = .init(kind: .smokerOutOfRange, raisedAt: Self.iso(0), temperature: 350)
        let open = CookActivityPresentation.Alarm(text: "Smoker out of Range at 350° (target 300°)", acknowledged: false)
        #expect(Self.present(state).alarm == open)
        #expect(Self.present(state, isStale: true).alarm == open)

        // #298: the server puts only a Smoker out of Range Alarm here; any other kind is not shown.
        var other = state
        other.alarm = .init(kind: .foodProbeLost, raisedAt: Self.iso(0), temperature: 0)
        #expect(Self.present(other).alarm == nil)

        state.alarm?.acknowledgedAt = Self.iso(30)
        #expect(Self.present(state).alarm == .init(text: "Smoker out of Range at 350° (target 300°) · Acknowledged", acknowledged: true))

        state.temperatureUnit = .celsius
        #expect(Self.present(state).alarm?.text == "Smoker out of Range at 177° (target 149°) · Acknowledged")

        var untargeted = Self.state(smoker: 350)
        untargeted.alarm = .init(kind: .smokerOutOfRange, raisedAt: Self.iso(0), temperature: 350)
        #expect(Self.present(untargeted).alarm?.text == "Smoker out of Range at 350°")

        state.ended = true
        #expect(Self.present(state).alarm == nil)
        state.ended = nil
        state.replaced = true
        #expect(Self.present(state).alarm == nil)
    }

    @Test("#296: a content state with an Alarm decodes")
    func decodesAlarm() throws {
        let json = Data(#"{"temperatureUnit":"fahrenheit","alarm":{"kind":"smokerOutOfRange","raisedAt":"2026-11-22T18:00:00.000Z","temperature":350}}"#.utf8)
        let state = try JSONDecoder().decode(Components.Schemas.CookActivityContentState.self, from: json)
        #expect(state.alarm == .init(kind: .smokerOutOfRange, raisedAt: "2026-11-22T18:00:00.000Z", temperature: 350))
    }

    @Test("a probe that re-armed (no longer reached) loses the mark; a reached probe with no target shows none")
    func reArmed() {
        #expect(Self.present(Self.state(food1: 185, targets: .init(probe1: 203))).probes.first?.text == "185° → 203°")
        #expect(Self.present(Self.state(food1: 204, reached: .init(probe1: Self.iso(0)))).probes.first?.text == "204°")
    }

    @Test("the smoker never shows a mark, even reached")
    func smokerNoMark() {
        let shown = Self.present(Self.state(smoker: 226, targets: .init(grill: 225)))
        #expect(shown.smoker == "226° / 225°")
    }

    @Test("the Dynamic Island shows the probe closest to a target it has not reached")
    func islandClosest() {
        let shown = Self.present(Self.state(
            food1: 204, food2: 150, food3: 190, food4: 100,
            targets: .init(grill: 225, probe1: 203, probe2: 165, probe3: 203),
            reached: .init(probe1: Self.iso(0))
        ))
        #expect(shown.island == .init(label: "Food 3", shortLabel: "F3", text: "190° → 203°"))
    }

    @Test("a probe at its target but not yet reached is the closest; a tie goes to the lower probe")
    func islandAtTargetAndTie() {
        let at = Self.present(Self.state(food1: 190, food2: 204, targets: .init(probe1: 203, probe2: 203)))
        #expect(at.island.label == "Food 2")
        let tie = Self.present(Self.state(food1: 193, food2: 213, targets: .init(probe1: 203, probe2: 203)))
        #expect(tie.island.label == "Food 1")
    }

    @Test("with every probe's target reached, the most recently reached one, with the mark and no time")
    func islandAllReached() {
        let shown = Self.present(Self.state(
            food1: 204, food2: 170, food3: 120,
            targets: .init(probe1: 203, probe2: 165),
            reached: .init(probe1: Self.iso(60), probe2: Self.iso(600))
        ))
        #expect(shown.island == .init(label: "Food 2", shortLabel: "F2", text: "170° ✓"))
    }

    @Test("with no targets, or targets only on probes with no reading, the smoker")
    func islandSmoker() {
        #expect(Self.present(Self.state(food1: 150)).island == .init(label: "Smoker", shortLabel: "Smoker", text: "224°"))
        let unplugged = Self.present(Self.state(food2: 150, targets: .init(grill: 225, probe1: 203)))
        #expect(unplugged.island == .init(label: "Smoker", shortLabel: "Smoker", text: "224° / 225°"))
    }

    @Test("the island is in the device's unit")
    func islandCelsius() {
        let shown = Self.present(Self.state(food1: 187, targets: .init(probe1: 203), unit: .celsius))
        #expect(shown.island.text == "86° → 95°")
    }

    @Test("an update goes stale three minutes after it was sent, and an ended one never does")
    func staleDate() {
        #expect(CookActivityPresenter.staleDate(for: Self.state()) == fixedNow.addingTimeInterval(180))
        #expect(CookActivityPresenter.staleDate(for: Self.state(updatedAt: nil)) == nil)
        #expect(CookActivityPresenter.staleDate(for: Self.state(ended: true)) == nil)
    }

    @Test("stale, it shows \"as of\" the time of the last update, and says nothing about the device")
    func stale() {
        let current = Self.present(Self.state(updatedAt: Self.iso(42 * 60)))
        #expect(current.status == .current)
        #expect(current.status.note == nil)
        #expect(current.startedAt != nil)

        let stale = Self.present(Self.state(food1: 187, updatedAt: Self.iso(42 * 60)), isStale: true)
        #expect(stale.status == .stale(asOf: "6:42\u{202F}PM"))
        #expect(stale.status.note == "as of 6:42\u{202F}PM")
        #expect(stale.smoker == "224°")
        #expect(stale.probes == [.init(label: "Food 1", text: "187°")])
    }

    @Test("an activity the server replaced past 8 hours says \"Open MeatGeek to resume\" and stops ticking")
    func replaced() {
        var state = Self.state(food1: 204, targets: .init(probe1: 203), updatedAt: Self.iso(60), ended: nil)
        state.replaced = true
        let shown = Self.present(state, isStale: true)
        #expect(shown.status == .replaced)
        #expect(shown.status.note == "Open MeatGeek to resume")
        #expect(shown.startedAt == nil)
        #expect(shown.islandTrailing == "Resume")
    }

    @Test("an ended cook shows \"Cook ended\" with its last temperatures, stops ticking, and leaves 15 minutes later")
    func ended() {
        let state = Self.state(food1: 204, targets: .init(probe1: 203), updatedAt: Self.iso(60), ended: true)
        let shown = Self.present(state, isStale: true)
        #expect(shown.status == .ended)
        #expect(shown.status.note == "Cook ended")
        #expect(shown.startedAt == nil)
        #expect(shown.smoker == "224°")
        #expect(shown.probes == [.init(label: "Food 1", text: "204° → 203°")])
        #expect(CookActivityPresenter.dismissalDate(for: state) == fixedNow.addingTimeInterval(60 + 15 * 60))
        #expect(CookActivityPresenter.dismissalDate(for: Self.state(updatedAt: nil, ended: true)) == nil)

        // Ended long after the cook stopped: 15 minutes after the stop.
        var late = state
        late.endedAt = Self.iso(-3600)
        #expect(CookActivityPresenter.dismissalDate(for: late) == fixedNow.addingTimeInterval(-3600 + 15 * 60))
    }

    @Test("the compact island shows the island's text, \"as of\" when stale, \"Ended\" once ended; the minimal one the reading alone")
    func islandCompactAndMinimal() {
        let targets = Components.Schemas.TargetTemperatures(grill: 225, probe1: 203)
        let current = Self.present(Self.state(food1: 187, targets: targets, updatedAt: Self.iso(42 * 60)))
        #expect(current.islandTrailing == "187° → 203°")
        #expect(current.islandMinimal == "187°")

        let stale = Self.present(Self.state(food1: 187, targets: targets, updatedAt: Self.iso(42 * 60)), isStale: true)
        #expect(stale.islandTrailing == "as of 6:42\u{202F}PM")
        #expect(stale.islandMinimal == "187°")

        let ended = Self.present(Self.state(food1: 204, targets: targets, ended: true))
        #expect(ended.islandTrailing == "Ended")
        #expect(ended.islandMinimal == "Ended")

        let smoker = Self.present(Self.state(targets: .init(grill: 225)))
        #expect(smoker.islandTrailing == "224° / 225°")
        #expect(smoker.islandMinimal == "224°")
    }
}

// MARK: - Link

@Suite("Lock-screen activity: the link a tap opens")
struct CookLinkTests {
    @Test("meatgeek://cook/<id> opens that cook; any other URL opens none")
    func roundTrip() throws {
        let url = CookLink.url(cookID: "3f2b0c1e-9a4d-4b7e-8c1f-2d3e4f5a6b7c")
        #expect(url.absoluteString == "meatgeek://cook/3f2b0c1e-9a4d-4b7e-8c1f-2d3e4f5a6b7c")
        #expect(CookLink.cookID(from: url) == "3f2b0c1e-9a4d-4b7e-8c1f-2d3e4f5a6b7c")
        #expect(CookLink.cookID(from: try #require(URL(string: "meatgeek://cook/"))) == nil)
        #expect(CookLink.cookID(from: try #require(URL(string: "meatgeek://device/box"))) == nil)
        #expect(CookLink.cookID(from: try #require(URL(string: "msauth.com.meatgeek.ios://auth"))) == nil)
    }
}

// MARK: - Tracker

/// A cooks model whose devices are box (fahrenheit) and kettle, with the
/// activity port faked and the activities' own connection on fake hubs.
@MainActor
final class ActivityHarness {
    let port = FakeLiveActivities()
    let hubs = FakeHubs()
    let clock = VirtualClock()
    let negotiations = Box(0)
    /// What `GET /cooks/{id}` answers: the cook, a 404 when nil, or a 500
    /// while `apiFails` is set.
    let apiCook = Box<Cook?>(nil)
    let apiFails = Box(false)
    /// When set, `GET /cooks/{id}` waits at it before answering.
    let readGate = Box<Gate?>(nil)
    /// How many times `GET /cooks/{id}` was called.
    let reads = Box(0)
    /// #251: what `GET /cooks?status=active` answers (the running cooks).
    let running = Box<[Cook]>([])
    private(set) var session: SessionModel!
    private(set) var cooks: CooksModel!

    func open(withLive: Bool = true, boxUnit: TemperatureUnit? = nil) async {
        var api = CookFixtures.api()
        let negotiations = self.negotiations
        api.negotiateHandler = { _ in
            negotiations.value += 1
            return .ok(.init(body: .json(LiveFixtures.info(negotiations.value))))
        }
        let apiCook = self.apiCook, apiFails = self.apiFails, reads = self.reads, readGate = self.readGate
        api.getCookHandler = { _ in
            reads.value += 1
            await readGate.value?.pass()
            if apiFails.value {
                return .internalServerError(.init(body: .json(CookFixtures.error(.internalServerError, "Down"))))
            }
            guard let cook = apiCook.value else {
                return .notFound(.init(body: .json(CookFixtures.error(.notFound, "Cook not found"))))
            }
            return .ok(.init(body: .json(cook)))
        }
        let running = self.running
        let list = api.listCooksHandler
        api.listCooksHandler = { input in
            if input.query.status == .active && input.query.limit == 100 {
                return .ok(.init(body: .json(.init(cooks: running.value, limit: 100, hasMore: false))))
            }
            return try await list(input)
        }
        if let boxUnit {
            var box = DeviceFixtures.box
            box.configuration = .init(temperatureUnit: boxUnit)
            let devices = [box, DeviceFixtures.kettle]
            api.getDevicesHandler = { _ in .ok(.init(body: .json(.init(devices: devices)))) }
        }
        session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { fixedNow })
        await devices.start()
        cooks = CooksModel(
            devices: devices, now: { fixedNow }, activities: port,
            activityLive: withLive ? LiveServices(createHub: hubs.factory, sleep: clock.sleep, metrics: NoAppMetrics()) : nil
        )
    }

    var tracker: CookActivityTracker { cooks.activities! }

    func connected() async {
        await until("the activities' hub started") { hubs.latest?.starts == 1 }
        await Task.yield()
    }
}

@Suite("Lock-screen activity: started, updated and ended with the cook")
@MainActor
struct CookActivityTrackerTests {
    static func active(_ id: String = "cook-1", device: String = DeviceFixtures.box.id) -> Cook {
        var cook = CookFixtures.cook(id, device: device, status: .active, name: "Brisket", started: fixedNow)
        cook.smokerTarget = 225
        cook.cuts = [CookFixtures.cut(._1)]
        return cook
    }

    static func stopped(_ cook: Cook) -> Cook {
        var stopped = cook
        stopped.status = .completed
        stopped.endTime = fixedNow.addingTimeInterval(3600)
        return stopped
    }

    @Test("#250: a cook with a broadcast channel starts its activity subscribed to it; one without, a local activity")
    func subscribesToCookChannel() async throws {
        let h = ActivityHarness()
        await h.open()
        var withChannel = Self.active()
        withChannel.liveActivityChannelId = "channel-abc"
        h.cooks.apply(withChannel)

        #expect(h.port.channels["activity-1"] == .some("channel-abc"))

        let local = ActivityHarness()
        await local.open()
        local.cooks.apply(Self.active())
        #expect(local.port.channels["activity-1"] == .some(nil))
    }

    @Test("#250: a cook whose channel the system refuses still gets a local activity")
    func refusedChannelFallsBackToLocal() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.refusesChannels = true
        var withChannel = Self.active()
        withChannel.liveActivityChannelId = "channel-abc"
        h.cooks.apply(withChannel)

        #expect(h.port.channels["activity-1"] == .some(nil))
        #expect(h.tracker.trackedCookIDs == [withChannel.id])
    }

    @Test("starting a cook starts its activity with the cook's name, start and targets")
    func startsWithCook() async throws {
        let h = ActivityHarness()
        await h.open()
        h.cooks.apply(Self.active())

        #expect(h.port.calls == [.start(cookID: "cook-1")])
        let attributes = try #require(h.port.attributes["activity-1"])
        #expect(attributes.cookName == "Brisket")
        let shown = CookActivityPresenter.present(attributes, try #require(h.port.states["activity-1"]))
        #expect(shown.smoker == "— / 225°")
        #expect(shown.probes.isEmpty)
        #expect(h.tracker.trackedCookIDs == ["cook-1"])
    }

    @Test("each new reading from the cook's device updates it; other devices' do not")
    func updatesWithReadings() async throws {
        let h = ActivityHarness()
        await h.open()
        h.cooks.apply(Self.active())
        await h.connected()
        let hub = try #require(h.hubs.latest)

        hub.emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 224, food1: 187))
        var shown = CookActivityPresenter.present(try #require(h.port.attributes["activity-1"]), try #require(h.port.states["activity-1"]))
        #expect(shown.smoker == "224° / 225°")
        #expect(shown.probes == [.init(label: "Brisket", text: "187° → 203°", id: "Food 1")])

        hub.emit(LiveFixtures.temperature(device: DeviceFixtures.kettle.id, at: 10, smoker: 300, food1: 100))
        hub.emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 1, smoker: 200, food1: 100))
        shown = CookActivityPresenter.present(try #require(h.port.attributes["activity-1"]), try #require(h.port.states["activity-1"]))
        #expect(shown.smoker == "224° / 225°")

        hub.emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 10, smoker: 226, food1: 190))
        shown = CookActivityPresenter.present(try #require(h.port.attributes["activity-1"]), try #require(h.port.states["activity-1"]))
        #expect(shown.smoker == "226° / 225°")
        #expect(h.port.calls == [.start(cookID: "cook-1"), .update(id: "activity-1"), .update(id: "activity-1")])
    }

    @Test("readings are in the device's unit")
    func deviceUnit() async throws {
        let h = ActivityHarness()
        await h.open(boxUnit: .celsius)
        h.cooks.apply(Self.active())
        await h.connected()
        try #require(h.hubs.latest).emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 212, food1: 167))
        let shown = CookActivityPresenter.present(try #require(h.port.attributes["activity-1"]), try #require(h.port.states["activity-1"]))
        #expect(shown.smoker == "100° / 107°")
        #expect(shown.probes == [.init(label: "Brisket", text: "75° → 95°", id: "Food 1")])
    }

    @Test("stopping the cook ends its activity with the last reading, and the connection closes")
    func endsWithCook() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.cooks.apply(cook)
        await h.connected()
        let hub = try #require(h.hubs.latest)
        hub.emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 224, food1: 187))

        h.cooks.apply(Self.stopped(cook))
        #expect(h.port.calls.last == .end(id: "activity-1"))
        #expect(h.port.states["activity-1"]?.smokerTemp == 224)
        #expect(h.tracker.trackedCookIDs.isEmpty)
        #expect(!h.tracker.isConnected)
        #expect(hub.stops == 1)
    }

    @Test("cook_stopped on the activities' connection ends the activity and the cook in the list")
    func cookStoppedMessage() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.cooks.apply(cook)
        await h.connected()
        try #require(h.hubs.latest).emit(LiveFixtures.cookStopped(Self.stopped(cook)))

        #expect(h.port.calls.last == .end(id: "activity-1"))
        #expect(h.cooks.devices.activeCook(for: DeviceFixtures.box) == nil)
    }

    @Test("a changed target updates the activity; the same cook again starts no second one")
    func targetsChanged() async throws {
        let h = ActivityHarness()
        await h.open()
        var cook = Self.active()
        h.cooks.apply(cook)
        cook.smokerTarget = 250
        cook.cuts = nil
        h.cooks.apply(cook)

        #expect(h.port.calls == [.start(cookID: "cook-1"), .update(id: "activity-1")])
        #expect(h.port.states["activity-1"]?.targetTemps == .init(grill: 250))
    }

    @Test("each update carries its send time; stopping the cook ends it as \"Cook ended\" (#272)")
    func endedState() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.cooks.apply(cook)
        let started = try #require(h.port.states["activity-1"])
        #expect(started.updatedAt == "2026-11-22T18:00:00.000Z")
        #expect(started.ended == nil)

        h.cooks.apply(Self.stopped(cook))
        let ended = try #require(h.port.states["activity-1"])
        #expect(ended.ended == true)
        let shown = CookActivityPresenter.present(try #require(h.port.attributes["activity-1"]), ended)
        #expect(shown.status.note == "Cook ended")
    }

    @Test("the cook as re-read gives the activity its reached probes; an unchanged one, or an untracked cook, sends nothing")
    func cookRead() async throws {
        let h = ActivityHarness()
        await h.open(withLive: false)
        var cook = Self.active()
        h.tracker.cookRead(cook)
        #expect(h.port.calls.isEmpty)

        h.cooks.apply(cook)
        h.tracker.cookRead(cook)
        #expect(h.port.calls == [.start(cookID: "cook-1")])

        cook.cuts = [CookFixtures.cut(._1, milestones: [(203, .reached, fixedNow.addingTimeInterval(60))])]
        h.tracker.cookRead(cook)
        #expect(h.port.calls.last == .update(id: "activity-1"))
        #expect(h.port.states["activity-1"]?.targetsReached == .init(probe1: "2026-11-22T18:01:00.000Z"))

        h.tracker.cookRead(Self.stopped(cook))
        #expect(h.port.calls.last == .end(id: "activity-1"))
        #expect(h.port.states["activity-1"]?.ended == true)
    }

    @Test("an activity already showing for the cook (an earlier launch) is taken over, not doubled")
    func adoptsRunning() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.cooks.apply(Self.active())
        #expect(h.port.calls == [.update(id: "earlier")])
        h.cooks.apply(Self.stopped(Self.active()))
        #expect(h.port.calls.last == .end(id: "earlier"))
    }

    @Test("with Live Activities off nothing fails: the cook starts and stops, and no connection opens")
    func refused() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.refuses = true
        let cook = Self.active()
        h.cooks.apply(cook)
        #expect(h.port.calls == [.start(cookID: "cook-1")])
        #expect(h.tracker.trackedCookIDs.isEmpty)
        #expect(!h.tracker.isConnected)
        #expect(h.cooks.devices.activeCook(for: DeviceFixtures.box) == cook)

        h.cooks.apply(Self.stopped(cook))
        #expect(h.port.calls == [.start(cookID: "cook-1")])
        #expect(h.negotiations.value == 0)
    }

    @Test("readings are followed only while the app is active")
    func appActive() async throws {
        let h = ActivityHarness()
        await h.open()
        h.apiCook.value = Self.active()
        h.cooks.apply(Self.active())
        await h.connected()
        h.tracker.setScenePhase(.background)
        #expect(!h.tracker.isConnected)
        #expect(h.hubs.latest?.stops == 1)
        h.tracker.setScenePhase(.active)
        await until("a second hub started") { h.hubs.hubs.count == 2 && h.hubs.latest?.starts == 1 }
        #expect(h.tracker.isConnected)
    }

    @Test("#434: a system alert over the app (inactive) keeps following readings")
    func inactiveKeepsFollowing() async throws {
        let h = ActivityHarness()
        await h.open()
        h.apiCook.value = Self.active()
        h.cooks.apply(Self.active())
        await h.connected()
        h.tracker.setScenePhase(.inactive)
        #expect(h.tracker.isConnected)
        #expect(h.hubs.latest?.stops == 0)
        try #require(h.hubs.latest).emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 224))
        #expect(h.port.states.values.contains { $0.smokerTemp == 224 })
        h.tracker.setScenePhase(.active)
        #expect(h.hubs.hubs.count == 1)
        #expect(h.tracker.isConnected)
    }

    @Test("on becoming active, an activity from an earlier launch whose cook still runs is taken over and follows readings")
    func reconcileAdopts() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.apiCook.value = Self.active()
        h.tracker.setScenePhase(.active)
        await until("taken over") { h.tracker.trackedCookIDs == ["cook-1"] }
        #expect(h.port.calls == [.update(id: "earlier")])

        await h.connected()
        try #require(h.hubs.latest).emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 224, food1: 187))
        #expect(h.port.calls.last == .update(id: "earlier"))
        #expect(h.port.states["earlier"]?.smokerTemp == 224)

        // Starting the same cook again in the app does not double it.
        h.cooks.apply(Self.active())
        #expect(!h.port.calls.contains(.start(cookID: "cook-1")))
    }

    @Test("on becoming active, an activity whose cook stopped elsewhere, or no longer exists, is ended")
    func reconcileEnds() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.port.states["earlier"] = .init(smokerTemp: 224, food1Temp: 204, temperatureUnit: .fahrenheit)
        h.apiCook.value = Self.stopped(Self.active())
        h.tracker.setScenePhase(.active)
        await until("ended") { h.port.calls == [.end(id: "earlier")] }
        #expect(h.tracker.trackedCookIDs.isEmpty)
        #expect(!h.tracker.isConnected)
        // "Cook ended" with the last temperatures it showed, gone 15 minutes after the stop.
        let ended = try #require(h.port.states["earlier"])
        #expect(ended.ended == true)
        #expect(ended.smokerTemp == 224)
        #expect(ended.food1Temp == 204)
        #expect(CookActivityPresenter.dismissalDate(for: ended) == fixedNow.addingTimeInterval(3600 + 15 * 60))

        h.port.shown = [.init(id: "other-account", cookID: "cook-9")]
        h.port.states["other-account"] = .init(smokerTemp: 230, temperatureUnit: .celsius)
        h.apiCook.value = nil
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        await until("ended") { h.port.calls.last == .end(id: "other-account") }
        let gone = try #require(h.port.states["other-account"])
        #expect(gone.ended == true)
        #expect(gone.smokerTemp == 230)
        #expect(gone.temperatureUnit == .celsius)
    }

    @Test("a cook stopped on the web while the app was in the background ends its activity on return")
    func reconcileStoppedWhileAway() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.cooks.apply(cook)
        await h.connected()
        h.tracker.setScenePhase(.background)

        h.apiCook.value = Self.stopped(cook)
        h.tracker.setScenePhase(.active)
        await until("ended") { h.port.calls.last == .end(id: "activity-1") }
        #expect(h.tracker.trackedCookIDs.isEmpty)
        #expect(h.cooks.devices.activeCook(for: DeviceFixtures.box) == nil)
        await until("connection closed") { !h.tracker.isConnected }
    }

    @Test("a failed read leaves the activity as it is")
    func reconcileFails() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.cooks.apply(cook)
        await h.connected()
        h.apiFails.value = true
        let before = h.reads.value
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        await until("the cook was read") { h.reads.value == before + 1 }
        await until("a second hub started") { h.hubs.hubs.count == 2 && h.hubs.latest?.starts == 1 }
        await until("the read's answer reached the tracker") { !h.tracker.isReconciling }
        #expect(h.port.calls == [.start(cookID: "cook-1")])
        #expect(h.tracker.trackedCookIDs == ["cook-1"])
    }

    @Test("stopping a cook in the app ends an earlier launch's activity the failed check left alone")
    func stopEndsUnadopted() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.apiFails.value = true
        h.tracker.setScenePhase(.active)
        await until("the check finished") { !h.tracker.isReconciling }
        #expect(h.port.calls.isEmpty)
        #expect(h.tracker.trackedCookIDs.isEmpty)

        h.cooks.apply(Self.stopped(Self.active()))
        #expect(h.port.calls == [.end(id: "earlier")])
        #expect(h.port.states["earlier"]?.targetTemps == .init(grill: 225, probe1: 203))
    }

    @Test("after stop (signed out) a check still out, a late cook and the scene take over, start and connect nothing")
    func stopIsFinal() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.apiCook.value = Self.active()
        let gate = Gate()
        h.readGate.value = gate
        h.tracker.setScenePhase(.active)
        await gate.waitUntilEntered()
        h.tracker.stop()

        h.cooks.apply(Self.active("cook-2"))
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        gate.open()
        await until("the dropped check's read came back") { !h.tracker.isReconciling }
        #expect(h.reads.value == 1)
        #expect(h.port.calls.isEmpty)
        #expect(h.tracker.trackedCookIDs.isEmpty)
        #expect(!h.tracker.isConnected)
        #expect(h.hubs.hubs.isEmpty)
        #expect(h.negotiations.value == 0)
    }

    @Test("becoming active again while a check is out runs one more check after it, so what appeared meanwhile is checked")
    func reconcileAgainWhileOut() async throws {
        let h = ActivityHarness()
        await h.open()
        h.port.shown = [.init(id: "earlier", cookID: "cook-1")]
        h.apiCook.value = nil
        let gate = Gate()
        h.readGate.value = gate
        h.tracker.setScenePhase(.active)
        await gate.waitUntilEntered()

        h.port.shown.append(.init(id: "later", cookID: "cook-2"))
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        h.readGate.value = nil
        gate.open()
        await until("both ended") { h.port.calls == [.end(id: "earlier"), .end(id: "later")] }
        await until("the checks finished") { !h.tracker.isReconciling }
        #expect(h.reads.value == 2)
    }

    @Test("#251: on becoming active, a running cook started elsewhere with no activity here gets one, subscribed to its channel")
    func repairStartsMissing() async throws {
        let h = ActivityHarness()
        await h.open()
        var web = Self.active("cook-web")
        web.liveActivityChannelId = "channel-web"
        h.running.value = [web]
        h.tracker.setScenePhase(.active)
        await until("started") { h.tracker.trackedCookIDs == ["cook-web"] }
        #expect(h.port.calls == [.start(cookID: "cook-web")])
        #expect(h.port.channels["activity-1"] == "channel-web")
        await until("the check finished") { !h.tracker.isReconciling }
    }

    @Test("#251: an activity already shown for a running cook (started by push) is never doubled")
    func repairNeverDoubles() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.port.shown = [.init(id: "pushed", cookID: cook.id)]
        h.apiCook.value = cook
        h.running.value = [cook]
        h.tracker.setScenePhase(.active)
        await until("the check finished") { h.tracker.trackedCookIDs == ["cook-1"] && !h.tracker.isReconciling }
        h.tracker.setScenePhase(.background)
        h.tracker.setScenePhase(.active)
        await until("the second check finished") { h.reads.value == 2 && !h.tracker.isReconciling }
        #expect(!h.port.calls.contains(.start(cookID: "cook-1")))
        #expect(h.port.shown.map(\.id) == ["pushed"])
    }

    @Test("#252: back from the background after a restart, the app follows the fresh activity the server pushed")
    func restartedWhileAway() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.apiCook.value = cook
        h.running.value = [cook]
        h.cooks.apply(cook)
        h.tracker.setScenePhase(.background)
        // The server ended activity-1 ("Open MeatGeek to resume") and pushed a fresh one.
        h.port.shown = [.init(id: "pushed", cookID: cook.id)]
        h.tracker.setScenePhase(.active)
        await until("the check finished") { !h.tracker.isReconciling }
        #expect(h.tracker.trackedCookIDs == ["cook-1"])
        #expect(!h.port.calls.contains(.end(id: "pushed")))
        #expect(h.port.calls.filter { $0 == .start(cookID: "cook-1") }.count == 1)

        await h.connected()
        try #require(h.hubs.latest).emit(LiveFixtures.temperature(device: DeviceFixtures.box.id, at: 5, smoker: 224, food1: 187))
        #expect(h.port.calls.last == .update(id: "pushed"))
    }

    @Test("#252: back from the background after a restart that did not reach this phone, opening the app starts a new activity")
    func restartMissedWhileAway() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.running.value = [cook]
        h.cooks.apply(cook)
        h.tracker.setScenePhase(.background)
        // The server ended activity-1; no fresh one arrived.
        h.port.shown = []
        h.tracker.setScenePhase(.active)
        await until("started again") { h.port.shown.map(\.id) == ["activity-2"] }
        #expect(h.tracker.trackedCookIDs == ["cook-1"])
        await until("the check finished") { !h.tracker.isReconciling }
    }

    @Test("#252: two activities for one cook keep the one updated last (a restart on a channel an update made)")
    func keepsFreshestOfTwo() async throws {
        let h = ActivityHarness()
        await h.open()
        let cook = Self.active()
        h.apiCook.value = cook
        h.running.value = [cook]
        h.cooks.apply(cook)
        h.tracker.setScenePhase(.background)
        // A local activity-1 still runs; the restart pushed a fresh one, updated since.
        var fresh = try #require(h.port.states["activity-1"])
        fresh.updatedAt = "2099-01-01T00:00:00Z"
        h.port.states["pushed"] = fresh
        h.port.shown.append(.init(id: "pushed", cookID: cook.id))
        h.tracker.setScenePhase(.active)
        await until("the check finished") { !h.tracker.isReconciling }
        #expect(h.port.calls.contains(.end(id: "activity-1")))
        #expect(!h.port.calls.contains(.end(id: "pushed")))
        #expect(h.port.shown.map(\.id) == ["pushed"])
        #expect(h.tracker.trackedCookIDs == ["cook-1"])
    }

    @Test("#251: two running cooks on two devices show as two activities")
    func repairTwoCooks() async throws {
        let h = ActivityHarness()
        await h.open()
        h.running.value = [Self.active("cook-1"), Self.active("cook-2", device: DeviceFixtures.kettle.id)]
        h.tracker.setScenePhase(.active)
        await until("both started") { h.tracker.trackedCookIDs == ["cook-1", "cook-2"] }
        #expect(h.port.shown.count == 2)
        await until("the check finished") { !h.tracker.isReconciling }
    }

    @Test("#251: signing out takes every activity off the lock screen and starts none after")
    func signedOutDismisses() async throws {
        let h = ActivityHarness()
        await h.open()
        h.cooks.apply(Self.active())
        h.port.shown.append(.init(id: "earlier", cookID: "cook-9"))
        h.tracker.signedOut()
        #expect(h.port.calls.suffix(2) == [.dismiss(id: "activity-1"), .dismiss(id: "earlier")])
        #expect(h.port.shown.isEmpty)
        #expect(h.tracker.trackedCookIDs.isEmpty)
        h.running.value = [Self.active("cook-2")]
        h.tracker.setScenePhase(.active)
        h.cooks.apply(Self.active("cook-3"))
        #expect(h.port.shown.isEmpty)
    }

    @Test("with no live services (UI test mode) the activity starts and ends but opens no connection")
    func noLive() async throws {
        let h = ActivityHarness()
        await h.open(withLive: false)
        let cook = Self.active()
        h.cooks.apply(cook)
        #expect(!h.tracker.isConnected)
        h.cooks.apply(Self.stopped(cook))
        #expect(h.port.calls == [.start(cookID: "cook-1"), .end(id: "activity-1")])
        #expect(h.negotiations.value == 0)
    }
}

@Suite("Lock-screen activity: UI test mode's stub")
@MainActor
struct StubLiveActivitiesTests {
    @Test("holds what it is given, and forgets an ended activity")
    func stub() throws {
        let stub = StubLiveActivities()
        let attributes = CookActivityAttributes(cookId: "cook-1", cookName: "Brisket", startTime: "2026-11-22T18:00:00.000Z")
        let id = try stub.start(attributes, .init(temperatureUnit: .fahrenheit), channel: nil)
        #expect(stub.running() == [.init(id: id, cookID: "cook-1")])
        stub.update(id, .init(smokerTemp: 224, temperatureUnit: .fahrenheit))
        #expect(stub.activities[id]?.state.smokerTemp == 224)
        stub.end(id, .init(temperatureUnit: .fahrenheit))
        #expect(stub.running().isEmpty)
    }
}
