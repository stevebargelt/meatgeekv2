import Foundation
import Testing
@testable import MeatGeekKit

/// #484: `SharedAccessToken`, the cache and single flight in front of MSAL's
/// `acquireTokenSilent`. The identity provider is a fake whose answers the
/// test releases; expiry runs on an injected clock and the stall bound on
/// `VirtualClock`, so nothing here waits in real time.
@Suite("SharedAccessToken")
@MainActor
struct SharedAccessTokenTests {
    /// An identity provider the test answers by hand: each `fetch()` waits
    /// until the test calls `answer(_:)` or `fail(_:)`.
    @MainActor
    final class FakeIdentity {
        private(set) var calls = 0
        private var waiting: [CheckedContinuation<ExpiringToken, any Error>] = []

        var pending: Int { waiting.count }

        func fetch() async throws -> ExpiringToken {
            calls += 1
            return try await withCheckedThrowingContinuation { waiting.append($0) }
        }

        func answer(_ token: ExpiringToken) {
            let all = waiting
            waiting = []
            for continuation in all { continuation.resume(returning: token) }
        }

        func fail(_ error: TokenProviderError) {
            let all = waiting
            waiting = []
            for continuation in all { continuation.resume(throwing: error) }
        }
    }

    final class Now: @unchecked Sendable {
        var value = Date(timeIntervalSince1970: 1_800_000_000)
    }

    let identity = FakeIdentity()
    let now = Now()
    let clock = VirtualClock()

    func make(log: (@MainActor (TokenEvent) -> Void)? = nil) -> SharedAccessToken {
        let identity = self.identity
        let shared = SharedAccessToken(
            fetch: { try await identity.fetch() },
            now: { [now] in now.value },
            sleep: clock.sleep
        )
        shared.onEvent = log
        return shared
    }

    func token(expiringIn seconds: TimeInterval, _ value: String = "token-1") -> ExpiringToken {
        ExpiringToken(value: value, expiresOn: now.value.addingTimeInterval(seconds))
    }

    @Test("many callers at once share one identity-provider call, and every caller gets its token")
    func concurrentCallersShareOneCall() async throws {
        var joined = 0
        let shared = make { if $0 == .joined { joined += 1 } }
        let callers = (0..<8).map { _ in Task { try await shared.token() } }
        // The call in flight is its own task: the seven can join it before it
        // reaches the identity provider, and an answer sent then resumes
        // nobody. Wait for both.
        await until("the other seven callers join the call in flight, and it reaches the identity provider") {
            joined >= 7 && identity.pending == 1
        }
        #expect(joined == 7)
        #expect(identity.calls == 1)

        identity.answer(token(expiringIn: 3600))

        for caller in callers {
            #expect(try await caller.value == "token-1")
        }
        #expect(identity.calls == 1)
    }

    @Test("a cached token is handed out without the identity provider until shortly before it expires")
    func cachedTokenSkipsTheProviderUntilNearExpiry() async throws {
        let shared = make()
        let first = Task { try await shared.token() }
        await until("the first call reaches the identity provider") { identity.pending == 1 }
        identity.answer(token(expiringIn: 3600))
        #expect(try await first.value == "token-1")

        now.value = now.value.addingTimeInterval(3600 - SharedAccessToken.refreshMargin - 1)
        #expect(try await shared.token() == "token-1")
        #expect(identity.calls == 1)

        now.value = now.value.addingTimeInterval(1)
        let refreshed = Task { try await shared.token() }
        await until("the near-expiry call reaches the identity provider") { identity.pending == 1 }
        #expect(identity.calls == 2)
        identity.answer(token(expiringIn: 3600, "token-2"))
        #expect(try await refreshed.value == "token-2")
    }

