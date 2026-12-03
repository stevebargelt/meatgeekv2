#if DEBUG
import Foundation
import Testing
@testable import MeatGeekKit

/// `InjectedTokenProvider`: the Debug-only provider the verify-meatgeek
/// skill launches the app with (`MEATGEEK_VERIFY_ACCESS_TOKEN`).
@Suite("InjectedTokenProvider")
struct InjectedTokenProviderTests {
    /// An unsigned JWT with these claims (the provider never checks a signature).
    static func jwt(_ claims: [String: Any]) -> String {
        let encode = { (data: Data) in
            data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        let header = encode(Data(#"{"alg":"none","typ":"JWT"}"#.utf8))
        let payload = encode(try! JSONSerialization.data(withJSONObject: claims))
        return "\(header).\(payload).sig"
    }

    static let key = InjectedTokenProvider.environmentKey

    @Test("absent, empty or not a JWT: no provider, so the app uses MSAL")
    func noProvider() {
        #expect(InjectedTokenProvider(environment: [:]) == nil)
        #expect(InjectedTokenProvider(environment: [Self.key: "  "]) == nil)
        #expect(InjectedTokenProvider(environment: [Self.key: "not-a-jwt"]) == nil)
        #expect(InjectedTokenProvider(environment: [Self.key: "a.%%%.c"]) == nil)
        #expect(InjectedTokenProvider(environment: [Self.key: Self.jwt(["oid": "x"])]) == nil)
    }

    @Test("starts signed in as the token's account and hands out that token")
    func signedIn() async throws {
        let token = Self.jwt(["name": "Pat Smoker", "upn": "pat@example.com", "oid": "x"])
        let provider = try #require(InjectedTokenProvider(environment: [Self.key: " \(token)\n"]))
        #expect(await provider.currentAccount == SignedInAccount(displayName: "Pat Smoker", email: "pat@example.com"))
        #expect(try await provider.accessToken() == token)
    }

    @Test("the username stands in for a missing name; email wins over upn")
    func claims() {
        #expect(InjectedTokenProvider.account(fromJWT: Self.jwt(["preferred_username": "p@example.com"]))
            == SignedInAccount(displayName: "p@example.com", email: "p@example.com"))
        #expect(InjectedTokenProvider.account(fromJWT: Self.jwt(["name": "P", "email": "e@x", "upn": "u@x"]))
            == SignedInAccount(displayName: "P", email: "e@x"))
    }

    @Test("an app-only token (appid or azp, no name or username) signs in as Verify agent")
    func appOnly() async throws {
        let token = Self.jwt(["oid": "x", "tid": "t", "appid": "a", "roles": [String]()])
        let provider = try #require(InjectedTokenProvider(environment: [Self.key: token]))
        #expect(await provider.currentAccount == SignedInAccount(displayName: "Verify agent", email: nil))
        #expect(try await provider.accessToken() == token)
        #expect(InjectedTokenProvider.account(fromJWT: Self.jwt(["oid": "x", "azp": "a"]))
            == SignedInAccount(displayName: "Verify agent", email: nil))
        #expect(InjectedTokenProvider.account(fromJWT: Self.jwt(["oid": "x", "appid": ""])) == nil)
        #expect(InjectedTokenProvider.account(fromJWT: Self.jwt(["name": "P", "appid": "a"]))
            == SignedInAccount(displayName: "P", email: nil))
    }

    @Test("sign out ends the session; sign in brings the token's account back")
    func signOutAndIn() async throws {
        let provider = try #require(InjectedTokenProvider(environment: [Self.key: Self.jwt(["name": "P"])]))
        try await provider.signOut()
        #expect(await provider.currentAccount == nil)
        await #expect(throws: TokenProviderError.signInRequired) { try await provider.accessToken() }
        #expect(try await provider.signIn() == SignedInAccount(displayName: "P", email: nil))
        #expect(await provider.currentAccount != nil)
    }
}
#endif
