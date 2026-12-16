import Foundation
public import MeatGeekAPI
import Observation

/// One reading as the panel shows it: a pushed `TemperatureMessage` or the
/// backfilled `TemperatureReading` (the same fields, in °F).
public struct LiveReading: Equatable, Sendable {
    public let deviceID: String
    /// The reading's `timestamp` as the API sent it.
    public let timestamp: String
    /// `timestamp` as a date; nil if it does not parse (the API says it does).
    public let date: Date?
    public let smoker: Double?
    public let food1: Double?
    public let food2: Double?
    public let food3: Double?
    public let food4: Double?

    public init(_ message: TemperatureMessage) {
        self.init(
            deviceID: message.deviceId, timestamp: message.timestamp, smoker: message.smokerTemp,
            food1: message.food1Temp, food2: message.food2Temp, food3: message.food3Temp, food4: message.food4Temp
        )
    }

    public init(_ reading: TemperatureReading) {
        self.init(
            deviceID: reading.deviceId, timestamp: reading.timestamp, smoker: reading.smokerTemp,
            food1: reading.food1Temp, food2: reading.food2Temp, food3: reading.food3Temp, food4: reading.food4Temp
        )
    }

    init(
        deviceID: String, timestamp: String, smoker: Double?,
        food1: Double?, food2: Double?, food3: Double?, food4: Double?
    ) {
        self.deviceID = deviceID
        self.timestamp = timestamp
        self.date = try? APIDateTranscoder().decode(timestamp)
        self.smoker = smoker
        self.food1 = food1
        self.food2 = food2
        self.food3 = food3
        self.food4 = food4
    }

    /// The value of `channel`, in °F; nil when the device sent none.
    public func value(_ channel: LiveChannel) -> Double? {
        switch channel {
        case .smoker: smoker
        case .food1: food1
        case .food2: food2
        case .food3: food3
        case .food4: food4
        }
    }
}

/// The panel's channels, in order (`CHANNELS`).
public enum LiveChannel: String, CaseIterable, Sendable {
    case smoker, food1, food2, food3, food4

    /// The channel's key in a lock-screen activity's targets.
    public var targetKey: TargetKey {
        switch self {
        case .smoker: .grill
        case .food1: .probe1
        case .food2: .probe2
        case .food3: .probe3
        case .food4: .probe4
        }
    }

    public var label: String {
        switch self {
        case .smoker: "Smoker"
        case .food1: "Food 1"
        case .food2: "Food 2"
        case .food3: "Food 3"
        case .food4: "Food 4"
        }
    }
}

/// The panel's state (`PanelState`, #297). `live`, `online` and `offline` are
/// the Device's states (GLOSSARY.md); `unknown` is "Status unknown" (MeatGeek
/// could not tell), not a Device state. `connecting`, `reconnecting` and
/// `signedOut` are the app's own connection, UI only.
public enum LivePanelState: String, Equatable, Sendable {
    case connecting, reconnecting, signedOut, live, online, offline, unknown
}

/// What the panel shows at one moment.
public struct LivePanelDisplay: Equatable, Sendable {
    public let state: LivePanelState
    public let badge: String
    /// Each channel's label and value, "—" when there is none.
    public let channels: [Channel]
    /// "Reading at <time> (<age> ago)", or "No reading yet".
    public let readingTime: String
    /// Connected, and no reading yet.
    public let showsFirstReadingNote: Bool
    /// Negotiate answered 401.
    public let showsSignedOutNote: Bool

    public struct Channel: Equatable, Sendable, Identifiable {
        public let channel: LiveChannel
        public let label: String
        public let text: String
        /// "Target 225 °F", in the device's unit: the smoker's only, and nil
        /// when the cook has no Smoker Target or there is no reading.
        public let target: String?
        public var id: String { channel.rawValue }

        public init(channel: LiveChannel, label: String, text: String, target: String? = nil) {
            self.channel = channel
            self.label = label
            self.text = text
            self.target = target
        }
    }
}

