import Foundation
public import MeatGeekAPI

/// The lock-screen activity's data (#271), generated from the spec's
/// `CookActivityAttributes` and `CookActivityContentState`
/// (libs/api-specs/spec/components/schemas/live-activity.yaml), so a push
/// from the server and the app's own updates carry the same JSON.
public typealias CookActivityAttributes = Components.Schemas.CookActivityAttributes
public typealias CookActivityContentState = Components.Schemas.CookActivityContentState

/// `meatgeek://cook/<id>`: what tapping a cook's lock-screen activity opens.
public enum CookLink {
    public static let scheme = "meatgeek"
    static let host = "cook"

    public static func url(cookID: String) -> URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.path = "/" + cookID
        // A cook id is a UUID, so this cannot fail; the fallback is the bare scheme.
        return components.url ?? URL(string: "\(scheme)://\(host)")!
    }

    /// The cook a link opens; nil for any other URL.
    public static func cookID(from url: URL) -> String? {
        guard url.scheme == scheme, url.host() == host else { return nil }
        let id = url.path().split(separator: "/").first.map(String.init) ?? ""
        return id.isEmpty ? nil : id.removingPercentEncoding ?? id
    }
}

/// What the lock-screen and Dynamic Island views show: plain text and a
/// start date, nothing to decide. Made by `CookActivityPresenter.present`.
public struct CookActivityPresentation: Equatable, Sendable {
    public let cookName: String
    /// The elapsed time ticks from here; nil when the start time does not
    /// parse, and once the cook has ended (nothing ticks then).
    public let startedAt: Date?
    /// "224° / 225° ±25°": the smoker's reading against its target and the
    /// Smoker Range (#371; "224° / 225°" with no range); "224°" with no
    /// target, "—" with no reading. Never a reached mark.
    public let smoker: String
    /// Each probe that has a reading, in order: "187° → 203°", "187°" with
    /// no target, or "204° · 203° ✓ 3:42 PM" once reached (until it re-arms).
    public let probes: [Probe]
    /// What the Dynamic Island shows.
    public let island: Island
    /// The compact island's trailing side: the island's text ("187° → 203°",
    /// "204° ✓"); "as of 3:42 PM" when stale; "Ended" once the cook has ended.
    public let islandTrailing: String
    /// The minimal island: the island channel's reading alone ("187°");
    /// "Ended" once the cook has ended.
    public let islandMinimal: String
    /// The open Alarm (#296), shown at the top. Nil with none, and once the
    /// cook has ended.
    public let alarm: Alarm?
    /// Current, stale ("as of 3:42 PM") or ended ("Cook ended").
    public let status: Status
    /// Opens the cook's live screen.
    public let url: URL

    public struct Probe: Equatable, Sendable, Identifiable {
        /// Its Cut's name (#380); "Food 1" when it has none.
        public let label: String
        public let text: String
        /// The Food Port's own label ("Food 1"): two Cuts may share a name.
        public let id: String

        /// `id` defaults to `label`, as it is for a probe with no Cut name.
        public init(label: String, text: String, id: String? = nil) {
            self.label = label
            self.text = text
            self.id = id ?? label
        }
    }

    /// One channel in the Dynamic Island: "Food 1" / "F1", "187° → 203°"
    /// (a reached probe: "204° ✓", the mark and no time).
    public struct Island: Equatable, Sendable {
        public let label: String
        /// For the compact island: "Smoker" or "F1".
        public let shortLabel: String
        public let text: String

        public init(label: String, shortLabel: String, text: String) {
            self.label = label
            self.shortLabel = shortLabel
            self.text = text
        }
    }

    /// An open Alarm's line: "Smoker out of Range at 350° (target 300°)",
    /// "… · Acknowledged" once acknowledged.
    public struct Alarm: Equatable, Sendable {
        public let text: String
        public let acknowledged: Bool

