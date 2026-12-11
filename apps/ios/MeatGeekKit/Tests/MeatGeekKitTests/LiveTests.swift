import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// The live temperatures: `LiveConnection` (a port of
/// apps/web/src/live/live-connection.spec.ts), `LivePanelModel`
/// (live-panel.spec.tsx) and UI test mode's stub hub. The hub and negotiate
/// are fakes, retry waits run on `VirtualClock`, and readings are aged on an
/// injected clock: nothing here waits in real time. A test waits for the
/// connection's background steps with `until`, which re-checks its condition
/// until it holds, and fails naming the wait if it never does.

// MARK: - Fakes

/// How long `until` waits before it calls a wait stuck. One constant, never
/// set per wait, so it cannot be tuned into a timing bet.
let untilHangGuard: Duration = .seconds(30)

/// #658: a gap between two of `until`'s checks longer than this is time the
/// loop did not run, so neither did the work it waits for. A check comes
/// round again in microseconds, and in milliseconds with every suite running.
/// Only a whole test process paused, as on a freshly erased simulator's first
/// run, leaves a gap like this: there every test, even one with no awaits,
/// took about 35 s.
let untilPause: Duration = .seconds(1)

/// Waits until `condition` holds, letting the code under test run between
/// checks. It is a hang guard, not a timing bet: every wait here comes true
/// in well under a second, so one that has not after `untilHangGuard` never
/// will. It records an issue naming `what` and returns, instead of spinning
/// until the test plan's 300 s allowance with no word on which wait stuck.
///
/// #658: only the time the loop kept checking counts toward the guard. A
/// pause of the whole process (`untilPause`) used to use up the guard on its
/// own, and the first check after it failed a wait whose work had not yet
/// had a turn.
@MainActor
func until(
    _ what: String,
    sourceLocation: SourceLocation = #_sourceLocation,
    _ condition: () -> Bool
) async {
    let clock = ContinuousClock()
    let start = clock.now
    await until(what, elapsed: { clock.now - start }, sourceLocation: sourceLocation, condition)
}

/// `until` on a clock the caller gives: `elapsed` is the time since the wait
/// began.
@MainActor
func until(
    _ what: String,
    elapsed: () -> Duration,
    sourceLocation: SourceLocation = #_sourceLocation,
    _ condition: () -> Bool
) async {
    var checking: Duration = .zero
    var last = elapsed()
    while !condition() {
        let now = elapsed()
        let gap = now - last
        last = now
        if gap < untilPause { checking += gap }
        if checking >= untilHangGuard {
            Issue.record("Waited \(untilHangGuard) for \"\(what)\"; it never came true", sourceLocation: sourceLocation)
            return
        }
        await Task.yield()
    }
}

/// Retry waits on a clock the test moves: `sleep(for:)` returns once
/// `advance(by:)` has passed its deadline, and throws when its task is
/// cancelled.
final class VirtualClock: @unchecked Sendable {
    private struct Sleeper {
        let deadline: Duration
        let continuation: CheckedContinuation<Void, any Error>
    }

    private let lock = NSLock()
    private var now: Duration = .zero
    private var sleepers: [UUID: Sleeper] = [:]
    private var cancelledEarly: Set<UUID> = []

    /// The time left on each pending sleep, soonest first.
    var pending: [Duration] {
        lock.withLock { sleepers.values.map { $0.deadline - now }.sorted() }
    }

    var sleep: LiveSleep { { [self] duration in try await self.sleep(for: duration) } }

    func sleep(for duration: Duration) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let cancelled = lock.withLock {
                    if cancelledEarly.remove(id) != nil { return true }
                    sleepers[id] = Sleeper(deadline: now + duration, continuation: continuation)
                    return false
                }
                if cancelled { continuation.resume(throwing: CancellationError()) }
            }
        } onCancel: {
            let sleeper = lock.withLock {
                let sleeper = sleepers.removeValue(forKey: id)
                if sleeper == nil { cancelledEarly.insert(id) }
                return sleeper
            }
            sleeper?.continuation.resume(throwing: CancellationError())
        }
    }

    func advance(by duration: Duration) {
        let due = lock.withLock {
            now += duration
            let due = sleepers.filter { $0.value.deadline <= now }
            for id in due.keys { sleepers.removeValue(forKey: id) }
            return Array(due.values)
        }
        for sleeper in due { sleeper.continuation.resume() }
    }
}

/// A hub the test drives: it records start and stop, and emits what the test
/// tells it to.
@MainActor
final class FakeHub: LiveHub {
    let info: SignalRConnectionInfo
    var failStart = false
    private(set) var starts = 0
    private(set) var stops = 0
    private var temperature: [@MainActor (TemperatureMessage) -> Void] = []
    private var cookStopped: [@MainActor (CookStoppedMessage) -> Void] = []
    private var cookChanged: [@MainActor (CookChangedMessage) -> Void] = []
    private var reconnectingHandlers: [@MainActor () -> Void] = []
    private var reconnectedHandlers: [@MainActor () -> Void] = []
    private var closeHandlers: [@MainActor () -> Void] = []

    init(info: SignalRConnectionInfo) {
        self.info = info
    }

    func onTemperature(_ handler: @escaping @MainActor (TemperatureMessage) -> Void) { temperature.append(handler) }
    func onCookStopped(_ handler: @escaping @MainActor (CookStoppedMessage) -> Void) { cookStopped.append(handler) }
    func onCookChanged(_ handler: @escaping @MainActor (CookChangedMessage) -> Void) { cookChanged.append(handler) }
    func onReconnecting(_ handler: @escaping @MainActor () -> Void) { reconnectingHandlers.append(handler) }
    func onReconnected(_ handler: @escaping @MainActor () -> Void) { reconnectedHandlers.append(handler) }
    func onClose(_ handler: @escaping @MainActor () -> Void) { closeHandlers.append(handler) }

    struct StartFailed: Error {}

    /// `start()` never answers until `stop()`, which makes it throw, as
    /// `SignalRLiveHub.stop()` does (#401: SignalR-Client-Swift retries a
    /// first start that fails without reporting it).
    var hangStart = false
    private var hung: CheckedContinuation<Void, any Error>?

    func start() async throws {
        starts += 1
        if failStart { throw StartFailed() }
        if hangStart {
            try await withCheckedThrowingContinuation { hung = $0 }
        }
    }

    func stop() {
        stops += 1
        hung?.resume(throwing: CancellationError())
        hung = nil
    }

    func emit(_ message: TemperatureMessage) { temperature.forEach { $0(message) } }
    func emit(_ message: CookStoppedMessage) { cookStopped.forEach { $0(message) } }
    func emit(_ message: CookChangedMessage) { cookChanged.forEach { $0(message) } }
    func reconnecting() { reconnectingHandlers.forEach { $0() } }
    func reconnected() { reconnectedHandlers.forEach { $0() } }
    func close() { closeHandlers.forEach { $0() } }
}

/// The hubs a connection built, in order.
@MainActor
final class FakeHubs {
    private(set) var hubs: [FakeHub] = []
    /// Set on the next hub built.
    var failNextStart = false
    /// Set on the next hub built: its start never answers.
    var hangNextStart = false

    var latest: FakeHub? { hubs.last }

    var factory: LiveHubFactory {
        { [self] info in
            let hub = FakeHub(info: info)
            hub.failStart = failNextStart
            hub.hangStart = hangNextStart
            failNextStart = false
            hangNextStart = false
            hubs.append(hub)
            return hub
        }
    }
}

/// `POST /negotiate`: answers from `answers` in turn, then 200s with a token
/// numbered by call. `hold` keeps the next call waiting until `release()`.
@MainActor
final class FakeNegotiate {
    var answers: [NegotiateResult]
    private(set) var calls = 0
    /// Calls that have returned their answer.
    private(set) var answered = 0
    var hold = false
    private var held: CheckedContinuation<Void, Never>?

    init(_ answers: [NegotiateResult] = []) {
        self.answers = answers
    }

    var isHeld: Bool { held != nil }

    func release() {
        held?.resume()
        held = nil
    }

    func callAsFunction() async -> NegotiateResult {
        calls += 1
        let call = calls
        if hold {
            hold = false
            await withCheckedContinuation { held = $0 }
        }
        answered += 1
        return answers.isEmpty ? .ok(LiveFixtures.info(call)) : answers.removeFirst()
    }
}

enum LiveFixtures {
    static func info(_ n: Int) -> SignalRConnectionInfo {
        .init(url: "https://mg.service.signalr.net/client/?hub=temperatureHub", accessToken: "tok-\(n)")
    }

    /// `fixedNow` plus `seconds`, as the API writes a reading's timestamp.
    static func iso(_ seconds: TimeInterval = 0) -> String {
        (try? APIDateTranscoder().encode(fixedNow.addingTimeInterval(seconds))) ?? ""
    }

