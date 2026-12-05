import Foundation

/// - `connecting`: the first negotiate and start are in flight.
/// - `connected`: the hub is connected.
/// - `reconnecting`: automatic reconnect is running, or the connection closed
///   and the next negotiate is waiting for its backoff.
/// - `signedOut`: negotiate answered 401; nothing more is tried.
public enum LiveConnectionStatus: Equatable, Sendable {
    case connecting
    case connected
    case reconnecting
    case signedOut
}

/// One step of `LiveConnection`'s work, for the connection log (#401): the
/// live proof reads it when the cook screen never leaves `connecting`.
public enum LiveConnectionEvent: Equatable, Sendable, CustomStringConvertible {
    /// `POST /negotiate` was sent.
    case negotiating
    /// Negotiate answered 200.
    case negotiated
    /// Negotiate failed: its HTTP status, nil for no readable answer.
    case negotiateFailed(status: Int?)
    /// The hub connection is starting.
    case starting
    /// The hub connection started.
    case started
    /// The hub connection failed to start.
    case startFailed(String)
    /// Neither negotiate nor the start finished in time: the attempt was
    /// stopped and a new one follows.
    case gaveUp(after: Duration)
    /// The hub connection closed.
    case closed
    /// The hub's automatic reconnect began, or succeeded.
    case reconnecting
    case reconnected
    /// The next negotiate waits this long.
    case retrying(after: Duration)
    /// #434: `stop()`: the connection's owner closed it (the cook screen went
    /// away, the app went to the background, the cook ended, the last
    /// lock-screen activity ended, or the account signed out). Nothing
    /// follows.
    case stopped

    public var description: String {
        switch self {
        case .negotiating: "negotiate"
        case .negotiated: "negotiate answered"
        case .negotiateFailed(let status): "negotiate failed: " + (status.map { "HTTP \($0)" } ?? "no answer")
        case .starting: "hub start"
        case .started: "hub started"
        case .startFailed(let reason): "hub start failed: \(reason)"
        case .gaveUp(let after): "no connection \(after.components.seconds) s after negotiate began: stopped it"
        case .closed: "hub closed"
        case .reconnecting: "hub reconnecting"
        case .reconnected: "hub reconnected"
        case .retrying(let after): "negotiate again in \(after.components.seconds) s"
        case .stopped: "stopped"
        }
    }

    /// A start error for the log, which the live proof prints into a public
    /// run log. An error that carries `userInfo` (a `URLError`, any
    /// Foundation `NSError`) is only its domain and code: its description
    /// would include the failing URL. A Swift error (SignalR's own) is its
    /// description.
    public nonisolated static func reason(_ error: any Error) -> String {
        let bridged = error as NSError
        if !bridged.userInfo.isEmpty || bridged.domain == NSURLErrorDomain {
            return "\(bridged.domain) \(bridged.code)"
        }
        return String(describing: error)
    }
}

/// What `POST /negotiate` answered.
public enum NegotiateResult: Sendable {
    case ok(SignalRConnectionInfo)
    /// Any failure: `status` is the HTTP status, nil for a network error or
    /// an answer that could not be read.
    case failed(status: Int?)
}

/// Keeps one hub connection open until `stop()`. A port of
/// `openLiveConnection` in apps/web/src/live/live-connection.ts.
///
/// The hub's own automatic reconnect handles short drops. When it gives up
/// and the connection closes, or when negotiate or start fails (a 429, a 503,
/// a network error), this negotiates again for a fresh token and starts a new
/// connection after 2, 5, 10, then every 30 s (`retryDelays`), and starts the
/// backoff over after a successful start. A 401 from negotiate stops it: only
/// signing in again can fix that. Callbacks from a connection that was
/// replaced or stopped are ignored.
///
/// #401: an attempt whose negotiate and start have not both finished
/// `startTimeout` after negotiate began is stopped and retried the same way,
/// so the screen never stays at `connecting` for good.
///
/// Each retry wait and each attempt's deadline is a `Task` sleeping on the
/// injected `LiveSleep`; `stop()` cancels them.
@MainActor
public final class LiveConnection {
    /// Waits before each new negotiate after a failure or a close; the last
    /// repeats forever (`RETRY_DELAYS_MS`).
    public nonisolated static let retryDelays: [Duration] = [.seconds(2), .seconds(5), .seconds(10), .seconds(30)]