        public init(text: String, acknowledged: Bool) {
            self.text = text
            self.acknowledged = acknowledged
        }
    }

    public enum Status: Equatable, Sendable {
        /// Updated in the last three minutes.
        case current
        /// No update for three minutes: "as of 3:42 PM", the last update's
        /// time. It does not say why.
        case stale(asOf: String)
        /// The cook has stopped; the temperatures are its last.
        case ended
        /// Ended by the server to get past iOS's 8-hour limit while the cook
        /// runs on (#252); a fresh activity replaces it, and when none came,
        /// opening the app starts one.
        case replaced

        /// The line the views show for it; nil when current.
        public var note: String? {
            switch self {
            case .current: nil
            case .stale(let asOf): "as of \(asOf)"
            case .ended: "Cook ended"
            case .replaced: "Open MeatGeek to resume"
            }
        }
    }

    public init(
        cookName: String, startedAt: Date?, smoker: String, probes: [Probe],
        island: Island, islandTrailing: String, islandMinimal: String, alarm: Alarm? = nil,
        status: Status = .current, url: URL
    ) {
        self.cookName = cookName
        self.startedAt = startedAt
        self.smoker = smoker
        self.probes = probes
        self.island = island
        self.islandTrailing = islandTrailing
        self.islandMinimal = islandMinimal
        self.alarm = alarm
        self.status = status
        self.url = url
    }
}

/// Everything that decides what the lock-screen activity holds and shows.
public enum CookActivityPresenter {
    /// The probes, in order.
    static let probeChannels: [LiveChannel] = [.food1, .food2, .food3, .food4]

    /// An activity goes stale this long after its last update (#272).
    public static let staleAfter: TimeInterval = 3 * 60
    /// An ended activity leaves the lock screen this long after it ended.
    public static let endedDismissAfter: TimeInterval = 15 * 60

    /// A cook's attributes: its id, name and start.
    public static func attributes(for cook: Cook) -> CookActivityAttributes {
        CookActivityAttributes(
            cookId: cook.id,
            cookName: cook.name,
            startTime: (try? APIDateTranscoder().encode(cook.startTime)) ?? ""
        )
    }

    /// The cook's targets and reached probes and the latest reading (nil:
    /// none yet), with the device's unit, as sent at `now`. A cook that is
    /// not running is ended, at its `endTime`.
    public static func content(for cook: Cook, reading: LiveReading?, unit: TemperatureUnit, now: Date) -> CookActivityContentState {
        CookActivityContentState(
            smokerTemp: reading?.smoker,
            food1Temp: reading?.food1,
            food2Temp: reading?.food2,
            food3Temp: reading?.food3,
            food4Temp: reading?.food4,
            targetTemps: targets(cook),
            smokerRange: cook.smokerTarget == nil ? nil : cook.smokerRange,
            temperatureUnit: unit,
            readingTime: reading?.timestamp,
            targetsReached: reached(cook),
            cutNames: cutNames(cook),
            alarm: cook.status == .active ? alarm(cook) : nil,
            updatedAt: iso(now),
            ended: cook.status == .active ? nil : true,
            endedAt: cook.status == .active ? nil : cook.endTime.map(iso)
        )
    }

    /// The ended content of an activity whose cook no longer exists: what it
    /// `shown` last (its temperatures, targets and unit), ended at `now`.
    public static func gone(shown: CookActivityContentState?, now: Date) -> CookActivityContentState {
        var state = shown ?? CookActivityContentState(temperatureUnit: .fahrenheit)
        state.updatedAt = iso(now)
        state.ended = true
        state.endedAt = nil
        return state
    }