    static func temperature(
        device: String = "box", at seconds: TimeInterval = 0, smoker: Double? = 225,
        food1: Double? = 150, food2: Double? = nil, food3: Double? = nil, food4: Double? = nil
    ) -> TemperatureMessage {
        TemperatureMessage(
            deviceId: device, timestamp: iso(seconds), smokerTemp: smoker, food1Temp: food1,
            food2Temp: food2, food3Temp: food3, food4Temp: food4,
            enqueuedTimeUtc: fixedNow.addingTimeInterval(seconds)
        )
    }

    static func cookStopped(_ cook: Cook) -> CookStoppedMessage {
        CookStoppedMessage(
            _type: .cookStopped, timestamp: fixedNow, messageId: "6c0f8a43-8d9b-4f4f-9d3e-2b1d7a1f0c11",
            deviceId: cook.deviceId, userId: cook.userId, correlation: .init(id: "req-1"), payload: cook
        )
    }

    static func cookChanged(_ cook: Cook) -> CookChangedMessage {
        CookChangedMessage(
            _type: .cookChanged, timestamp: fixedNow, messageId: "0b7f1c2e-3a4d-4e5f-8a9b-1c2d3e4f5a6b",
            deviceId: cook.deviceId, userId: cook.userId, cookId: cook.id, correlation: .init(id: "inv-1"),
            payload: cook
        )
    }
}

/// A `LiveConnection` on fakes, recording what it reports.
@MainActor
final class ConnectionHarness {
    let hubs = FakeHubs()
    let negotiate: FakeNegotiate
    let clock = VirtualClock()
    private(set) var statuses: [LiveConnectionStatus] = []
    private(set) var connected = 0
    private(set) var temperatures: [TemperatureMessage] = []
    private(set) var cookStops: [CookStoppedMessage] = []
    private(set) var cookChanges: [CookChangedMessage] = []
    private(set) var events: [LiveConnectionEvent] = []
    private(set) var connection: LiveConnection!

    init(_ answers: [NegotiateResult] = []) {
        negotiate = FakeNegotiate(answers)
        connection = LiveConnection(
            negotiate: { [negotiate] in await negotiate() },
            createHub: hubs.factory,
            sleep: clock.sleep,
            handlers: .init(
                onStatus: { [unowned self] in self.statuses.append($0) },
                onConnected: { [unowned self] in self.connected += 1 },
                onTemperature: { [unowned self] in self.temperatures.append($0) },
                onCookStopped: { [unowned self] in self.cookStops.append($0) },
                onCookChanged: { [unowned self] in self.cookChanges.append($0) },
                onEvent: { [unowned self] in self.events.append($0) }
            )
        )
    }

    var status: LiveConnectionStatus? { statuses.last }

    /// Starts the connection and waits until its first hub has started.
    func open() async {
        connection.start()
        await until("connected") { status == .connected }
    }

    /// Waits for the retry task to start sleeping `delay`, moves the clock
    /// past it, and waits until that retry's negotiate is called.
    func retry(after delay: Duration, thenCalls calls: Int) async {
        await until("the retry wait") { clock.pending == [delay] }
        clock.advance(by: delay)
        await until("negotiate call \(calls)") { negotiate.calls >= calls }
        #expect(negotiate.calls == calls)
    }
}

// MARK: - until

@Suite("until: the hang guard counts only the time it kept checking")
@MainActor
struct UntilTests {
    @Test("#658: a pause of the whole process uses up none of the guard: the wait still comes true after it")
    func pauseIsNotAHang() async {
        let now = Box(Duration.zero)
        var checks = 0
        await until("the work after a pause", elapsed: { now.value }) {
            checks += 1
            // The process pauses for 40 s before the second check.
            if checks == 2 { now.value += .seconds(40) }
            return checks == 4
        }
        #expect(checks == 4)
    }

    @Test("a wait that keeps checking and never comes true records an issue once the guard is used up")
    func hangIsReported() async {
        let now = Box(Duration.zero)
        var checks = 0
        await withKnownIssue {
            await until("a hung wait", elapsed: { now.value }) {
                checks += 1
                now.value += .milliseconds(500)
                return false
            }
        } matching: { issue in
            issue.comments.contains { $0.rawValue.contains("Waited 30.0 seconds for \"a hung wait\"") }
        }
        // 60 checks of 0.5 s each use up 30 s.
        #expect(checks == 60)
    }

    @Test("pauses between checks do not count, but the checking around them does")
    func checkingAroundPausesCounts() async {
        let now = Box(Duration.zero)
        var checks = 0
        await withKnownIssue {
            await until("a hung wait with pauses", elapsed: { now.value }) {
                checks += 1
                now.value += checks.isMultiple(of: 10) ? .seconds(60) : .milliseconds(500)
                return false
            }
        }
        // Every tenth gap is a pause: 60 counted gaps of 0.5 s need 66 checks.
        #expect(checks == 66)
    }

    @Test("a gap of exactly untilPause is a pause and does not count")
    func gapOfUntilPauseIsAPause() async {
        let now = Box(Duration.zero)
        var checks = 0
        await withKnownIssue {
            await until("a hung wait with 1 s gaps", elapsed: { now.value }) {
                checks += 1
                now.value += checks.isMultiple(of: 2) ? untilPause : .milliseconds(500)
                return false
            }
        }
        // Only the odd checks' 0.5 s gaps count: 60 of them need 119 checks.
        // Were a 1 s gap counted, 20 pairs of 1.5 s would end it at check 40.
        #expect(checks == 119)
    }
}

// MARK: - LiveConnection

@Suite("LiveConnection")
@MainActor
struct LiveConnectionTests {
    @Test("negotiates, builds the hub from the negotiate answer, starts it, then reports connected")
    func connects() async throws {
        let c = ConnectionHarness()
        c.connection.start()
        #expect(c.statuses == [.connecting])
        await until("connected") { c.status == .connected }

        #expect(c.negotiate.calls == 1)
        #expect(c.hubs.hubs.count == 1)
        let hub = try #require(c.hubs.latest)
        #expect(hub.info == LiveFixtures.info(1))
        #expect(hub.starts == 1)
        #expect(c.statuses == [.connecting, .connected])
        #expect(c.connected == 1)

        let reading = LiveFixtures.temperature()
        hub.emit(reading)
        #expect(c.temperatures == [reading])
        c.connection.stop()
    }

    @Test("reports an automatic reconnect, and calls onConnected again after it")
    func automaticReconnect() async throws {
        let c = ConnectionHarness()
        await c.open()
        let hub = try #require(c.hubs.latest)

        hub.reconnecting()
        #expect(c.status == .reconnecting)
        hub.reconnected()
        #expect(c.status == .connected)
        #expect(c.connected == 2)
        #expect(c.negotiate.calls == 1)
        c.connection.stop()
    }

    @Test("after a close, negotiates again 2 s later and starts a new connection with the new token")
    func closeThenNegotiateAgain() async throws {
        let c = ConnectionHarness()
        await c.open()
        try #require(c.hubs.latest).close()
        #expect(c.status == .reconnecting)
        await until("the retry wait") { c.clock.pending == [.seconds(2)] }

        c.clock.advance(by: .milliseconds(1_999))
        #expect(c.clock.pending == [.milliseconds(1)])
        #expect(c.negotiate.calls == 1)
        c.clock.advance(by: .milliseconds(1))
        await until("the second connection") { c.connected >= 2 }
        #expect(c.connected == 2)

        #expect(c.negotiate.calls == 2)
        #expect(c.hubs.hubs.count == 2)
        #expect(c.hubs.latest?.info.accessToken == "tok-2")
        #expect(c.hubs.latest?.starts == 1)
        #expect(c.status == .connected)
        c.connection.stop()
    }

    @Test("retries a failing negotiate (429, 503, network) after 2, 5, 10, then every 30 s")
    func backoff() async throws {
        let c = ConnectionHarness([
            .failed(status: 503), .failed(status: 429), .failed(status: 503),
            .failed(status: nil), .failed(status: 500), .failed(status: 503),
        ])
        c.connection.start()
        await until("the first retry wait") { c.clock.pending.count == 1 }
        #expect(c.negotiate.calls == 1)
        #expect(c.status == .reconnecting)

        let steps: [(Duration, Int)] = [
            (.seconds(2), 2), (.seconds(5), 3), (.seconds(10), 4), (.seconds(30), 5), (.seconds(30), 6), (.seconds(30), 7),
        ]
        for (delay, callsAfter) in steps {
            #expect(c.clock.pending == [delay], "waiting before call \(callsAfter)")
            c.clock.advance(by: delay - .milliseconds(1))
            #expect(c.negotiate.calls == callsAfter - 1)
            c.clock.advance(by: .milliseconds(1))
            await until("negotiate call \(callsAfter) answered") {
                c.negotiate.calls >= callsAfter && (c.clock.pending.count == 1 || c.status == .connected)
            }
            #expect(c.negotiate.calls == callsAfter)
        }
        await until("connected") { c.status == .connected }
        #expect(c.hubs.hubs.count == 1)
        #expect(c.clock.pending.isEmpty)
        c.connection.stop()
    }