    public struct Handlers {
        public var onStatus: @MainActor (LiveConnectionStatus) -> Void
        /// After every successful start and every automatic reconnect.
        public var onConnected: @MainActor () -> Void
        public var onTemperature: @MainActor (TemperatureMessage) -> Void
        public var onCookStopped: @MainActor (CookStoppedMessage) -> Void
        public var onCookChanged: @MainActor (CookChangedMessage) -> Void
        /// Each step, for the connection log.
        public var onEvent: @MainActor (LiveConnectionEvent) -> Void

        public init(
            onStatus: @escaping @MainActor (LiveConnectionStatus) -> Void = { _ in },
            onConnected: @escaping @MainActor () -> Void = {},
            onTemperature: @escaping @MainActor (TemperatureMessage) -> Void = { _ in },
            onCookStopped: @escaping @MainActor (CookStoppedMessage) -> Void = { _ in },
            onCookChanged: @escaping @MainActor (CookChangedMessage) -> Void = { _ in },
            onEvent: @escaping @MainActor (LiveConnectionEvent) -> Void = { _ in }
        ) {
            self.onStatus = onStatus
            self.onConnected = onConnected
            self.onTemperature = onTemperature
            self.onCookStopped = onCookStopped
            self.onCookChanged = onCookChanged
            self.onEvent = onEvent
        }
    }

    /// #401: how long negotiate and the hub's start together may take before
    /// the attempt is stopped and retried like a failed start. Without it a
    /// start that never answers leaves the screen at `connecting` for good:
    /// SignalR-Client-Swift's automatic reconnect also retries a failed
    /// *first* start (0, 2, 10, 30 s, each attempt with up to a 120 s
    /// request timeout) before it reports the failure, all with the one
    /// negotiate token.
    public nonisolated static let startTimeout: Duration = .seconds(20)

    private let negotiate: @MainActor () async -> NegotiateResult
    private let createHub: LiveHubFactory
    private let sleep: LiveSleep
    private let handlers: Handlers

    private var started = false
    private var stopped = false
    private var hub: (any LiveHub)?
    /// The negotiate-and-start in flight, or the retry wait before the next.
    private var task: Task<Void, Never>?
    private var failures = 0
    /// Numbers each negotiate-and-start, so the answers of one given up on
    /// are ignored.
    private var attempt = 0
    /// Gives up on the attempt in flight after `startTimeout`.
    private var deadline: Task<Void, Never>?

    /// - Parameters:
    ///   - negotiate: `POST /negotiate`.
    ///   - createHub: builds a connection from the negotiate answer.
    ///   - sleep: the wait before each retry.
    public init(
        negotiate: @escaping @MainActor () async -> NegotiateResult,
        createHub: @escaping LiveHubFactory,
        sleep: @escaping LiveSleep,
        handlers: Handlers
    ) {
        self.negotiate = negotiate
        self.createHub = createHub
        self.sleep = sleep
        self.handlers = handlers
    }

    /// Reports `connecting` and starts the first negotiate. Once only.
    public func start() {
        guard !started, !stopped else { return }
        started = true
        handlers.onStatus(.connecting)
        task = Task { [weak self] in await self?.connect() }
    }

    /// Stops the hub, cancels a pending retry, and ignores every later
    /// callback. Safe to call more than once.
    public func stop() {
        guard !stopped else { return }
        stopped = true
        handlers.onEvent(.stopped)
        task?.cancel()
        task = nil
        disarmDeadline()
        let last = hub
        hub = nil
        last?.stop()
    }