    /// The content an activity ends with: `end`, keeping the temperatures
    /// it `shown` last when `end` has no reading of its own (an activity
    /// ended before the app followed a reading for it).
    public static func ending(_ end: CookActivityContentState, shown: CookActivityContentState?) -> CookActivityContentState {
        guard let shown, !hasReading(end) else { return end }
        var state = end
        state.smokerTemp = shown.smokerTemp
        state.food1Temp = shown.food1Temp
        state.food2Temp = shown.food2Temp
        state.food3Temp = shown.food3Temp
        state.food4Temp = shown.food4Temp
        state.readingTime = shown.readingTime
        return state
    }

    private static func hasReading(_ state: CookActivityContentState) -> Bool {
        state.readingTime != nil || state.smokerTemp != nil
            || probeChannels.contains { value($0, in: state) != nil }
    }

    /// When an update with `state` goes stale: three minutes after it was
    /// sent. Nil when it has no send time, or the cook has ended.
    public static func staleDate(for state: CookActivityContentState) -> Date? {
        guard state.ended != true, let updated = date(state.updatedAt) else { return nil }
        return updated.addingTimeInterval(staleAfter)
    }

    /// When an activity ended with `state` leaves the lock screen: 15
    /// minutes after the cook ended (`endedAt`; the send time without it),
    /// so one ended long after its cook stopped leaves at once. Nil (the
    /// system's default) with neither.
    public static func dismissalDate(for state: CookActivityContentState) -> Date? {
        (date(state.endedAt) ?? date(state.updatedAt)).map { $0.addingTimeInterval(endedDismissAfter) }
    }

    /// - Parameters:
    ///   - isStale: the system says the stale date has passed.
    ///   - locale, timeZone: how a time reads; the user's own by default.
    public static func present(
        _ attributes: CookActivityAttributes, _ state: CookActivityContentState, isStale: Bool = false,
        locale: Locale = .autoupdatingCurrent, timeZone: TimeZone = .autoupdatingCurrent
    ) -> CookActivityPresentation {
        let unit = state.temperatureUnit
        let smoker = row(state.smokerTemp, target: state.targetTemps?.grill, unit: unit, separator: " / ")
        // The range as the cook screen shows it (SmokerText.range): a
        // difference, to one decimal, so a small range never reads "±0°".
        let smokerWithRange = smokerRange(state).map {
            smoker + " ±" + CookText.number(SmokerText.difference($0, unit: unit)) + "°"
        } ?? smoker
        let shown = probeChannels.compactMap { channel -> ShownProbe? in
            guard let value = value(channel, in: state) else { return nil }
            let target = channel.targetKey.value(in: state.targetTemps)
            let reachedAt = target == nil ? nil : date(reachedTime(channel, in: state.targetsReached))
            let label = cutName(channel, in: state.cutNames) ?? channel.label
            return ShownProbe(channel: channel, label: label, value: value, target: target, reachedAt: reachedAt)
        }
        let probes = shown.map { probe -> CookActivityPresentation.Probe in
            var text = row(probe.value, target: probe.target, unit: unit, separator: probe.reachedAt == nil ? " → " : " · ")
            if let at = probe.reachedAt {
                text += " ✓ " + LiveText.time(at, locale: locale, timeZone: timeZone)
            }
            return .init(label: probe.label, text: text, id: probe.channel.label)
        }
        let status: CookActivityPresentation.Status
        if state.replaced == true {
            status = .replaced
        } else if state.ended == true {
            status = .ended
        } else if isStale, let updated = date(state.updatedAt) {
            status = .stale(asOf: LiveText.time(updated, locale: locale, timeZone: timeZone))
        } else {
            status = .current
        }
        let chosen = island(shown, smoker: smoker, smokerReading: degrees(state.smokerTemp, unit: unit), unit: unit)
        let trailing: String
        let minimal: String
        switch status {
        case .current:
            trailing = chosen.island.text
            minimal = chosen.reading
        case .stale:
            trailing = status.note ?? chosen.island.text
            minimal = chosen.reading
        case .ended:
            trailing = "Ended"
            minimal = "Ended"
        case .replaced:
            trailing = "Resume"
            minimal = chosen.reading
        }
        return CookActivityPresentation(
            cookName: attributes.cookName,
            startedAt: status == .ended || status == .replaced ? nil : date(attributes.startTime),
            smoker: smokerWithRange,
            probes: probes,
            island: chosen.island,
            islandTrailing: trailing,
            islandMinimal: minimal,
            alarm: status == .ended || status == .replaced ? nil : alarmText(state),
            status: status,
            url: CookLink.url(cookID: attributes.cookId)
        )
    }