    @Test("starts the backoff over after a successful connection")
    func resetAfterSuccess() async throws {
        let c = ConnectionHarness([.failed(status: 503), .failed(status: 503)])
        c.connection.start()
        await until("retry 1") { c.clock.pending == [.seconds(2)] }
        c.clock.advance(by: .seconds(2))
        await until("retry 2") { c.clock.pending == [.seconds(5)] }
        c.clock.advance(by: .seconds(5))
        await until("connected") { c.status == .connected }

        try #require(c.hubs.latest).close()
        await c.retry(after: .seconds(2), thenCalls: 4)
        await until("connected again") { c.connected >= 2 }
        #expect(c.connected == 2)
        c.connection.stop()
    }

    @Test("a hub that fails to start is retried like a close")
    func failedStart() async throws {
        let c = ConnectionHarness()
        c.hubs.failNextStart = true
        c.connection.start()
        await until("the retry wait") { c.clock.pending == [.seconds(2)] }
        #expect(c.hubs.hubs.count == 1)
        #expect(c.status == .reconnecting)

        c.clock.advance(by: .seconds(2))
        await until("connected") { c.status == .connected }
        #expect(c.hubs.hubs.count == 2)
        c.connection.stop()
    }

    @Test("a 401 from negotiate reports signed-out and stops retrying")
    func unauthorized() async {
        let c = ConnectionHarness([.failed(status: 401)])
        c.connection.start()
        await until("signed out") { c.status == .signedOut }
        #expect(c.clock.pending.isEmpty)
        c.clock.advance(by: .seconds(120))
        #expect(c.negotiate.calls == 1)
        #expect(c.hubs.hubs.isEmpty)
    }

    @Test("a 401 when negotiating again after a close also stops")
    func unauthorizedAfterClose() async throws {
        let c = ConnectionHarness()
        await c.open()
        c.negotiate.answers = [.failed(status: 401)]
        try #require(c.hubs.latest).close()
        await c.retry(after: .seconds(2), thenCalls: 2)
        await until("signed out") { c.status == .signedOut }
        #expect(c.clock.pending.isEmpty)
        c.clock.advance(by: .seconds(120))
        #expect(c.negotiate.calls == 2)
    }

    @Test("stop() stops the hub, cancels a pending retry, and ignores later callbacks")
    func stop() async throws {
        let c = ConnectionHarness()
        await c.open()
        let hub = try #require(c.hubs.latest)
        c.connection.stop()
        #expect(hub.stops == 1)

        hub.emit(LiveFixtures.temperature())
        hub.close()
        hub.reconnecting()
        #expect(c.temperatures.isEmpty)
        #expect(c.clock.pending.isEmpty)
        #expect(c.statuses == [.connecting, .connected])
        // #434: a stop is in the log, once, so a log that ends never hides one.
        c.connection.stop()
        #expect(c.events.last == .stopped)
        #expect(c.events.filter { $0 == .stopped }.count == 1)
        #expect(LiveConnectionEvent.stopped.description == "stopped")

        let d = ConnectionHarness([.failed(status: 503)])
        d.connection.start()
        await until("the retry wait") { d.clock.pending.count == 1 }
        d.connection.stop()
        #expect(d.clock.pending.isEmpty)
        d.clock.advance(by: .seconds(60))
        #expect(d.negotiate.calls == 1)
        d.connection.stop()
    }

    @Test("stop() during negotiate never builds a hub")
    func stopDuringNegotiate() async {
        let c = ConnectionHarness()
        c.negotiate.hold = true
        c.connection.start()
        await until("negotiate in flight") { c.negotiate.isHeld }
        c.connection.stop()
        c.negotiate.release()
        // The connection reads the answer in the same main-actor job.
        await until("negotiate answered") { c.negotiate.answered >= 1 }
        #expect(c.negotiate.answered == 1)
        #expect(c.negotiate.calls == 1)
        #expect(c.hubs.hubs.isEmpty)
        #expect(c.statuses == [.connecting])
    }

    @Test("ignores a replaced connection")
    func replaced() async throws {
        let c = ConnectionHarness()
        await c.open()
        let first = try #require(c.hubs.latest)
        first.close()
        await c.retry(after: .seconds(2), thenCalls: 2)
        await until("the second connection") { c.connected >= 2 }
        #expect(c.connected == 2)

        first.emit(LiveFixtures.temperature())
        first.emit(LiveFixtures.cookChanged(CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")))
        first.reconnecting()
        first.close()
        #expect(c.temperatures.isEmpty)
        #expect(c.cookChanges.isEmpty)
        #expect(c.status == .connected)

        // The current hub's cook_changed is handed on.
        let second = try #require(c.hubs.latest)
        second.emit(LiveFixtures.cookChanged(CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")))
        #expect(c.cookChanges.map(\.cookId) == ["c1"])
        #expect(c.clock.pending.isEmpty)
        c.connection.stop()
    }

    @Test("#401: a hub start that never answers is given up 20 s after negotiate began, and a new connection follows")
    func hungStart() async throws {
        let c = ConnectionHarness()
        c.hubs.hangNextStart = true
        c.connection.start()
        await until("the start in flight") { c.hubs.latest?.starts == 1 }
        await until("the start deadline") { c.clock.pending == [LiveConnection.startTimeout] }
        c.clock.advance(by: LiveConnection.startTimeout - .milliseconds(1))
        #expect(c.status == .connecting)

        c.clock.advance(by: .milliseconds(1))
        await until("given up") { c.status == .reconnecting }
        let first = try #require(c.hubs.latest)
        #expect(first.stops == 1)
        await c.retry(after: .seconds(2), thenCalls: 2)
        await until("connected") { c.status == .connected }
        #expect(c.hubs.hubs.count == 2)
        #expect(c.hubs.latest?.info.accessToken == "tok-2")
        #expect(c.statuses == [.connecting, .reconnecting, .connected])
        #expect(c.connected == 1)
        #expect(c.clock.pending.isEmpty)

        // The abandoned hub's late callbacks change nothing.
        first.emit(LiveFixtures.temperature())
        first.close()
        #expect(c.temperatures.isEmpty)
        #expect(c.status == .connected)
        #expect(c.events == [
            .negotiating, .negotiated, .starting, .gaveUp(after: LiveConnection.startTimeout),
            .retrying(after: .seconds(2)), .negotiating, .negotiated, .starting, .started,
        ])
        c.connection.stop()
    }

    @Test("#401: a negotiate that never answers is given up 20 s after it began, and negotiate runs again")
    func hungNegotiate() async throws {
        let c = ConnectionHarness()
        c.negotiate.hold = true
        c.connection.start()
        await until("negotiate in flight") { c.negotiate.isHeld }
        await until("the start deadline") { c.clock.pending == [LiveConnection.startTimeout] }
        c.clock.advance(by: LiveConnection.startTimeout)
        await until("given up") { c.status == .reconnecting }
        await c.retry(after: .seconds(2), thenCalls: 2)
        await until("connected") { c.status == .connected }
        #expect(c.hubs.hubs.count == 1)
        #expect(c.hubs.latest?.info.accessToken == "tok-2")

        // The first negotiate answering late builds no hub.
        c.negotiate.release()
        await until("the late answer") { c.negotiate.answered >= 2 }
        #expect(c.hubs.hubs.count == 1)
        #expect(c.status == .connected)
        #expect(c.clock.pending.isEmpty)
        c.connection.stop()
    }

    @Test("#401: reports each step of a failed attempt and its retry")
    func events() async throws {
        let c = ConnectionHarness([.failed(status: 503)])
        c.connection.start()
        await c.retry(after: .seconds(2), thenCalls: 2)
        await until("connected") { c.status == .connected }
        try #require(c.hubs.latest).close()
        await c.retry(after: .seconds(2), thenCalls: 3)
        await until("connected again") { c.connected >= 2 }
        #expect(c.events == [
            .negotiating, .negotiateFailed(status: 503), .retrying(after: .seconds(2)),
            .negotiating, .negotiated, .starting, .started,
            .closed, .retrying(after: .seconds(2)),
            .negotiating, .negotiated, .starting, .started,
        ])
        #expect(LiveConnectionEvent.negotiateFailed(status: nil).description == "negotiate failed: no answer")
        #expect(LiveConnectionEvent.gaveUp(after: .seconds(20)).description
            == "no connection 20 s after negotiate began: stopped it")
        c.connection.stop()
    }

    @Test("#401: a start error is logged without the URL a URLError carries")
    func startErrorReason() {
        let url = URL(string: "https://example.service.signalr.net/client/?hub=cooks&id=secret-connection-id")!
        let error = URLError(.timedOut, userInfo: [NSURLErrorFailingURLErrorKey: url, NSURLErrorFailingURLStringErrorKey: url.absoluteString])
        let reason = LiveConnectionEvent.reason(error)
        #expect(reason == "\(NSURLErrorDomain) \(URLError.Code.timedOut.rawValue)")
        #expect(!reason.contains("signalr.net"))
        #expect(!reason.contains("secret-connection-id"))
        #expect(LiveConnectionEvent.reason(FakeHub.StartFailed()) == "StartFailed()")
    }

    @Test("the retry delays are RETRY_DELAYS_MS")
    func delays() {
        #expect(LiveConnection.retryDelays == [.seconds(2), .seconds(5), .seconds(10), .seconds(30)])
    }
}

