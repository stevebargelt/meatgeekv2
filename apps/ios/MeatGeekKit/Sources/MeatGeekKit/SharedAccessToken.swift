import Foundation

/// An access token and when it expires, as the identity provider issued it.
public struct ExpiringToken: Sendable, Equatable {
    public let value: String
    public let expiresOn: Date

    public init(value: String, expiresOn: Date) {
        self.value = value
        self.expiresOn = expiresOn
    }
}

/// One step of `SharedAccessToken`, for the connection log (#484): the live
/// proof shows each token that came from a call already in flight or from
/// MSAL, and whether MSAL answered. The app leaves `.cached` out of the log.
public enum TokenEvent: Equatable, Sendable, CustomStringConvertible {
    /// A cached token that is not near expiry was handed out.
    case cached
    /// No usable token: the identity provider was asked.
    case asked
    /// A call to the identity provider was already in flight: this caller waits for it.
    case joined
    /// The identity provider answered with a token.
    case answered
    /// The call failed, or did not answer within `SharedAccessToken.stallLimit`.
    case failed(String)

    public var description: String {
        switch self {
        case .cached: "from cache"
        case .asked: "asked MSAL"
        case .joined: "joined the call in flight"
        case .answered: "MSAL answered"
        case .failed(let reason): "MSAL failed: \(reason)"
        }
    }
}

/// The access token every API call shares (#484).
///
/// #484's hypothesis, not yet proven: MSAL's `acquireTokenSilent`, asked by
/// several callers at once (the Start sheet, the lock-screen connection and
/// the cook-screen connection each ask at about the same moment), may never
/// call back, and then the request it was for is never sent. So the identity
/// provider is asked as little as possible:
///
/// - a token is cached and handed out until `refreshMargin` before it expires;
/// - while one call is in flight, every other caller waits for that call
///   (single flight) instead of starting its own;
/// - a call that has not answered after `stallLimit` is given up: its waiting
///   callers get `DeadlinePassed`, and the next caller starts a fresh call.
///   Its late answer is dropped.
///
/// A failure is never cached. `clear()` (sign-in, sign-out) forgets the
/// token, and an answer to a call made before it is not cached.
@MainActor
public final class SharedAccessToken {
    /// A cached token is refreshed once it is this close to expiry.
    public nonisolated static let refreshMargin: TimeInterval = 300
    /// How long one call to the identity provider may take. A silent token
    /// comes from the keychain in milliseconds and a refresh in well under
    /// this; it is below `Resend.attemptTimeout` (#482), so a resent start
    /// or stop finds a fresh call, not the stalled one.
    public nonisolated static let stallLimit: Duration = .seconds(5)

    /// Each step, for the connection log.
    public var onEvent: (@MainActor (TokenEvent) -> Void)?

    private let fetch: @MainActor () async throws -> ExpiringToken
    private let now: @Sendable () -> Date
    private let sleep: LiveSleep
    private var cached: ExpiringToken?
    private var inFlight: Task<ExpiringToken, any Error>?
    /// Bumped by `clear()`, so an answer to an earlier call is not cached.
    private var generation = 0

    /// - Parameters:
    ///   - fetch: asks the identity provider for a token (MSAL's `acquireTokenSilent`).
    ///   - now: the clock that expiry is read on.
    ///   - sleep: waits out `stallLimit`.
    public init(
        fetch: @escaping @MainActor () async throws -> ExpiringToken,
        now: @escaping @Sendable () -> Date,
        sleep: @escaping LiveSleep
    ) {
        self.fetch = fetch
        self.now = now
        self.sleep = sleep
    }

    /// A token from the cache, from the call in flight, or from a new call.
    public func token() async throws -> String {
        if let cached, now() < cached.expiresOn.addingTimeInterval(-Self.refreshMargin) {
            onEvent?(.cached)
            return cached.value
        }
        if let inFlight {
            onEvent?(.joined)
            return try await inFlight.value.value
        }
        let mine = generation
        onEvent?(.asked)
        let fetch = self.fetch
        let sleep = self.sleep
        let call = Task { @MainActor in try await Deadline.within(Self.stallLimit, sleep: sleep, fetch) }
        inFlight = call
        do {
            let answer = try await call.value
            if generation == mine {
                inFlight = nil
                cached = answer
            }
            onEvent?(.answered)
            return answer.value
        } catch {
            if generation == mine { inFlight = nil }
            onEvent?(.failed(Self.reason(error)))
            throw error
        }
    }

    /// Forgets the cached token and stops sharing the call in flight.
    public func clear() {
        generation += 1
        cached = nil
        inFlight = nil
    }

    private nonisolated static func reason(_ error: any Error) -> String {
        switch error {
        case let passed as DeadlinePassed: "no answer in \(passed.after.components.seconds) s"
        case TokenProviderError.signInRequired: "sign-in required"
        case TokenProviderError.cancelled: "cancelled"
        case TokenProviderError.failed(let message): message
        default: String(describing: error)
        }
    }
}