/// The live readings of an active cook's device, pushed over SignalR. A port
/// of apps/web/src/live/live-panel.tsx.
///
/// Owns one `LiveConnection` while the cook screen is on screen and the app
/// is in the foreground: `appear()`/`disappear()` follow the screen,
/// `setScenePhase(_:)` the scene phase. A system alert over the app
/// (inactive) keeps the connection (#434). Going to the background stops
/// the connection; coming back
/// opens a new one (negotiate again) and backfills, so a trip to the
/// background leaves neither a dead socket nor two connections.
///
/// #873: every connect (the first start, every automatic reconnect, and
/// the new connection after a return from the background) calls
/// `onConnected`, so the cook screen catches up: it reads the chart and the
/// cook again.
///
/// Shows `temperature` messages for the cook's device only, and after every
/// start and reconnect backfills with `GET /temperatures/current/{deviceId}`,
/// keeping whichever reading is newer. On `cook_stopped` for this cook it
/// stops the connection and hands the stopped cook to `onCookStopped`; on
/// `cook_changed` for this cook (#737) it calls `onCookChanged`, so the
/// screen reads the cook again.
///
/// Beside the smoker's reading it shows the cook's Smoker Target, as the
/// server last returned it (`cookChanged(_:)`). Cuts and their Milestones
/// are not shown yet (#357).
@MainActor
@Observable
public final class LivePanelModel {
    /// A device with no `pollingInterval` is polled every 30 s (the API's default).
    public nonisolated static let defaultPollingInterval = 30
    /// A Device is Live while its latest reading is at most this many polling
    /// intervals old. #957: read from the bundled contract, whose
    /// `LiveWindowIntervals` (#955) is an integer schema with one allowed
    /// value, the window; the generator makes it a one-case enum. No copy of
    /// the number lives here (libs/api-specs/contract-tests/live-window.spec.ts).
    public nonisolated static let liveWindowIntervals: Int = {
        let values = Components.Schemas.LiveWindowIntervals.allCases
        precondition(values.count == 1, "the contract's LiveWindowIntervals has one allowed value, the window")
        return values[0].rawValue
    }()
    /// While connected and not Live, the Device is re-read this often for its
    /// Online or Offline (#297).
    public nonisolated static let deviceRereadInterval: Duration = .seconds(30)

    public nonisolated static let firstReadingNote =
        "Waiting for the first reading… After a quiet period the first one can take up to about 20 s."
    public nonisolated static let signedOutNote = "Your sign-in has expired. Sign out and sign in again."

    public let cookID: String
    public let deviceID: String

    public private(set) var status: LiveConnectionStatus = .connecting
    public private(set) var reading: LiveReading?
    /// The cook as `cook_stopped` delivered it, once this cook has stopped.
    public private(set) var stoppedCook: Cook?
    /// The cook's Smoker Target, in °F, as the server last returned it.
    public private(set) var smokerTarget: Double?

    @ObservationIgnored private let session: SessionModel
    @ObservationIgnored private let device: @MainActor () -> Device?
    @ObservationIgnored private let rereadDevice: (@MainActor () async -> Void)?
    @ObservationIgnored private var rereadTask: Task<Void, Never>?
    @ObservationIgnored private let services: LiveServices
    /// The clock a reading's age is measured on.
    @ObservationIgnored public let now: @Sendable () -> Date
    @ObservationIgnored private let onCookStopped: @MainActor (Cook) -> Void
    @ObservationIgnored private let onCookChanged: @MainActor () -> Void
    @ObservationIgnored private let onReading: @MainActor (TemperatureMessage) -> Void
    @ObservationIgnored private let onConnected: @MainActor () -> Void
    @ObservationIgnored private var connection: LiveConnection?
    @ObservationIgnored private var visible = false
    @ObservationIgnored private var inForeground = true
    /// Opened connections, for tests: one per foreground stretch on screen.
    @ObservationIgnored public private(set) var connectionsOpened = 0
    /// Backfills that have answered and been applied (or dropped), for tests.
    @ObservationIgnored public private(set) var backfillsAnswered = 0