// MARK: - Connection log

@Suite("LiveConnectionLog")
@MainActor
struct LiveConnectionLogTests {
    @Test("#401: on only when the launch sets MEATGEEK_LIVE_LOG=1")
    func environment() {
        #expect(LiveConnectionLog.from(environment: ["MEATGEEK_LIVE_LOG": "1"], now: { fixedNow }) != nil)
        #expect(LiveConnectionLog.from(environment: ["MEATGEEK_LIVE_LOG": "0"], now: { fixedNow }) == nil)
        #expect(LiveConnectionLog.from(environment: [:], now: { fixedNow }) == nil)
    }

    @Test("#401: each line has its time since the first line and its source; the oldest lines go past the capacity")
    func lines() {
        let now = Box(fixedNow)
        let log = LiveConnectionLog(now: { now.value })
        log.append("cook screen", .negotiating)
        now.value = fixedNow.addingTimeInterval(1.5)
        log.append("lock screen", .negotiateFailed(status: 503))
        #expect(log.text == "+0.0 s cook screen: negotiate\n+1.5 s lock screen: negotiate failed: HTTP 503")

        for _ in 0..<LiveConnectionLog.capacity { log.append("cook screen", .started) }
        #expect(log.lines.count == LiveConnectionLog.capacity)
        #expect(log.lines.allSatisfy { $0.hasSuffix("cook screen: hub started") })
    }

    @Test("#401: the cook screen's connection writes its steps to the log")
    func panel() async {
        let p = PanelHarness()
        p.log = LiveConnectionLog(now: { fixedNow })
        await p.open()
        #expect(p.model.connectionLog?.lines == [
            "+0.0 s cook screen: negotiate", "+0.0 s cook screen: negotiate answered",
            "+0.0 s cook screen: hub start", "+0.0 s cook screen: hub started",
        ])
        p.model.disappear()
    }
}

// MARK: - Text

@Suite("Live text")
struct LiveTextTests {
    @Test("°F as sent, rounded to one decimal; °C converted; — for no value")
    func temperature() {
        #expect(LiveText.temperature(225.04, unit: .fahrenheit) == "225 °F")
        #expect(LiveText.temperature(98.6, unit: .fahrenheit) == "98.6 °F")
        #expect(LiveText.temperature(98.65, unit: .fahrenheit) == "98.7 °F")
        #expect(LiveText.temperature(212, unit: .celsius) == "100 °C")
        #expect(LiveText.temperature(32, unit: .celsius) == "0 °C")
        #expect(LiveText.temperature(31.99, unit: .celsius) == "0 °C") // -0.005… rounds to -0, shown as 0
        #expect(LiveText.temperature(nil, unit: .fahrenheit) == "—")
        #expect(LiveText.temperature(nil, unit: .celsius) == "—")
    }

    @Test("rounds half up, as Math.round does")
    func halfUp() {
        #expect(LiveText.displayValue(-0.25, unit: .fahrenheit) == -0.2)
        #expect(LiveText.displayValue(0.25, unit: .fahrenheit) == 0.3)
    }

    @Test("#297: the state and badge for each connection status, Device state and reading age")
    func panelState() {
        func state(
            _ status: LiveConnectionStatus, age: TimeInterval?, device: Components.Schemas.DeviceState? = nil
        ) -> (LivePanelState, String) {
            LivePanelModel.panelState(
                status: status, readingAt: age.map { fixedNow.addingTimeInterval(-$0) }, now: fixedNow,
                liveWindow: 90, deviceState: device
            )
        }
        #expect(state(.connecting, age: 0) == (.connecting, "Connecting…"))
        #expect(state(.reconnecting, age: 0, device: .live) == (.reconnecting, "Reconnecting…"))
        #expect(state(.signedOut, age: nil) == (.signedOut, "Sign in again"))
        // Live on the reading alone, up to 3 × the interval, whatever the list said.
        #expect(state(.connected, age: 90, device: .offline) == (.live, "Live · last Reading 1 min 30 s ago"))
        #expect(state(.connected, age: 0) == (.live, "Live · last Reading 0 s ago"))
        // Older: what GET /devices said, Online or Offline.
        #expect(state(.connected, age: 91, device: .online) == (.online, "Online · last Reading 1 min 31 s ago"))
        #expect(state(.connected, age: 91, device: .offline) == (.offline, "Offline · last Reading 1 min 31 s ago"))
        #expect(state(.connected, age: nil, device: .online) == (.online, "Online · no Readings yet"))
        #expect(state(.connected, age: nil, device: .offline) == (.offline, "Offline · no Readings yet"))
        // The list said Live (no longer true here) or nothing: Status unknown.
        #expect(state(.connected, age: 91, device: .live) == (.unknown, "Status unknown · last Reading 1 min 31 s ago"))
        #expect(state(.connected, age: 91) == (.unknown, "Status unknown · last Reading 1 min 31 s ago"))
        #expect(state(.connected, age: nil) == (.unknown, "Status unknown"))
    }
}

// MARK: - LivePanelModel

/// A live panel for an active cook on "box", over a stub whose negotiate and
/// current reading the test controls.
@MainActor
final class PanelHarness {
    let hubs = FakeHubs()
    let clock = VirtualClock()
    let negotiations = Box(0)
    let backfills = Box(0)
    /// What `GET /temperatures/current/box` answers; nil: 404 NO_READINGS.
    let current = Box<TemperatureReading?>(nil)
    let negotiateStatus = Box<Int?>(nil)
    let now = Box(fixedNow)
    var device: Device
    let cook: Cook
    private(set) var stoppedCooks: [Cook] = []
    private(set) var session: SessionModel!
    private(set) var model: LivePanelModel!
    /// #297: re-reads the Device; nil, the panel never re-reads.
    var rereadDevice: (@MainActor () async -> Void)?
    /// #401: the connection log the services carry; nil, as in the real app.
    var log: LiveConnectionLog?
    /// #597: what the panel records.
    let metrics = RecordingMetrics()

    init(cook: Cook = CookFixtures.cook("cook-1", device: "box", status: .active), configuration: Components.Schemas.DeviceConfiguration? = nil) {
        self.cook = cook
        device = Device(
            id: "box", userId: "tid:oid", name: "Brisket Box", model: "MeatGeek V1", isActive: true,
            configuration: configuration
        )
    }

    func api() -> StubAPI {
        var api = StubAPI()
        let (negotiations, backfills, current, negotiateStatus) = (negotiations, backfills, current, negotiateStatus)
        api.negotiateHandler = { _ in
            negotiations.value += 1
            switch negotiateStatus.value {
            case 401?:
                return .unauthorized(DeviceFixtures.unauthorized)
            case let status?:
                return .undocumented(statusCode: status, .init())
            case nil:
                return .ok(.init(body: .json(LiveFixtures.info(negotiations.value))))
            }
        }
        api.getCurrentTemperaturesHandler = { input in
            backfills.value += 1
            guard input.path.deviceId == "box", let reading = current.value else {
                return .notFound(.init(body: .json(CookFixtures.error(.noReadings, "No readings"))))
            }
            return .ok(.init(body: .json(reading)))
        }
        return api
    }

    /// Signs in, makes the model, shows the screen, and waits until its first
    /// hub has started and the first backfill has answered.
    func open() async {
        await signIn()
        model.appear()
        await until("connected and backfilled") { model.status == .connected && model.backfillsAnswered >= 1 }
        #expect(model.backfillsAnswered == 1)
    }

    /// Signs in and makes the model; the screen is not shown yet.
    func signIn() async {
        session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api())
        await session.restore()
        let now = self.now
        model = LivePanelModel(
            cook: cook,
            session: session,
            device: { [unowned self] in self.device },
            services: LiveServices(
                createHub: hubs.factory, sleep: clock.sleep, deviceRereadSleep: clock.sleep, log: log, metrics: metrics
            ),
            now: { now.value },
            rereadDevice: rereadDevice,
            onCookStopped: { [unowned self] in self.stoppedCooks.append($0) }
        )
    }

    var hub: FakeHub { hubs.latest! }
    var display: LivePanelDisplay { model.display() }

    func channel(_ channel: LiveChannel) -> String? {
        display.channels.first { $0.channel == channel }?.text
    }
}

