#if DEBUG
import Foundation

/// Debug builds only (#882): the live proof's way to act "elsewhere" as the
/// signed-in acceptance user. The proof (MeatGeekLiveUITests) launches the
/// app with `MEATGEEK_LIVE_TOKEN_FILE`, a path in its runner's handshake
/// directory on the Mac (apps/ios/scripts/run-live-proof.sh deletes it at the
/// end of the run, with the simulator). Each access token the app hands its
/// API calls is written there whole, with the API's base URL, so the proof
/// makes the same API calls the web app makes (`PUT /cooks/{cookId}/targets`,
/// `POST …/acknowledge`) as the same user, while the Cook screen is open.
///
/// Release builds do not contain this type, and the app wraps its provider
/// only under `#if DEBUG` and the live proof's `MEATGEEK_LIVE_LOG=1`
/// (MeatGeekApp.swift), so a shipped app never writes a token anywhere.
/// The file is the owner's only (0600); nothing here prints the token.
public struct LiveTokenHandoff: TokenProvider {
    public static let environmentKey = "MEATGEEK_LIVE_TOKEN_FILE"

    private let inner: any TokenProvider
    private let apiBaseURL: URL
    private let write: @Sendable (Data) -> Void

    /// Nil when `MEATGEEK_LIVE_TOKEN_FILE` is unset or blank: the app then
    /// uses `inner` as it is.
    public init?(wrapping inner: any TokenProvider, apiBaseURL: URL, environment: [String: String]) {
        let path = environment[Self.environmentKey]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !path.isEmpty else { return nil }
        self.init(wrapping: inner, apiBaseURL: apiBaseURL, write: Self.fileWriter(path: path))
    }

    init(wrapping inner: any TokenProvider, apiBaseURL: URL, write: @escaping @Sendable (Data) -> Void) {
        self.inner = inner
        self.apiBaseURL = apiBaseURL
        self.write = write
    }

    public func signIn() async throws -> SignedInAccount {
        try await inner.signIn()
    }

    public func signOut() async throws {
        try await inner.signOut()
    }

    /// `inner`'s token, written to the file before it is returned.
    public func accessToken() async throws -> String {
        let token = try await inner.accessToken()
        write(Self.payload(token: token, apiBaseURL: apiBaseURL))
        return token
    }

    public var currentAccount: SignedInAccount? {
        get async { await inner.currentAccount }
    }

    /// `{"accessToken": …, "apiBaseURL": …}`, as the proof's `LiveAPI` reads it.
    static func payload(token: String, apiBaseURL: URL) -> Data {
        let object = ["accessToken": token, "apiBaseURL": apiBaseURL.absoluteString]
        return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
    }

    /// Replaces the file whole (atomic), so the proof never reads half a
    /// token, readable by its owner only. A write that fails is dropped: the
    /// proof's step then fails naming the missing file.
    static func fileWriter(path: String) -> @Sendable (Data) -> Void {
        { data in
            let url = URL(fileURLWithPath: path)
            guard (try? data.write(to: url, options: [.atomic])) != nil else { return }
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
        }
    }
}
#endif