    private struct ShownProbe {
        let channel: LiveChannel
        /// Its Cut's name, or the channel's label ("Food 1") with none.
        let label: String
        let value: Double
        let target: Double?
        let reachedAt: Date?
    }

    /// The probe closest to a target it has not reached; when every shown
    /// probe with a target has reached it, the most recently reached one,
    /// with the mark and no time; with no probe target, the smoker.
    /// The island and its channel's reading alone ("187°"), for the minimal island.
    private static func island(
        _ probes: [ShownProbe], smoker: String, smokerReading: String, unit: TemperatureUnit
    ) -> (island: CookActivityPresentation.Island, reading: String) {
        let targeted = probes.filter { $0.target != nil }
        let unreached = targeted.filter { $0.reachedAt == nil }
        // Ties go to the lower probe: `min` keeps the first.
        if let closest = unreached.min(by: { distance($0) < distance($1) }) {
            return island(closest, text: row(closest.value, target: closest.target, unit: unit, separator: " → "), unit: unit)
        }
        if let latest = targeted.max(by: { ($0.reachedAt ?? .distantPast) < ($1.reachedAt ?? .distantPast) }) {
            return island(latest, text: degrees(latest.value, unit: unit) + " ✓", unit: unit)
        }
        let label = LiveChannel.smoker.label
        return (.init(label: label, shortLabel: label, text: smoker), smokerReading)
    }

    private static func island(
        _ probe: ShownProbe, text: String, unit: TemperatureUnit
    ) -> (island: CookActivityPresentation.Island, reading: String) {
        (.init(label: probe.label, shortLabel: "F" + probe.channel.label.suffix(1), text: text), degrees(probe.value, unit: unit))
    }

    private static func distance(_ probe: ShownProbe) -> Double {
        abs((probe.target ?? 0) - probe.value)
    }

    /// A °F value in `unit`, whole degrees with the degree sign: "224°";
    /// "—" for no value.
    public static func degrees(_ fahrenheit: Double?, unit: TemperatureUnit) -> String {
        guard let fahrenheit else { return "—" }
        let value = unit == .celsius ? (fahrenheit - 32) * 5 / 9 : fahrenheit
        // Half up, as the live panel rounds; never "-0°".
        let whole = Int((value + 0.5).rounded(.down))
        return "\(whole)°"
    }

    /// The open Alarm's line (#296), in the device's unit, as the cook
    /// screen's `AlarmText` reads with whole degrees.
    private static func alarmText(_ state: CookActivityContentState) -> CookActivityPresentation.Alarm? {
        guard let alarm = state.alarm else { return nil }
        let what: String
        switch alarm.kind {
        case .smokerOutOfRange: what = "Smoker out of Range"
        // #297, #298: the server puts only a Smoker out of Range Alarm here.
        case .foodProbeLost, .deviceSilent: return nil
        }
        let unit = state.temperatureUnit
        let target = state.targetTemps?.grill.map { " (target \(degrees($0, unit: unit)))" } ?? ""
        let acknowledged = alarm.acknowledgedAt != nil
        return .init(
            text: "\(what) at \(degrees(alarm.temperature, unit: unit))\(target)" + (acknowledged ? " · Acknowledged" : ""),
            acknowledged: acknowledged
        )
    }