@Suite("LivePanelModel")
@MainActor
struct LivePanelModelTests {
    @Test("the first-reading note until the first reading, then live with the pushed values of the cook's device only")
    func firstReadingThenLive() async {
        let p = PanelHarness()
        p.device.liveness = .init(state: .online, latestReadingAt: nil)
        await p.open()
        #expect(p.display.state == .online)
        #expect(p.display.badge == "Online · no Readings yet")
        #expect(p.display.showsFirstReadingNote)
        #expect(LivePanelModel.firstReadingNote.contains("up to about 20 s"))
        #expect(p.channel(.smoker) == "—")
        #expect(p.display.readingTime == "No reading yet")
        #expect(p.negotiations.value == 1)
        #expect(p.backfills.value == 1)
        #expect(p.hub.info.accessToken == "tok-1")

        p.hub.emit(LiveFixtures.temperature(device: "kettle", smoker: 999))
        #expect(p.display.state == .online)
        #expect(p.channel(.smoker) == "—")

        p.hub.emit(LiveFixtures.temperature(smoker: 225.04, food1: 150, food3: 98.6))
        #expect(p.display.state == .live)
        #expect(p.display.badge == "Live · last Reading 0 s ago")
        #expect(p.display.channels.map(\.label) == ["Smoker", "Food 1", "Food 2", "Food 3", "Food 4"])
        #expect(p.display.channels.map(\.text) == ["225 °F", "150 °F", "—", "98.6 °F", "—"])
        #expect(!p.display.showsFirstReadingNote)

        p.hub.emit(LiveFixtures.temperature(at: 1, smoker: 231, food1: nil))
        #expect(p.channel(.smoker) == "231 °F")
        #expect(p.channel(.food1) == "—")
        p.model.disappear()
    }

    @Test("readings in a celsius device's unit")
    func celsius() async {
        let p = PanelHarness(configuration: .init(temperatureUnit: .celsius))
        await p.open()
        p.hub.emit(LiveFixtures.temperature(smoker: 212, food1: 32))
        #expect(p.channel(.smoker) == "100 °C")
        #expect(p.channel(.food1) == "0 °C")
        p.model.disappear()
    }

    func cook(smokerTarget: Double?) -> Cook {
        var cook = CookFixtures.cook("cook-1", device: "box", status: .active)
        cook.smokerTarget = smokerTarget
        cook.cuts = [CookFixtures.cut(._1)]
        return cook
    }

    @Test("the smoker shows the Smoker Target beside a reading, in the device's unit; the probes show none")
    func targets() async {
        let p = PanelHarness(cook: cook(smokerTarget: 225), configuration: .init(temperatureUnit: .celsius))
        await p.open()
        // No reading yet: every channel looks as it does without a target.
        #expect(p.display.channels.allSatisfy { $0.target == nil })

        p.hub.emit(LiveFixtures.temperature(smoker: 212, food1: 150, food2: nil, food3: 98.6))
        let channels = p.display.channels
        #expect(channels.map(\.text) == ["100 °C", "65.6 °C", "—", "37 °C", "—"])
        #expect(channels.map(\.target) == ["Target 107.2 °C", nil, nil, nil, nil])
        p.model.disappear()
    }

    @Test("the Smoker Target in °F on a fahrenheit device, or one not read yet")
    func targetsFahrenheit() async {
        let p = PanelHarness(cook: cook(smokerTarget: 225.5))
        await p.open()
        p.hub.emit(LiveFixtures.temperature(smoker: 225, food1: 150))
        #expect(p.display.channels.map(\.target) == ["Target 225.5 °F", nil, nil, nil, nil])
        p.model.disappear()
    }

    @Test("the cook as re-read replaces the Smoker Target; another cook's does not")
    func cookChanged() async {
        let p = PanelHarness(cook: cook(smokerTarget: nil))
        await p.open()
        p.hub.emit(LiveFixtures.temperature(smoker: 225, food1: 204))
        func smoker() -> LivePanelDisplay.Channel { p.display.channels[0] }
        #expect(smoker().target == nil)

        p.model.cookChanged(cook(smokerTarget: 250))
        #expect(smoker().target == "Target 250 °F")
        #expect(p.model.smokerTarget == 250)

        var other = cook(smokerTarget: 300)
        other.id = "cook-2"
        p.model.cookChanged(other)
        #expect(smoker().target == "Target 250 °F")
        p.model.disappear()
    }

    @Test("the reading time and its age, on the injected clock")
    func readingTime() async {
        let p = PanelHarness(configuration: .init(pollingInterval: 10))
        await p.open()
        p.hub.emit(LiveFixtures.temperature(at: -12))
        #expect(p.display.readingTime == "Reading at \(CookText.dateTime(fixedNow.addingTimeInterval(-12))) (12 s ago)")
        p.now.value = fixedNow.addingTimeInterval(1)
        #expect(p.display.readingTime.hasSuffix("(13 s ago)"))
        p.model.disappear()
    }

    @Test("live, the Device's Online or Offline once older than 3 × pollingInterval, live again on a new reading")
    func notLive() async {
        let p = PanelHarness(configuration: .init(pollingInterval: 10))
        p.device.liveness = .init(state: .live, latestReadingAt: fixedNow)
        await p.open()
        #expect(p.model.liveWindow == 30)
        p.hub.emit(LiveFixtures.temperature())
        #expect(p.display.state == .live)

        p.now.value = fixedNow.addingTimeInterval(30)
        #expect(p.display.state == .live)
        p.now.value = fixedNow.addingTimeInterval(31)
        // The list read said Live, no longer true here.
        #expect(p.display.state == .unknown)
        #expect(p.display.badge == "Status unknown · last Reading 31 s ago")
        p.device.liveness = .init(state: .offline, latestReadingAt: fixedNow)
        #expect(p.display.state == .offline)
        #expect(p.display.badge == "Offline · last Reading 31 s ago")
        #expect(!p.display.showsFirstReadingNote)

        p.hub.emit(LiveFixtures.temperature(at: 31))
        #expect(p.display.state == .live)
        #expect(p.display.badge == "Live · last Reading 0 s ago")
        p.model.disappear()
    }

    @Test("#297: while connected and not Live, re-reads the Device every 30 s; never while Live")
    func rereadsDevice() async {
        let p = PanelHarness(configuration: .init(pollingInterval: 10))
        let rereads = Box(0)
        p.rereadDevice = { [unowned p] in
            rereads.value += 1
            p.device.liveness = .init(state: .online, latestReadingAt: nil)
        }
        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(), smokerTemp: 225)
        await p.open()
        await until("the backfill shown") { p.display.state == .live }
        await until("the re-read wait") { p.clock.pending == [.seconds(30)] }

        // Live at 30 s: no re-read, and the next wait begins.
        p.now.value = fixedNow.addingTimeInterval(30)
        p.clock.advance(by: .seconds(30))
        await until("the next wait") { p.clock.pending == [.seconds(30)] }
        #expect(rereads.value == 0)

        // Not Live at 60 s: re-read, and the badge says what it answered.
        p.now.value = fixedNow.addingTimeInterval(60)
        #expect(p.display.state == .unknown)
        p.clock.advance(by: .seconds(30))
        await until("the re-read") { p.model.deviceRereads == 1 }
        #expect(rereads.value == 1)
        #expect(p.display.state == .online)
        #expect(p.display.badge == "Online · last Reading 1 min 0 s ago")
        await until("the next wait") { p.clock.pending == [.seconds(30)] }