    private func connect() async {
        attempt += 1
        let mine = attempt
        armDeadline(for: mine)
        handlers.onEvent(.negotiating)
        let result = await negotiate()
        if stopped || attempt != mine { return }
        let info: SignalRConnectionInfo
        switch result {
        case .failed(let status):
            handlers.onEvent(.negotiateFailed(status: status))
            if status == 401 {
                disarmDeadline()
                handlers.onStatus(.signedOut)
            } else {
                retryLater()
            }
            return
        case .ok(let answer):
            handlers.onEvent(.negotiated)
            info = answer
        }

        let current = createHub(info)
        hub = current
        let id = ObjectIdentifier(current)
        // Handlers hold the connection weakly: the hub holds them, and this
        // holds the hub.
        let isCurrent: @MainActor () -> Bool = { [weak self] in
            guard let self, !self.stopped, let hub = self.hub else { return false }
            return ObjectIdentifier(hub) == id
        }
        let dropAndRetry: @MainActor (LiveConnectionEvent) -> Void = { [weak self] event in
            guard let self, isCurrent() else { return }
            self.handlers.onEvent(event)
            self.hub = nil
            self.retryLater()
        }

        current.onTemperature { [weak self] message in
            if isCurrent() { self?.handlers.onTemperature(message) }
        }
        current.onCookStopped { [weak self] message in
            if isCurrent() { self?.handlers.onCookStopped(message) }
        }
        current.onCookChanged { [weak self] message in
            if isCurrent() { self?.handlers.onCookChanged(message) }
        }
        current.onReconnecting { [weak self] in
            guard let self, isCurrent() else { return }
            self.handlers.onEvent(.reconnecting)
            self.handlers.onStatus(.reconnecting)
        }
        current.onReconnected { [weak self] in
            guard let self, isCurrent() else { return }
            self.handlers.onEvent(.reconnected)
            self.handlers.onStatus(.connected)
            self.handlers.onConnected()
        }
        current.onClose { dropAndRetry(.closed) }

        handlers.onEvent(.starting)
        do {
            try await current.start()
        } catch {
            dropAndRetry(.startFailed(LiveConnectionEvent.reason(error)))
            return
        }
        guard isCurrent() else { return }
        disarmDeadline()
        handlers.onEvent(.started)
        failures = 0
        handlers.onStatus(.connected)
        handlers.onConnected()
    }

    /// #401: after `startTimeout`, an attempt still without a started hub
    /// is given up (`gaveUp(_:)`).
    private func armDeadline(for attempt: Int) {
        disarmDeadline()
        let sleep = self.sleep
        deadline = Task { [weak self] in
            do {
                try await sleep(Self.startTimeout)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            self?.gaveUp(attempt)
        }
    }

    private func disarmDeadline() {
        deadline?.cancel()
        deadline = nil
    }

    /// Stops the attempt in flight: its negotiate is cancelled and its hub
    /// stopped, and whatever either answers later is ignored. Then retries
    /// like a failed start.
    private func gaveUp(_ given: Int) {
        guard !stopped, attempt == given else { return }
        deadline = nil
        attempt += 1
        handlers.onEvent(.gaveUp(after: Self.startTimeout))
        task?.cancel()
        task = nil
        let last = hub
        hub = nil
        last?.stop()
        retryLater()
    }

    private func retryLater() {
        guard !stopped else { return }
        disarmDeadline()
        let delay = Self.retryDelays[min(failures, Self.retryDelays.count - 1)]
        failures += 1
        handlers.onEvent(.retrying(after: delay))
        handlers.onStatus(.reconnecting)
        let sleep = self.sleep
        task = Task { [weak self] in
            do {
                try await sleep(delay)
            } catch {
                return
            }
            guard let self, !Task.isCancelled, !self.stopped else { return }
            await self.connect()
        }
    }
}

extension SessionModel {
    /// `POST /negotiate` through the generated client and the session, so a
    /// 401 here ends the session as it does for every other call.
    func negotiateLive() async -> NegotiateResult {
        do {
            let output = try await perform { api in try await api.negotiate() }
            switch output {
            case .ok(let ok):
                guard let info = try? ok.body.json else { return .failed(status: nil) }
                return .ok(info)
            case .unauthorized:
                endSession()
                return .failed(status: 401)
            case .serviceUnavailable:
                return .failed(status: 503)
            case .undocumented(let status, _):
                return .failed(status: status)
            }
        } catch SessionError.sessionEnded, SessionError.notSignedIn {
            return .failed(status: 401)
        } catch {
            return .failed(status: nil)
        }
    }
}
