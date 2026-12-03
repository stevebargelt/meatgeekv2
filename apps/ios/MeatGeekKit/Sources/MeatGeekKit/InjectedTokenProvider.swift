#if DEBUG
import Foundation

/// Debug builds only: a `TokenProvider` holding one API access token handed
/// to the app at launch in `MEATGEEK_VERIFY_ACCESS_TOKEN`, so an agent can
/// drive the real app against dev without Microsoft's sign-in sheet
/// (.claude/skills/verify-meatgeek, the iOS section): as the account `az` is
/// signed in as, or, with an app-only token, as the agent identity whose
/// token it is. Release builds do not contain this type, and the app chooses
/// it only under `#if DEBUG` (MeatGeekApp.swift), so a shipped app never
/// takes a token from its environment.
///
/// The account shown is read from the token's own claims; an app-only token
/// has no name to read and shows `appOnlyDisplayName`. Nothing here checks
/// the token: the API does, and answers 401 to one that is expired or for
/// another audience.
public actor InjectedTokenProvider: TokenProvider {
    public static let environmentKey = "MEATGEEK_VERIFY_ACCESS_TOKEN"

    private let token: String
    private let tokenAccount: SignedInAccount
    private var account: SignedInAccount?

    /// Nil when the variable is unset or empty, or is not a JWT whose claims
    /// name an account or an app.
    public init?(environment: [String: String]) {
        let raw = environment[Self.environmentKey]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !raw.isEmpty, let account = Self.account(fromJWT: raw) else { return nil }
        token = raw
        tokenAccount = account
        self.account = account
    }

    public func signIn() async throws -> SignedInAccount {
        account = tokenAccount
        return tokenAccount
    }

    public func signOut() async throws {
        account = nil
    }

    public func accessToken() async throws -> String {
        guard account != nil else { throw TokenProviderError.signInRequired }
        return token
    }

    public var currentAccount: SignedInAccount? { account }

    /// The name an app-only token signs in as: the pipeline agent run's
    /// identity has no person's name or username to show.
    static let appOnlyDisplayName = "Verify agent"

    /// The account a JWT's payload names: `name` to show (or the username),
    /// and `email`, `upn`, `preferred_username` or `unique_name` as the email.
    /// An app-only token (none of those, but an `appid` or `azp`) is
    /// `Verify agent` with no email.
    static func account(fromJWT jwt: String) -> SignedInAccount? {
        let parts = jwt.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var base64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let text = { (key: String) -> String? in
            (claims[key] as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
        let username = text("email") ?? text("upn") ?? text("preferred_username") ?? text("unique_name")
        if let displayName = text("name") ?? username {
            return SignedInAccount(displayName: displayName, email: username)
        }
        guard (text("appid") ?? text("azp")) != nil else { return nil }
        return SignedInAccount(displayName: appOnlyDisplayName, email: nil)
    }
}
#endif