    /// - Parameters:
    ///   - cook: the active cook.
    ///   - device: the cook's device, for its unit and polling interval; nil
    ///     until the devices are read.
    ///   - rereadDevice: re-reads the devices, so `device` returns the
    ///     Device's current `liveness` (#297). Called every
    ///     `deviceRereadInterval` on `services.deviceRereadSleep` while the
    ///     panel is connected and not Live; nil never re-reads.
    ///   - onCookStopped: called once with the stopped cook.
    ///   - onCookChanged: called on each `cook_changed` for this cook while
    ///     it runs. Another cook's is ignored.
    ///   - onReading: called with each pushed `temperature` message the
    ///     panel accepts (the cook's device's), as the web's `onReading`:
    ///     the chart appends them. Backfilled readings are not passed on.
    ///   - onConnected: called on every connect: the first start, every
    ///     automatic reconnect and the new connection after a return from
    ///     the background (#873), so the screen can catch up.
    public init(
        cook: Cook,
        session: SessionModel,
        device: @escaping @MainActor () -> Device?,
        services: LiveServices,
        now: @escaping @Sendable () -> Date,
        rereadDevice: (@MainActor () async -> Void)? = nil,
        onCookStopped: @escaping @MainActor (Cook) -> Void = { _ in },
        onCookChanged: @escaping @MainActor () -> Void = {},
        onReading: @escaping @MainActor (TemperatureMessage) -> Void = { _ in },
        onConnected: @escaping @MainActor () -> Void = {}
    ) {
        self.cookID = cook.id
        self.deviceID = cook.deviceId
        self.smokerTarget = cook.smokerTarget
        self.session = session
        self.device = device
        self.rereadDevice = rereadDevice
        self.services = services
        self.now = now
        self.onCookStopped = onCookStopped
        self.onCookChanged = onCookChanged
        self.onReading = onReading
        self.onConnected = onConnected
    }

    /// The UI test mode controls, when the app runs on the stub.
    public var testControls: StubLive? { services.testControls }

    /// The cook screen is showing.
    public func appear() {
        visible = true
        update()
    }

    /// The cook screen went away.
    public func disappear() {
        visible = false
        update()
    }

    /// The scene phase. #434: only the background closes the connection; a
    /// system alert over the app (inactive) leaves it open.
    public func setScenePhase(_ phase: AppScenePhase) {
        inForeground = phase.keepsLiveConnection
        update()
    }

    /// The cook ended some other way (stopped from this screen): no more
    /// connections.
    public func end(with cook: Cook) {
        guard stoppedCook == nil else { return }
        stoppedCook = cook
        update()
    }

    /// The cook as the server returned it again: its Smoker Target replaces
    /// the shown one. Another cook is ignored.
    public func cookChanged(_ cook: Cook) {
        guard cook.id == cookID else { return }
        smokerTarget = cook.smokerTarget
    }

    /// Whether a connection is open (or retrying).
    public var isConnected: Bool { connection != nil }

    /// The panel's connection's name in the connection log.
    public nonisolated static let logSource = "cook screen"

    /// #401: the app's connection log, when the launch turned it on.
    public var connectionLog: LiveConnectionLog? { services.log }

    private func update() {
        let wanted = visible && inForeground && stoppedCook == nil
        if wanted, connection == nil {
            open()
        } else if !wanted, let connection {
            connection.stop()
            self.connection = nil
            rereadTask?.cancel()
            rereadTask = nil
        }
    }

    /// Device re-reads that have answered, for tests.
    @ObservationIgnored public private(set) var deviceRereads = 0