        p.model.disappear()
        await until("no wait left") { p.clock.pending.isEmpty }
        #expect(rereads.value == 1)
    }

    @Test("a 30 s polling interval (a 90 s live window) when the device sets none, or is not read yet")
    func defaultInterval() async {
        let p = PanelHarness()
        await p.open()
        #expect(p.model.liveWindow == 90)
        p.hub.emit(LiveFixtures.temperature())
        p.now.value = fixedNow.addingTimeInterval(90)
        #expect(p.display.state == .live)
        p.now.value = fixedNow.addingTimeInterval(100)
        #expect(p.display.badge == "Status unknown · last Reading 1 min 40 s ago")
        p.model.disappear()
    }

    @Test("stale with Reconnecting… during an automatic reconnect, then live again after a backfill")
    func reconnecting() async {
        let p = PanelHarness()
        await p.open()
        p.hub.emit(LiveFixtures.temperature(smoker: 225))
        #expect(p.display.state == .live)

        p.hub.reconnecting()
        #expect(p.display.state == .reconnecting)
        #expect(p.display.badge == "Reconnecting…")
        #expect(p.channel(.smoker) == "225 °F")

        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(1), smokerTemp: 240)
        p.hub.reconnected()
        await until("the backfilled reading") { p.channel(.smoker) == "240 °F" }
        #expect(p.backfills.value == 2)
        #expect(p.display.state == .live)
        #expect(p.negotiations.value == 1)
        p.model.disappear()
    }

    @Test("the backfilled reading on connect; an older backfill never replaces a newer push")
    func backfill() async {
        let p = PanelHarness()
        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(), smokerTemp: 210, food2Temp: 120)
        await p.open()
        await until("the backfill shown") { p.channel(.smoker) == "210 °F" }
        #expect(p.channel(.food2) == "120 °F")
        #expect(p.display.state == .live)

        p.hub.emit(LiveFixtures.temperature(at: 5, smoker: 215))
        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(), smokerTemp: 1)
        p.hub.reconnected()
        await until("the second backfill applied") { p.model.backfillsAnswered >= 2 }
        #expect(p.model.backfillsAnswered == 2)
        #expect(p.channel(.smoker) == "215 °F")
        p.model.disappear()
    }

    @Test("after a close, negotiates again and backfills on the new connection")
    func closeThenNewConnection() async {
        let p = PanelHarness()
        await p.open()
        p.hub.close()
        #expect(p.display.badge == "Reconnecting…")
        await until("the retry wait") { p.clock.pending == [.seconds(2)] }

        p.clock.advance(by: .seconds(2))
        await until("the second connection, backfilled") { p.hubs.hubs.count >= 2 && p.model.backfillsAnswered >= 2 }
        #expect(p.hubs.hubs.count == 2)
        #expect(p.model.backfillsAnswered == 2)
        #expect(p.negotiations.value == 2)
        #expect(p.hub.info.accessToken == "tok-2")
        await until("connected") { p.model.status == .connected }
        #expect(p.display.state == .unknown)
        #expect(p.display.showsFirstReadingNote)
        p.model.disappear()
    }

    @Test("a 503 from negotiate is retried; a 401 says Sign in again, stops, and ends the session")
    func negotiateFailures() async {
        let p = PanelHarness()
        p.negotiateStatus.value = 503
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: p.api())
        await session.restore()
        let model = LivePanelModel(
            cook: p.cook, session: session, device: { nil },
            services: LiveServices(createHub: p.hubs.factory, sleep: p.clock.sleep, metrics: NoAppMetrics()), now: { fixedNow }
        )
        model.appear()
        await until("the retry wait") { p.clock.pending == [.seconds(2)] }
        #expect(model.display().badge == "Reconnecting…")

        p.negotiateStatus.value = 401
        p.clock.advance(by: .seconds(2))
        await until("signed out") { model.status == .signedOut }
        #expect(model.display().badge == "Sign in again")
        #expect(model.display().state == .signedOut)
        #expect(model.display().showsSignedOutNote)
        #expect(session.state == DeviceFixtures.ended)
        #expect(p.clock.pending.isEmpty)
        #expect(p.negotiations.value == 2)
        #expect(p.hubs.hubs.isEmpty)
    }

    @Test("cook_stopped for this cook stops the connection and ends the cook; another cook's is ignored")
    func cookStopped() async {
        let p = PanelHarness()
        await p.open()
        let hub = p.hub

        var other = CookFixtures.cook("cook-2", device: "box")
        other.status = .completed
        hub.emit(LiveFixtures.cookStopped(other))
        #expect(hub.stops == 0)
        #expect(p.stoppedCooks.isEmpty)
        #expect(p.model.stoppedCook == nil)

        var stopped = p.cook
        stopped.status = .completed
        stopped.endTime = fixedNow
        hub.emit(LiveFixtures.cookStopped(stopped))
        #expect(hub.stops == 1)
        #expect(p.stoppedCooks == [stopped])
        #expect(p.model.stoppedCook == stopped)
        #expect(!p.model.isConnected)

        // Ended: coming back to the screen opens nothing.
        p.model.disappear()
        p.model.appear()
        #expect(p.hubs.hubs.count == 1)
    }

    @Test("background stops the connection; foreground opens a new one and backfills")
    func backgroundAndForeground() async {
        let p = PanelHarness()
        await p.open()
        let first = p.hub
        p.hub.emit(LiveFixtures.temperature(smoker: 225))

        p.model.setScenePhase(.background)
        #expect(first.stops == 1)
        #expect(!p.model.isConnected)
        first.emit(LiveFixtures.temperature(at: 1, smoker: 999))
        #expect(p.channel(.smoker) == "225 °F")

        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(2), smokerTemp: 230)
        p.model.setScenePhase(.active)
        #expect(p.model.status == .connecting)
        await until("the new connection, backfilled") { p.model.status == .connected && p.model.backfillsAnswered >= 2 }
        #expect(p.model.backfillsAnswered == 2)
        #expect(p.channel(.smoker) == "230 °F")
        #expect(p.negotiations.value == 2)
        #expect(p.hubs.hubs.count == 2)
        #expect(p.model.connectionsOpened == 2)
        #expect(p.hub.info.accessToken == "tok-2")

        // A second activation while connected opens nothing more.
        p.model.setScenePhase(.active)
        #expect(p.model.connectionsOpened == 2)
        p.model.disappear()
        #expect(p.hub.stops == 1)
    }

    @Test("connects only while the screen shows and the app is active")
    func visibility() async {
        let p = PanelHarness()
        await p.open()
        p.model.disappear()
        #expect(p.hub.stops == 1)
        p.model.setScenePhase(.background)
        p.model.setScenePhase(.active)
        #expect(p.model.connectionsOpened == 1)
        p.model.appear()
        #expect(p.model.connectionsOpened == 2)
        p.model.disappear()
    }

    @Test("#434: a system alert over the app (inactive) keeps the connection; a hung start is still given up and retried")
    func inactiveKeepsTheConnection() async throws {
        let p = PanelHarness()
        p.log = LiveConnectionLog(now: { fixedNow })
        p.hubs.hangNextStart = true
        await p.signIn()
        p.model.appear()
        await until("the start in flight") { p.hubs.latest?.starts == 1 }
        await until("the start deadline") { p.clock.pending == [LiveConnection.startTimeout] }
        let first = p.hub

        // The notification permission prompt comes up: the scene goes inactive.
        p.model.setScenePhase(.inactive)
        #expect(first.stops == 0)
        #expect(p.model.isConnected)
        #expect(p.model.connectionsOpened == 1)

        p.clock.advance(by: LiveConnection.startTimeout)
        await until("given up") { p.model.status == .reconnecting }
        #expect(first.stops == 1)
        await until("the retry wait") { p.clock.pending == [.seconds(2)] }
        p.clock.advance(by: .seconds(2))
        await until("connected") { p.model.status == .connected }
        #expect(p.hubs.hubs.count == 2)
        #expect(p.model.connectionsOpened == 1)
        #expect(p.model.connectionLog?.lines == [
            "+0.0 s cook screen: negotiate", "+0.0 s cook screen: negotiate answered", "+0.0 s cook screen: hub start",
            "+0.0 s cook screen: no connection 20 s after negotiate began: stopped it",
            "+0.0 s cook screen: negotiate again in 2 s",
            "+0.0 s cook screen: negotiate", "+0.0 s cook screen: negotiate answered", "+0.0 s cook screen: hub start",
            "+0.0 s cook screen: hub started",
        ])

        // Back to active: the same connection carries on.
        p.model.setScenePhase(.active)
        #expect(p.model.connectionsOpened == 1)
        // The background stops it, and says so in the log.
        p.model.setScenePhase(.background)
        #expect(p.hub.stops == 1)
        #expect(p.model.connectionLog?.lines.last == "+0.0 s cook screen: stopped")
    }
}

// MARK: - The cook screen