    /// The cook's open Alarm as the content carries it (#296), as the
    /// server sends it: without its id. Only a Smoker out of Range Alarm
    /// goes on the lock screen (#298).
    private static func alarm(_ cook: Cook) -> Components.Schemas.CookActivityAlarm? {
        guard let open = (cook.alarms ?? []).first(where: {
            $0.clearedAt == nil && $0.kind == .smokerOutOfRange && $0.temperature != nil
        }), let temperature = open.temperature else { return nil }
        return .init(
            kind: open.kind,
            raisedAt: iso(open.raisedAt),
            temperature: temperature,
            acknowledgedAt: open.acknowledgedAt.map(iso)
        )
    }

    /// The Smoker Range to show: only with a Smoker Target (#371).
    private static func smokerRange(_ state: CookActivityContentState) -> Double? {
        state.targetTemps?.grill == nil ? nil : state.smokerRange
    }

    private static func row(_ value: Double?, target: Double?, unit: TemperatureUnit, separator: String) -> String {
        let reading = degrees(value, unit: unit)
        guard let target else { return reading }
        return reading + separator + degrees(target, unit: unit)
    }

    /// The Smoker Target and, per Food Port, its Cut's next pending
    /// Milestone (its newest reached one when none is pending), as the
    /// server fills them (`activityContentState` in
    /// apps/api/src/functions/cooks/cook-activity.ts).
    private static func targets(_ cook: Cook) -> Components.Schemas.TargetTemperatures? {
        var temps = Components.Schemas.TargetTemperatures(grill: cook.smokerTarget)
        for port in Components.Schemas.FoodPort.allCases {
            let milestones = cut(on: port, in: cook)?.milestones ?? []
            let pending = milestones.filter { $0.state == .pending }.map(\.temperature)
            let target = pending.min() ?? newestReached(milestones)?.temperature
            switch port {
            case ._1: temps.probe1 = target
            case ._2: temps.probe2 = target
            case ._3: temps.probe3 = target
            case ._4: temps.probe4 = target
            }
        }
        return temps == .init() ? nil : temps
    }

    /// Per Food Port, when its Cut's newest reached, unacknowledged
    /// Milestone was reached.
    private static func reached(_ cook: Cook) -> Components.Schemas.CookActivityTargetsReached? {
        func at(_ port: Components.Schemas.FoodPort) -> String? {
            newestReached(cut(on: port, in: cook)?.milestones ?? [])?.reachedAt.map(iso)
        }
        let result = Components.Schemas.CookActivityTargetsReached(
            probe1: at(._1), probe2: at(._2), probe3: at(._3), probe4: at(._4)
        )
        return result == .init() ? nil : result
    }

    private static func cut(on port: Components.Schemas.FoodPort, in cook: Cook) -> Components.Schemas.Cut? {
        cook.cuts?.first { $0.foodPort == port }
    }

    private static func newestReached(_ milestones: [Components.Schemas.Milestone]) -> Components.Schemas.Milestone? {
        milestones
            .filter { $0.state == .reached && $0.reachedAt != nil }
            .max { $0.reachedAt! < $1.reachedAt! }
    }

    /// The name of the Cut on the channel's Food Port; nil with none, or a blank one.
    private static func cutName(_ channel: LiveChannel, in names: Components.Schemas.CookActivityCutNames?) -> String? {
        let name: String? = switch channel {
        case .smoker: nil
        case .food1: names?.probe1
        case .food2: names?.probe2
        case .food3: names?.probe3
        case .food4: names?.probe4
        }
        guard let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return name
    }

    /// Per Food Port, the name of its Cut, as the server fills them.
    private static func cutNames(_ cook: Cook) -> Components.Schemas.CookActivityCutNames? {
        func name(_ port: Components.Schemas.FoodPort) -> String? { cut(on: port, in: cook)?.name }
        let result = Components.Schemas.CookActivityCutNames(
            probe1: name(._1), probe2: name(._2), probe3: name(._3), probe4: name(._4)
        )
        return result == .init() ? nil : result
    }