    /// #297: every `deviceRereadInterval` while open, re-reads the Device when
    /// the panel is connected and not Live, for its Online or Offline.
    private func startRereads() {
        guard let rereadDevice, let sleep = services.deviceRereadSleep else { return }
        rereadTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await sleep(Self.deviceRereadInterval) } catch { return }
                guard let self, !Task.isCancelled else { return }
                if self.status == .connected, !self.isLive(at: self.now()) {
                    await rereadDevice()
                    self.deviceRereads += 1
                }
            }
        }
    }

    private func open() {
        connectionsOpened += 1
        let deviceID = self.deviceID
        let cookID = self.cookID
        let connection = LiveConnection(
            negotiate: { [session] in await session.negotiateLive() },
            createHub: services.createHub,
            sleep: services.sleep,
            handlers: .init(
                onStatus: { [weak self] status in self?.status = status },
                onConnected: { [weak self] in
                    guard let self else { return }
                    Task { await self.backfill() }
                    self.onConnected()
                },
                onTemperature: { [weak self] message in
                    guard let self, message.deviceId == deviceID else { return }
                    let reading = LiveReading(message)
                    if self.show(reading) { self.measure(reading) }
                    self.onReading(message)
                },
                onCookStopped: { [weak self] message in
                    guard let self, message.payload.id == cookID, self.stoppedCook == nil else { return }
                    self.stoppedCook = message.payload
                    self.update()
                    self.onCookStopped(message.payload)
                },
                onCookChanged: { [weak self] message in
                    guard let self, message.cookId == cookID, self.stoppedCook == nil else { return }
                    self.onCookChanged()
                },
                onEvent: { [log = services.log] event in log?.append(Self.logSource, event) }
            )
        )
        self.connection = connection
        connection.start()
        startRereads()
    }

    /// Keeps whichever reading is newer: a backfill can race a push. True
    /// when `next` is now the one shown.
    @discardableResult
    private func show(_ next: LiveReading) -> Bool {
        if let previous = reading, let at = next.date, let before = previous.date, at < before { return false }
        reading = next
        return true
    }

    /// #597: `reading_to_screen_ms` for a pushed Reading the panel now shows,
    /// on the panel's clock. The view redraws from `reading` on its next
    /// frame, so this is the moment the Reading reaches the screen, give or
    /// take that frame. A backfilled Reading is not measured.
    private func measure(_ shown: LiveReading) {
        if let milliseconds = ReadingToScreen.milliseconds(readAt: shown.date, shownAt: now()) {
            services.metrics.record(.readingToScreen(milliseconds: milliseconds))
        }
    }

    /// `GET /temperatures/current/{deviceId}`. A 404 is "no reading yet"; any
    /// other failure leaves the screen as it is: pushes still arrive.
    private func backfill() async {
        let deviceID = self.deviceID
        defer { backfillsAnswered += 1 }
        guard let output = try? await session.perform({ api in
            try await api.getCurrentTemperatures(path: .init(deviceId: deviceID))
        }) else { return }
        switch output {
        case .ok(let ok):
            if let reading = try? ok.body.json { show(LiveReading(reading)) }
        case .unauthorized:
            session.endSession()
        default:
            break
        }
    }

    // MARK: What the panel shows

    public var unit: TemperatureUnit { device()?.configuration?.temperatureUnit ?? .fahrenheit }

    /// The device's polling interval in seconds, or the default.
    public var pollingInterval: Int { device()?.configuration?.pollingInterval ?? Self.defaultPollingInterval }

    /// How old the reading may be for the Device to be Live: the contract's
    /// `liveWindowIntervals` × the polling interval.
    public var liveWindow: TimeInterval { TimeInterval(Self.liveWindowIntervals * pollingInterval) }

    /// The shown reading is at most `liveWindow` old at `now`.
    private func isLive(at now: Date) -> Bool {
        guard let at = reading?.date else { return false }
        return max(0, now.timeIntervalSince(at)) <= liveWindow
    }

    /// The panel at `now()`. The view re-reads it every second, so the
    /// reading's age advances without a new message.
    public func display() -> LivePanelDisplay {
        display(at: now())
    }

    public func display(at now: Date) -> LivePanelDisplay {
        let unit = self.unit
        let age = reading?.date.map { max(0, now.timeIntervalSince($0)) }
        let (state, badge) = Self.panelState(
            status: status, readingAt: reading?.date, now: now, liveWindow: liveWindow,
            deviceState: device()?.liveness?.state
        )
        let channels = LiveChannel.allCases.map { channel in
            let value = reading?.value(channel)
            // Only the smoker has a target; with no reading it shows none.
            let target = value == nil || channel != .smoker ? nil : smokerTarget
            return LivePanelDisplay.Channel(
                channel: channel, label: channel.label,
                text: LiveText.temperature(value, unit: unit),
                target: target.map { "Target \(LiveText.temperature($0, unit: unit))" }
            )
        }
        let readingTime: String
        if let reading {
            let at = reading.date.map { CookText.dateTime($0) } ?? reading.timestamp
            readingTime = age.map { "Reading at \(at) (\(DurationText.text($0)) ago)" } ?? "Reading at \(at)"
        } else {
            readingTime = "No reading yet"
        }
        return LivePanelDisplay(
            state: state, badge: badge, channels: channels, readingTime: readingTime,
            showsFirstReadingNote: status == .connected && reading == nil, showsSignedOutNote: status == .signedOut
        )
    }

    /// The state and badge (`panelState`, #297). Connected, the Device is
    /// Live while the shown reading is at most `liveWindow` old; otherwise it
    /// is what `GET /devices` last said, Online or Offline, and "Status
    /// unknown" when that said Live (no longer true here), nothing, or the
    /// Device is not read yet. The badge is the Devices list's text
    /// (`ConnectionText`): "Online · last Reading 2 min 0 s ago".
    public nonisolated static func panelState(
        status: LiveConnectionStatus, readingAt: Date?, now: Date, liveWindow: TimeInterval,
        deviceState: Components.Schemas.DeviceState?
    ) -> (LivePanelState, String) {
        switch status {
        case .connecting: return (.connecting, "Connecting…")
        case .reconnecting: return (.reconnecting, "Reconnecting…")
        case .signedOut: return (.signedOut, "Sign in again")
        case .connected: break
        }
        let state: Components.Schemas.DeviceState?
        if let readingAt, max(0, now.timeIntervalSince(readingAt)) <= liveWindow {
            state = .live
        } else {
            switch deviceState {
            case .online: state = .online
            case .offline: state = .offline
            case .live, nil: state = nil
            }
        }
        let badge = ConnectionText.text(.init(state: state, latestReadingAt: readingAt), now: now)
        let panel: LivePanelState = switch state {
        case .live: .live
        case .online: .online
        case .offline: .offline
        case nil: .unknown
        }
        return (panel, badge)
    }
}

