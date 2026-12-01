import Foundation
public import MeatGeekKit
import MSAL
import UIKit

/// The real `TokenProvider`: Entra ID through MSAL.
///
/// - Sign-in runs the authorization-code flow with PKCE in the system browser
///   (`ASWebAuthenticationSession`, MSAL's `.authenticationSession` webview).
///   The app is a public client: there is no secret. It never hands sign-in
///   to the Microsoft Authenticator broker, even when it is installed (see
///   `init`).
/// - Tokens live in MSAL's keychain cache; there is no other token store. The
///   cache's keychain group is the app's own bundle id, which every app may
///   use without a keychain-sharing entitlement (see apps/ios/README.md).
/// - `accessToken()` is `acquireTokenSilent` (cache, then refresh token),
///   behind `SharedAccessToken` (#484): one token shared until near expiry,
///   one call in flight at a time, a stalled call given up. When MSAL says
///   the user must interact, or there is no account, it throws
///   `TokenProviderError.signInRequired`. Sign-in and sign-out forget the
///   shared token.
///
/// Main-actor isolated: MSAL's application object is not thread-safe to share,
/// and interactive sign-in presents from the key window.
@MainActor
public final class MSALTokenProvider: TokenProvider {
    private let application: MSALPublicClientApplication
    private let scopes: [String]
    /// #484: the cached token and the one `acquireTokenSilent` in flight.
    private let shared: SharedAccessToken

    /// - Parameters:
    ///   - config: a `.ready` config (non-empty client id).
    ///   - bundleIdentifier: the app's bundle id; the redirect URI is
    ///     `msauth.<bundleIdentifier>://auth`, as registered by bootstrap.sh.
    public init(config: AppConfig, bundleIdentifier: String) throws {
        // Sign-in goes through the system browser (goal HAR-157): MSAL would
        // otherwise hand interactive sign-in to Microsoft Authenticator
        // whenever it is installed. Brokered auth is a separate decision
        // (HAR-171). Must be set before the application object is created:
        // MSAL reads it in init, where with the broker on it also requires the
        // msauthv2/msauthv3 query schemes the Info.plist no longer has.
        MSALGlobalConfig.brokerAvailability = .none
        let authority = try MSALAADAuthority(url: config.authorityURL)
        let msalConfig = MSALPublicClientApplicationConfig(
            clientId: config.clientID,
            redirectUri: Self.redirectURI(bundleIdentifier: bundleIdentifier),
            authority: authority
        )
        // The app's own keychain group: no keychain-access-groups entitlement
        // needed (MSAL's default group, com.microsoft.adalcache, needs one).
        msalConfig.cacheConfig.keychainSharingGroup = bundleIdentifier
        let application = try MSALPublicClientApplication(configuration: msalConfig)
        self.application = application
        // MSAL adds openid, profile and offline_access itself.
        let scopes = [config.apiScope]
        self.scopes = scopes
        shared = SharedAccessToken(
            fetch: { try await Self.silentToken(application: application, scopes: scopes) },
            now: { Date() },
            sleep: LiveServices.realSleep
        )
    }

    /// `msauth.<bundle id>://auth`, the registration's redirect URI.
    public nonisolated static func redirectURI(bundleIdentifier: String) -> String {
        "msauth.\(bundleIdentifier)://auth"
    }

    /// Hands a URL the app was opened with to MSAL. Returns whether MSAL took
    /// it. With the broker off and the system browser, MSAL gets its redirect
    /// itself, so this is not expected to take anything.
    @discardableResult
    public static func handle(url: URL) -> Bool {
        MSALPublicClientApplication.handleMSALResponse(url, sourceApplication: nil)
    }