    private static func reachedTime(_ channel: LiveChannel, in reached: Components.Schemas.CookActivityTargetsReached?) -> String? {
        switch channel {
        case .smoker: nil
        case .food1: reached?.probe1
        case .food2: reached?.probe2
        case .food3: reached?.probe3
        case .food4: reached?.probe4
        }
    }

    private static func iso(_ date: Date) -> String {
        (try? APIDateTranscoder().encode(date)) ?? ""
    }

    private static func date(_ string: String?) -> Date? {
        string.flatMap { try? APIDateTranscoder().decode($0) }
    }

    private static func value(_ channel: LiveChannel, in state: CookActivityContentState) -> Double? {
        switch channel {
        case .smoker: state.smokerTemp
        case .food1: state.food1Temp
        case .food2: state.food2Temp
        case .food3: state.food3Temp
        case .food4: state.food4Temp
        }
    }
}

/// An activity the system is showing.
public struct RunningCookActivity: Equatable, Sendable {
    public let id: String
    public let cookID: String

    public init(id: String, cookID: String) {
        self.id = id
        self.cookID = cookID
    }
}

/// The port to the lock-screen activities. The app's is
/// `ActivityKitLiveActivities` (MeatGeekActivity, over ActivityKit); UI test
/// mode's is `StubLiveActivities`; unit tests use a fake.
@MainActor
public protocol LiveActivities: AnyObject {
    /// The activities showing now, including any from an earlier launch.
    func running() -> [RunningCookActivity]
    /// Shows a new activity; returns its id. Throws when the system refuses,
    /// as it does when Live Activities are off in Settings. With a channel
    /// (the cook's `liveActivityChannelId`, #250) the activity subscribes to
    /// that APNs broadcast channel, so the server's updates and end reach it
    /// with the app closed.
    func start(_ attributes: CookActivityAttributes, _ state: CookActivityContentState, channel: String?) throws -> String
    func update(_ id: String, _ state: CookActivityContentState)
    /// What the activity with this id shows now; nil when none is showing.
    func state(_ id: String) -> CookActivityContentState?
    /// Ends the activity, showing `state`, and takes it off the lock screen.
    func end(_ id: String, _ state: CookActivityContentState)
    /// Takes the activity off the lock screen at once, with no "Cook ended":
    /// the User signed out (#251).
    func dismiss(_ id: String)
    /// The tokens for starting an activity by push, as the system issues them.
    var pushToStartTokens: AsyncStream<Data> { get }
    /// An activity's tokens for updating it by push.
    func pushTokens(_ id: String) -> AsyncStream<Data>
}

/// UI test mode's activities: in memory, never shown, never refused.
@MainActor
public final class StubLiveActivities: LiveActivities {
    public private(set) var activities: [String: (attributes: CookActivityAttributes, state: CookActivityContentState)] = [:]
    private var next = 0

    public init() {}

    public func running() -> [RunningCookActivity] {
        activities.map { RunningCookActivity(id: $0.key, cookID: $0.value.attributes.cookId) }
    }

    public func start(_ attributes: CookActivityAttributes, _ state: CookActivityContentState, channel: String?) throws -> String {
        next += 1
        let id = "stub-activity-\(next)"
        activities[id] = (attributes, state)
        return id
    }

    public func update(_ id: String, _ state: CookActivityContentState) {
        activities[id]?.state = state
    }

    public func state(_ id: String) -> CookActivityContentState? {
        activities[id]?.state
    }

    public func end(_ id: String, _ state: CookActivityContentState) {
        activities[id] = nil
    }

    public func dismiss(_ id: String) {
        activities[id] = nil
    }

    public var pushToStartTokens: AsyncStream<Data> { AsyncStream { $0.finish() } }

    public func pushTokens(_ id: String) -> AsyncStream<Data> { AsyncStream { $0.finish() } }
}