@Suite("Cook detail with the live panel")
@MainActor
struct CookDetailLiveTests {
    /// `getCook` answers `GET /cooks/{cookId}`: `active`, unless the test says otherwise.
    static func models(
        active: Cook,
        getCook: (@Sendable (Operations.GetCook.Input) async -> Operations.GetCook.Output)? = nil,
        updateTargets: (@Sendable (Operations.UpdateCookTargets.Input) async -> Operations.UpdateCookTargets.Output)? = nil
    ) async -> (CooksModel, CookDetailModel, FakeHubs) {
        let hubs = FakeHubs()
        let clock = VirtualClock()
        var api = CookFixtures.api(active: [active]) { _ in CookFixtures.page([active]) }
        api.getCookHandler = getCook ?? { _ in .ok(.init(body: .json(active))) }
        if let updateTargets { api.updateCookTargetsHandler = updateTargets }
        api.negotiateHandler = { _ in .ok(.init(body: .json(LiveFixtures.info(1)))) }
        api.getCurrentTemperaturesHandler = { _ in .notFound(.init(body: .json(CookFixtures.error(.noReadings, "none")))) }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { fixedNow })
        await devices.start()
        let cooks = CooksModel(
            devices: devices, now: { fixedNow },
            live: LiveServices(createHub: hubs.factory, sleep: clock.sleep, metrics: NoAppMetrics())
        )
        await cooks.start()
        return (cooks, CookDetailModel(cookID: active.id, cooks: cooks), hubs)
    }

    /// #873: the first connect reads the cook again. Waits for that read to
    /// answer, so a test's own reads count from here.
    static func caughtUp(_ detail: CookDetailModel, sourceLocation: SourceLocation = #_sourceLocation) async {
        await until("caught up", sourceLocation: sourceLocation) {
            detail.live?.status == .connected && detail.catchUps >= 1 && !detail.isReReading
        }
    }

    @Test("an active cook's screen connects; cook_stopped ends it on the screen and in the lists")
    func cookStopped() async throws {
        let active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        let (cooks, detail, hubs) = await Self.models(active: active)
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        #expect(hubs.hubs.count == 1)

        var stopped = active
        stopped.status = .completed
        stopped.endTime = fixedNow
        try #require(hubs.latest).emit(LiveFixtures.cookStopped(stopped))

        #expect(detail.cook == stopped)
        #expect(!detail.isActive)
        #expect(detail.live == nil)
        #expect(try #require(hubs.latest).stops == 1)
        #expect(cooks.cooks.first == stopped)
        #expect(cooks.devices.activeCook(for: try #require(cooks.devices.device(id: "box"))) == nil)
    }

    @Test("#297: the cook screen's live panel re-reads GET /devices while not Live, and its badge says what that answered")
    func livePanelRereadsTheDevices() async throws {
        let active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        let hubs = FakeHubs()
        let clock = VirtualClock()
        let rereadClock = VirtualClock()
        let served = Box([DeviceFixtures.box, DeviceFixtures.kettle])
        var api = CookFixtures.api(active: [active]) { _ in CookFixtures.page([active]) }
        api.getDevicesHandler = { _ in .ok(.init(body: .json(.init(devices: served.value)))) }
        api.getCookHandler = { _ in .ok(.init(body: .json(active))) }
        api.negotiateHandler = { _ in .ok(.init(body: .json(LiveFixtures.info(1)))) }
        api.getCurrentTemperaturesHandler = { _ in .notFound(.init(body: .json(CookFixtures.error(.noReadings, "none")))) }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { fixedNow })
        await devices.start()
        let cooks = CooksModel(
            devices: devices, now: { fixedNow },
            live: LiveServices(
                createHub: hubs.factory, sleep: clock.sleep, deviceRereadSleep: rereadClock.sleep,
                metrics: NoAppMetrics()
            )
        )
        await cooks.start()
        let detail = CookDetailModel(cookID: active.id, cooks: cooks)
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        // The list read at start said Live, but no Reading is on screen.
        #expect(live.display().state == .unknown)

        served.value = [
            DeviceFixtures.device("box", "Brisket Box", liveness: .init(state: .offline, latestReadingAt: nil)),
            DeviceFixtures.kettle,
        ]
        await until("the re-read wait") { rereadClock.pending == [.seconds(30)] }
        rereadClock.advance(by: .seconds(30))
        await until("the re-read") { live.deviceRereads == 1 }
        #expect(live.display().state == .offline)
        #expect(live.display().badge == "Offline · no Readings yet")
        detail.disappear()
        await until("no re-read wait left") { rereadClock.pending.isEmpty }
    }

    @Test("cook_changed for this cook re-reads it: a reached Milestone shows, with Acknowledge; another cook's reads nothing")
    func cookChangedShowsAReachedMilestone() async throws {
        var active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        active.cuts = [CookFixtures.cut(._1, milestones: [(165, .pending, nil)])]
        var reached = active
        reached.cuts = [CookFixtures.cut(._1, milestones: [(165, .reached, fixedNow)])]
        let served = Box(active)
        let reads = Box(0)
        let (_, detail, hubs) = await Self.models(active: active) { _ in
            reads.value += 1
            return .ok(.init(body: .json(served.value)))
        }
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        await Self.caughtUp(detail)
        // One read to open the screen, one on the first connect (#873).
        #expect(reads.value == 2)
        func milestone() throws -> Components.Schemas.Milestone {
            let cook = try #require(detail.cook)
            return try #require(detail.cuts(of: cook).first?.milestones.first)
        }
        #expect(try milestone().state == .pending)
        #expect(try !detail.canAcknowledge(milestone()))

        // Another cook's message: nothing is read.
        let hub = try #require(hubs.latest)
        var other = CookFixtures.cook("c2", device: "kettle", status: .active, name: "Ribs")
        other.cuts = reached.cuts
        hub.emit(LiveFixtures.cookChanged(other))
        #expect(!detail.isReReading)
        #expect(reads.value == 2)
        #expect(try milestone().state == .pending)

        // This cook's: the cook is read again and the Milestone shows reached.
        served.value = reached
        hub.emit(LiveFixtures.cookChanged(reached))
        await until("the reached Milestone") { detail.cook == reached }
        #expect(reads.value == 3)
        #expect(try milestone().state == .reached)
        #expect(try detail.canAcknowledge(milestone()))
        #expect(detail.isActive)
        detail.disappear()
    }

    @Test("each pushed reading re-reads the cook: a Smoker Target changed on the server shows with no refresh")
    func targetFollowsTheServer() async throws {
        var active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        active.smokerTarget = 225
        var changed = active
        changed.smokerTarget = 275
        let served = Box(active)
        let reads = Box(0)
        let (_, detail, hubs) = await Self.models(active: active) { _ in
            reads.value += 1
            return .ok(.init(body: .json(served.value)))
        }
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        await Self.caughtUp(detail)
        // One read to open the screen, one on the first connect (#873).
        #expect(reads.value == 2)
        func smoker() -> String? { live.display().channels[0].target }

        served.value = changed
        let hub = try #require(hubs.latest)
        hub.emit(LiveFixtures.temperature(at: 5, smoker: 230, food1: 210))
        #expect(smoker() == "Target 225 °F")
        await until("the changed target") { detail.cook == changed }
        #expect(reads.value == 3)
        #expect(smoker() == "Target 275 °F")
        #expect(detail.isActive)
        detail.disappear()
    }

    @Test("a Smoker Target saved on one phone shows on its live panel at once, and on a second phone's with its next reading")
    func targetChangedOnAnotherPhone() async throws {
        var active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        active.smokerTarget = 225
        active.cuts = [CookFixtures.cut(._1)]
        // One server for both phones: the cook as it is stored.
        let served = Box(active)
        let reads = Box(0)
        let sentCuts = Recorder<[Components.Schemas.CutInput]>()
        let getCook: @Sendable (Operations.GetCook.Input) async -> Operations.GetCook.Output = { _ in
            reads.value += 1
            return .ok(.init(body: .json(served.value)))
        }
        let updateTargets: @Sendable (Operations.UpdateCookTargets.Input) async -> Operations.UpdateCookTargets.Output = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            sentCuts.record(body.cuts)
            var saved = served.value
            saved.smokerTarget = body.smokerTarget
            served.value = saved
            return .ok(.init(body: .json(saved)))
        }
        let (_, phoneA, hubsA) = await Self.models(active: active, getCook: getCook, updateTargets: updateTargets)
        let (_, phoneB, hubsB) = await Self.models(active: active, getCook: getCook, updateTargets: updateTargets)
        for phone in [phoneA, phoneB] {
            phone.appear()
            await phone.start()
        }
        let liveA = try #require(phoneA.live)
        let liveB = try #require(phoneB.live)
        await until("both connected") { liveA.status == .connected && liveB.status == .connected }
        await Self.caughtUp(phoneA)
        await Self.caughtUp(phoneB)
        try #require(hubsA.latest).emit(LiveFixtures.temperature(at: 5, smoker: 230, food1: 170))
        try #require(hubsB.latest).emit(LiveFixtures.temperature(at: 5, smoker: 230, food1: 170))
        func smoker(_ live: LivePanelModel) -> LivePanelDisplay.Channel { live.display().channels[0] }
        // Each reading re-reads its phone's cook; the edit starts once both have answered.
        await until("both re-read") { !phoneA.isReReading && !phoneB.isReReading }
        // Two reads to open the screens, one per first connect (#873), one
        // re-read per reading.
        #expect(reads.value == 6)
        #expect(smoker(liveA).target == "Target 225 °F")

        let edit = try #require(phoneA.editTargets())
        edit.smokerTarget = "250"
        _ = try #require(await edit.save())
        #expect(sentCuts.all == [CookValidation.cutInputs(active.cuts)])
        #expect(smoker(liveA).target == "Target 250 °F")
        // Phone B has not read the cook since: it still shows the old target.
        #expect(smoker(liveB).target == "Target 225 °F")

        // Its next reading re-reads the cook, with no refresh.
        try #require(hubsB.latest).emit(LiveFixtures.temperature(at: 10, smoker: 230, food1: 171))
        await until("phone B re-read") { phoneB.cook?.smokerTarget == 250 }
        #expect(smoker(liveB).target == "Target 250 °F")
        phoneA.disappear()
        phoneB.disappear()
    }

    @Test("readings during a re-read cost one more re-read, not one each; a failed re-read keeps the cook on screen")
    func reReadsAreSingleFlight() async throws {
        let active = CookFixtures.cook("c1", device: "box", status: .active)
        let reads = Box(0)
        let gate = Gate()
        let (_, detail, hubs) = await Self.models(active: active) { _ in
            reads.value += 1
            // Read 1 opens the screen, read 2 is the first connect's (#873).
            if reads.value == 3 { await gate.pass() }
            if reads.value == 4 { return .internalServerError(.init(body: .json(CookFixtures.error(.internalServerError, "boom")))) }
            return .ok(.init(body: .json(active)))
        }
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        await Self.caughtUp(detail)
        let hub = try #require(hubs.latest)

        hub.emit(LiveFixtures.temperature(at: 5))
        await gate.waitUntilEntered()
        hub.emit(LiveFixtures.temperature(at: 10))
        hub.emit(LiveFixtures.temperature(at: 15))
        #expect(reads.value == 3)
        gate.open()
        await until("the re-reads finished") { reads.value >= 4 && !detail.isReReading }
        #expect(reads.value == 4)
        #expect(detail.cook == active)
        #expect(detail.live === live)
        detail.disappear()
    }

    @Test("a re-read answered after the cook stopped on this screen is dropped: the cook stays stopped")
    func staleReReadIsDropped() async throws {
        let active = CookFixtures.cook("c1", device: "box", status: .active)
        var stopped = active
        stopped.status = .completed
        stopped.endTime = fixedNow
        let reads = Box(0)
        let gate = Gate()
        let (_, detail, hubs) = await Self.models(active: active) { _ in
            reads.value += 1
            // Read 1 opens the screen, read 2 is the first connect's (#873).
            if reads.value == 3 { await gate.pass() }
            return .ok(.init(body: .json(active)))
        }
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        await Self.caughtUp(detail)

        try #require(hubs.latest).emit(LiveFixtures.temperature(at: 5))
        await gate.waitUntilEntered()
        try #require(hubs.latest).emit(LiveFixtures.cookStopped(stopped))
        #expect(detail.cook == stopped)
        gate.open()
        await until("the re-read answered") { !detail.isReReading }
        #expect(detail.cook == stopped)
        #expect(detail.live == nil)
        #expect(hubs.hubs.count == 1)
        detail.disappear()
    }

    @Test("a re-read answered after a reload of the still-active cook is dropped: the newer cook stays")
    func reReadOlderThanReloadIsDropped() async throws {
        var active = CookFixtures.cook("c1", device: "box", status: .active)
        active.smokerTarget = 225
        var older = active
        older.smokerTarget = 200
        var newer = active
        newer.smokerTarget = 250
        let served = (active: active, older: older, newer: newer)
        let reads = Box(0)
        let gate = Gate()
        let (_, detail, hubs) = await Self.models(active: active) { _ in
            reads.value += 1
            // Read 1 opens the screen, read 2 is the first connect's (#873).
            switch reads.value {
            case 3:
                // The re-read after the reading: held, then answers with
                // the cook as it was before the reload.
                await gate.pass()
                return .ok(.init(body: .json(served.older)))
            case 4: return .ok(.init(body: .json(served.newer)))
            default: return .ok(.init(body: .json(served.active)))
            }
        }
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        await until("connected") { live.status == .connected }
        await Self.caughtUp(detail)

        try #require(hubs.latest).emit(LiveFixtures.temperature(at: 5, food1: 205))
        await gate.waitUntilEntered()
        await detail.reload()
        #expect(detail.cook == newer)
        gate.open()
        await until("the re-read answered") { !detail.isReReading }
        #expect(reads.value == 4)
        #expect(detail.cook == newer)
        #expect(detail.live === live)
        #expect(live.smokerTarget == newer.smokerTarget)
        detail.disappear()
    }

    @Test("a completed cook has no live panel; without live services there is none")
    func noPanel() async {
        let done = CookFixtures.cook("c2", device: "box", status: .completed)
        let (_, detail, hubs) = await Self.models(active: done)
        detail.appear()
        await detail.start()
        #expect(detail.live == nil)
        #expect(hubs.hubs.isEmpty)

        let active = CookFixtures.cook("c3", device: "box", status: .active)
        var api = CookFixtures.api(active: [active])
        api.getCookHandler = { _ in .ok(.init(body: .json(active))) }
        let (_, _, plain) = await CookFixtures.models(api)
        let noLive = CookDetailModel(cookID: "c3", cooks: plain)
        await noLive.start()
        #expect(noLive.isActive)
        #expect(noLive.live == nil)
    }

    @Test("the screen in the background: the panel made after the cook loads follows the scene phase")
    func backgroundBeforeLoad() async throws {
        let active = CookFixtures.cook("c1", device: "box", status: .active)
        let (_, detail, hubs) = await Self.models(active: active)
        detail.setScenePhase(.background)
        detail.appear()
        await detail.start()
        let live = try #require(detail.live)
        #expect(!live.isConnected)
        #expect(hubs.hubs.isEmpty)
        detail.setScenePhase(.active)
        await until("connected") { live.status == .connected }
        detail.disappear()
        #expect(try #require(hubs.latest).stops == 1)
    }
}