    public func signIn() async throws -> SignedInAccount {
        guard let presenter = Self.presentingViewController() else {
            throw TokenProviderError.failed("There is no window to show the sign-in page in.")
        }
        let webview = MSALWebviewParameters(authPresentationViewController: presenter)
        webview.webviewType = .authenticationSession
        let parameters = MSALInteractiveTokenParameters(scopes: scopes, webviewParameters: webview)
        parameters.promptType = .selectAccount
        // #484: the account may change; the next call asks MSAL for its token.
        // Cleared again once the sheet is done: a call made while it was up
        // asked for the previous account, and its answer must not be cached.
        shared.clear()
        defer { shared.clear() }
        let result = try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<SignedInAccount, any Error>) in
            application.acquireToken(with: parameters) { result, error in
                if let result {
                    continuation.resume(returning: Self.signedInAccount(result.account))
                } else {
                    continuation.resume(throwing: Self.map(error))
                }
            }
        }
        return result
    }

    public func signOut() async throws {
        // #484: no token outlives the account it was issued to.
        shared.clear()
        do {
            for account in try application.allAccounts() {
                try application.remove(account)
            }
        } catch {
            throw Self.map(error)
        }
    }

    /// #484: through `SharedAccessToken`, so callers share one cached token
    /// and at most one `acquireTokenSilent` that has not been given up is in
    /// flight (a stalled one is abandoned, not cancelled: MSAL has no cancel).
    public func accessToken() async throws -> String {
        try await shared.token()
    }

    /// #484: each token step, for the live proof's connection log.
    public var onTokenEvent: (@MainActor (TokenEvent) -> Void)? {
        get { shared.onEvent }
        set { shared.onEvent = newValue }
    }

    /// MSAL's `acquireTokenSilent`: from its keychain cache, or refreshed.
    private static func silentToken(
        application: MSALPublicClientApplication, scopes: [String]
    ) async throws -> ExpiringToken {
        guard let account = (try? application.allAccounts())?.first else { throw TokenProviderError.signInRequired }
        let parameters = MSALSilentTokenParameters(scopes: scopes, account: account)
        return try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<ExpiringToken, any Error>) in
            application.acquireTokenSilent(with: parameters) { result, error in
                if let result {
                    // MSAL always sets expiresOn on an access token; without
                    // one the token is used once and not cached.
                    let expiresOn = result.expiresOn ?? .distantPast
                    continuation.resume(returning: ExpiringToken(value: result.accessToken, expiresOn: expiresOn))
                } else {
                    continuation.resume(throwing: Self.map(error))
                }
            }
        }
    }

    public var currentAccount: SignedInAccount? {
        cachedAccount().map(Self.signedInAccount)
    }

    // MARK: - Helpers

    private func cachedAccount() -> MSALAccount? {
        (try? application.allAccounts())?.first
    }

    private nonisolated static func signedInAccount(_ account: MSALAccount) -> SignedInAccount {
        signedInAccount(claims: account.accountClaims, username: account.username)
    }

    /// The account from its ID token claims and MSAL username: the name is the
    /// `name` claim, else the username; the email (what a new profile is
    /// created with, #546) is the `email` claim, else the username, which for
    /// an Entra account is its sign-in address.
    public nonisolated static func signedInAccount(claims: [String: Any]?, username: String?) -> SignedInAccount {
        let name = claims?["name"] as? String
        let email = claims?["email"] as? String
        return SignedInAccount(displayName: name ?? username ?? "Signed in", email: email ?? username)
    }

    /// MSAL's errors as `TokenProviderError`.
    private nonisolated static func map(_ error: (any Error)?) -> TokenProviderError {
        guard let error = error as NSError? else {
            return .failed("Sign-in returned neither a result nor an error.")
        }
        if error.domain == MSALErrorDomain {
            switch error.code {
            case MSALError.interactionRequired.rawValue:
                return .signInRequired
            case MSALError.userCanceled.rawValue:
                return .cancelled
            default:
                break
            }
        }
        let description = error.userInfo[MSALErrorDescriptionKey] as? String ?? error.localizedDescription
        return .failed(description)
    }

    /// The top-most view controller of the foreground window, to present the
    /// browser sheet from.
    private static func presentingViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        let window = scene?.keyWindow ?? scene?.windows.first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}