/// Temperatures in the live panel's style. Mirrors apps/web/src/live/format.ts.
public enum LiveText {
    /// A reading in the device's unit: readings arrive in °F, so a celsius
    /// device's are converted. Rounded to one decimal; "—" when the device
    /// sent no value for the channel (an unplugged probe shows blank).
    public static func temperature(_ fahrenheit: Double?, unit: TemperatureUnit) -> String {
        guard let fahrenheit else { return "—" }
        return "\(CookText.number(displayValue(fahrenheit, unit: unit))) \(symbol(unit))"
    }

    /// A °F value in the device's unit, rounded to one decimal as
    /// JavaScript's `Math.round` does (half up), never -0.
    public static func displayValue(_ fahrenheit: Double, unit: TemperatureUnit) -> Double {
        let value = unit == .celsius ? (fahrenheit - 32) * 5 / 9 : fahrenheit
        let rounded = (value * 10 + 0.5).rounded(.down) / 10
        return rounded == 0 ? 0 : rounded
    }

    /// A time of day in the user's locale and time zone, "3:42 PM".
    public static func time(_ date: Date, locale: Locale = .autoupdatingCurrent, timeZone: TimeZone = .autoupdatingCurrent) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, timeZone: timeZone))
    }

    public static func symbol(_ unit: TemperatureUnit) -> String {
        unit == .celsius ? "°C" : "°F"
    }
}