    @Test("a failure reaches every waiting caller, is not cached, and the next call asks again")
    func failureIsNotCached() async throws {
        let shared = make()
        let callers = (0..<3).map { _ in Task { try await shared.token() } }
        await until("the call reaches the identity provider") { identity.pending == 1 }
        identity.fail(.signInRequired)
        for caller in callers {
            await #expect(throws: TokenProviderError.signInRequired) { try await caller.value }
        }

        let again = Task { try await shared.token() }
        await until("the next call asks again") { identity.pending == 1 }
        #expect(identity.calls == 2)
        identity.answer(token(expiringIn: 3600))
        #expect(try await again.value == "token-1")
    }

    @Test("a call that never answers is given up after the bound, and the next caller starts a fresh one")
    func stalledCallIsGivenUp() async throws {
        let shared = make()
        let stuck = Task { try await shared.token() }
        await until("the call reaches the identity provider") { identity.pending == 1 }
        await until("the bound is armed") { clock.pending == [SharedAccessToken.stallLimit] }

        clock.advance(by: SharedAccessToken.stallLimit)
        await #expect(throws: DeadlinePassed(after: SharedAccessToken.stallLimit)) { try await stuck.value }

        let next = Task { try await shared.token() }
        await until("a fresh call reaches the identity provider") { identity.calls >= 2 }
        #expect(identity.calls == 2)
        identity.answer(token(expiringIn: 3600, "token-2"))
        #expect(try await next.value == "token-2")
    }

    @Test("clear() forgets the cached token: the next call asks the identity provider")
    func clearForgetsTheToken() async throws {
        let shared = make()
        let first = Task { try await shared.token() }
        await until("the first call reaches the identity provider") { identity.pending == 1 }
        identity.answer(token(expiringIn: 3600))
        _ = try await first.value

        shared.clear()
        let second = Task { try await shared.token() }
        await until("the call after clear() asks again") { identity.pending == 1 }
        #expect(identity.calls == 2)
        identity.answer(token(expiringIn: 3600, "token-2"))
        #expect(try await second.value == "token-2")
    }

    @Test("an answer to a call made before clear() is not cached")
    func answerFromBeforeClearIsNotCached() async throws {
        let shared = make()
        let before = Task { try await shared.token() }
        await until("the call reaches the identity provider") { identity.pending == 1 }
        shared.clear()
        identity.answer(token(expiringIn: 3600, "old-account"))
        _ = try? await before.value

        let after = Task { try await shared.token() }
        await until("the next call asks again") { identity.pending == 1 }
        identity.answer(token(expiringIn: 3600, "new-account"))
        #expect(try await after.value == "new-account")
    }

    @Test("each step is reported: asked, answered, served from the cache, failed")
    func eventsAreReported() async throws {
        var events: [String] = []
        let shared = make { events.append($0.description) }
        let first = Task { try await shared.token() }
        await until("the call reaches the identity provider") { identity.pending == 1 }
        let joined = Task { try await shared.token() }
        await until("the second caller joins") { events.count >= 2 }
        identity.answer(token(expiringIn: 3600))
        _ = try await first.value
        _ = try await joined.value
        _ = try await shared.token()

        now.value = now.value.addingTimeInterval(3600)
        let stuck = Task { try await shared.token() }
        await until("the expired token's refresh is armed") { clock.pending == [SharedAccessToken.stallLimit] }
        clock.advance(by: SharedAccessToken.stallLimit)
        _ = try? await stuck.value

        #expect(events == [
            "asked MSAL",
            "joined the call in flight",
            "MSAL answered",
            "from cache",
            "asked MSAL",
            "MSAL failed: no answer in 5 s",
        ])
    }

    @Test("a token step is written to the connection log as a timed line")
    func tokenStepIsLogged() {
        let log = LiveConnectionLog(now: { [now] in now.value })
        log.append("token", TokenEvent.asked)
        now.value = now.value.addingTimeInterval(1.5)
        log.append("token", TokenEvent.failed("no answer in 5 s"))
        #expect(log.lines == ["+0.0 s token: asked MSAL", "+1.5 s token: MSAL failed: no answer in 5 s"])
    }
}
