#if DEBUG
import Foundation
import Testing
@testable import MeatGeekKit

/// `LiveTokenHandoff` (#882): the Debug-only wrapper the live proof launches
/// the app with (`MEATGEEK_LIVE_TOKEN_FILE`), so it can call the API as the
/// signed-in user.
@Suite("LiveTokenHandoff")
struct LiveTokenHandoffTests {
    static let key = LiveTokenHandoff.environmentKey
    static let base = URL(string: "https://api.example.test/api")!

    /// What the wrapper wrote, in order.
    final class Writes: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [Data] = []
        func append(_ data: Data) { lock.withLock { items.append(data) } }
        var all: [Data] { lock.withLock { items } }
    }

    @Test("unset or blank: no wrapper, so the app uses its provider as it is")
    func noWrapper() {
        let inner = FakeTokenProvider(account: SignedInAccount(displayName: "P"))
        #expect(LiveTokenHandoff(wrapping: inner, apiBaseURL: Self.base, environment: [:]) == nil)
        #expect(LiveTokenHandoff(wrapping: inner, apiBaseURL: Self.base, environment: [Self.key: " \n"]) == nil)
    }

    @Test("each token handed out is written with the API's base URL, then returned")
    func writesEachToken() async throws {
        let inner = FakeTokenProvider(account: SignedInAccount(displayName: "P"), token: "tok-1")
        let writes = Writes()
        let handoff = LiveTokenHandoff(wrapping: inner, apiBaseURL: Self.base, write: { writes.append($0) })
        #expect(try await handoff.accessToken() == "tok-1")
        #expect(try await handoff.accessToken() == "tok-1")
        let objects: [[String: String]?] = writes.all.map { (try? JSONSerialization.jsonObject(with: $0)) as? [String: String] }
        let expected: [String: String] = ["accessToken": "tok-1", "apiBaseURL": "https://api.example.test/api"]
        #expect(objects == [expected, expected])
    }

    @Test("no token, nothing written: the provider's error passes through")
    func failurePassesThrough() async {
        let inner = FakeTokenProvider(account: nil)
        let writes = Writes()
        let handoff = LiveTokenHandoff(wrapping: inner, apiBaseURL: Self.base, write: { writes.append($0) })
        await #expect(throws: TokenProviderError.signInRequired) { try await handoff.accessToken() }
        #expect(writes.all.isEmpty)
    }

    @Test("sign in, sign out and the account are the wrapped provider's")
    func delegates() async throws {
        let inner = FakeTokenProvider(signInAccount: SignedInAccount(displayName: "Pat"))
        let handoff = LiveTokenHandoff(wrapping: inner, apiBaseURL: Self.base, write: { _ in })
        #expect(await handoff.currentAccount == nil)
        #expect(try await handoff.signIn() == SignedInAccount(displayName: "Pat"))
        #expect(await handoff.currentAccount == SignedInAccount(displayName: "Pat"))
        try await handoff.signOut()
        #expect(await inner.signOutCount == 1)
        #expect(await handoff.currentAccount == nil)
    }

    @Test("the file writer replaces the file whole, readable by its owner only")
    func fileWriter() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let path = dir.appendingPathComponent("token.json").path
        let write = LiveTokenHandoff.fileWriter(path: path)
        write(Data("first, longer".utf8))
        write(Data("second".utf8))
        #expect(FileManager.default.contents(atPath: path) == Data("second".utf8))
        let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
        #expect(mode == 0o600)
    }
}
#endif