// MARK: - UI test mode's hub

@Suite("UI test mode's live hub")
@MainActor
struct StubLiveTests {
    @Test("a started cook gets pushed readings; drop, reconnect, stale clock and cook_stopped hooks")
    func flow() async throws {
        let clock = StubClock()
        let (api, live) = StubAPI.uiTestWithLive(clock: clock)
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { clock.now })
        await devices.start()
        let cooks = CooksModel(devices: devices, now: { clock.now }, live: live.services)
        let device = try #require(devices.device(id: StubDevices.connectedID))
        let form = StartCookModel(device: device, cooks: cooks)
        form.input = StartCookInput(name: "Live Brisket")
        let cook = try #require(await form.submit())

        let detail = CookDetailModel(cookID: cook.id, cooks: cooks)
        detail.appear()
        await detail.start()
        let panel = try #require(detail.live)
        #expect(panel.testControls === live)

        func smoker() -> String? { panel.display().channels.first { $0.channel == .smoker }?.text }
        await until("the first push") { smoker() == "225 °F" }
        let shown = panel.display()
        #expect(shown.state == .live)
        #expect(shown.channels.map(\.text) == ["225 °F", "150 °F", "—", "—", "—"])
        #expect(live.openConnections == 1)

        live.dropConnection()
        #expect(panel.display().badge == "Reconnecting…")
        #expect(live.openConnections == 0)
        live.reconnectNow()
        await until("the push on the new connection") { smoker() == "226 °F" }
        #expect(panel.display().state == .live)
        #expect(live.openConnections == 1)

        live.advanceClock(by: 180)
        #expect(panel.display().badge.hasSuffix(" · last Reading 2 min 59 s ago"))
        #expect(panel.display().state != .live)

        await live.sendCookStopped(cookID: cook.id)
        #expect(detail.cook?.status == .completed)
        #expect(detail.live == nil)
        #expect(live.openConnections == 0)
        #expect(cooks.devices.activeCook(for: device) == nil)
        // Already stopped: nothing more is sent.
        await live.sendCookStopped(cookID: cook.id)
    }

    @Test("#737: cook_changed goes out when a push reaches a Milestone and when an acknowledge changes one, as the API sends it")
    func cookChanged() async throws {
        let (api, live) = StubAPI.uiTestWithLive(clock: StubClock())
        let id = "0b7f1c2e-3a4d-4e5f-8a9b-1c2d3e4f5a6c"
        let request = Components.Schemas.StartCookRequest(
            id: id, name: "UI", deviceId: StubDevices.connectedID,
            cuts: [.init(id: "c", name: "Brisket", meatType: "beef", foodPort: ._1, milestones: [
                .init(id: "m", temperature: StubLive.firstFood1, action: "Wrap"),
            ])]
        )
        guard case .created = try await api.startCook(.init(body: .json(request))) else {
            Issue.record("start did not answer 201")
            return
        }
        let pushes = Box(0)
        let changes = Box<[CookChangedMessage]>([])
        func open() async throws {
            let hub = live.services.createHub(.init(url: StubLive.hubURL, accessToken: "t"))
            hub.onTemperature { _ in pushes.value += 1 }
            hub.onCookChanged { changes.value.append($0) }
            try await hub.start()
        }
        func milestone() -> Components.Schemas.MilestoneState? {
            changes.value.last?.payload.cuts?.first?.milestones.first?.state
        }

        // One reading at the Milestone reaches nothing.
        try await open()
        await until("the first push") { pushes.value == 1 }
        #expect(changes.value.isEmpty)

        // The second reaches it: cook_changed for the cook.
        live.dropConnection()
        try await open()
        await until("the second push") { pushes.value == 2 }
        #expect(changes.value.map(\.cookId) == [id])
        #expect(changes.value.first?._type == .cookChanged)
        #expect(milestone() == .reached)

        // Acknowledge changes it: cook_changed again.
        _ = try await api.acknowledgeMilestone(.init(path: .init(cookId: id, milestoneId: "m")))
        #expect(changes.value.count == 2)
        #expect(milestone() == .acknowledged)

        // Acknowledged already: nothing changes, nothing is sent.
        _ = try await api.acknowledgeMilestone(.init(path: .init(cookId: id, milestoneId: "m")))
        #expect(changes.value.count == 2)
    }

    @Test("negotiate numbers its tokens; the current reading is 404 until a push")
    func routes() async throws {
        let (api, _) = StubAPI.uiTestWithLive(clock: StubClock())
        guard case .ok(let first) = try await api.negotiate(),
              case .ok(let second) = try await api.negotiate() else {
            Issue.record("negotiate did not answer 200")
            return
        }
        #expect(try first.body.json.accessToken == "stub-token-1")
        #expect(try second.body.json.accessToken == "stub-token-2")
        #expect(try first.body.json.url == StubLive.hubURL)
        guard case .notFound = try await api.getCurrentTemperatures(path: .init(deviceId: StubDevices.connectedID)) else {
            Issue.record("expected 404 before any push")
            return
        }
    }
}
