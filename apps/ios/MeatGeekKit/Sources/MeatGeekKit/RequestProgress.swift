import Foundation

/// What an API request that has not answered is waiting for (#656).
public enum RequestWait: Equatable, Sendable, CustomStringConvertible {
    /// The bearer token: `TokenProvider.accessToken()` (MSAL's silent token).
    case token
    /// The API's answer: the token came and the request was handed to the
    /// transport (URLSession).
    case api

    public var description: String {
        switch self {
        case .token: "no access token"
        case .api: "no answer from the API"
        }
    }
}

/// How far one API request got, for a caller that gives up on it (#656):
/// Start's "got no answer" says which step each attempt was stuck in, so the
/// live proof tells a silent token from a request that never came back.
///
/// The caller sets `current` for the request (a task local, so it reaches
/// the client's `BearerTokenMiddleware` through `Deadline`'s tasks), and
/// the middleware marks each step as it begins. Nothing is marked for a
/// request that does not go through the middleware (`StubAPI`).
public final class RequestProgress: @unchecked Sendable {
    @TaskLocal public static var current: RequestProgress?

    private let lock = NSLock()
    private var step: RequestWait?

    public init() {}

    /// The step begun last; nil before the middleware ran.
    public var waitingFor: RequestWait? {
        lock.withLock { step }
    }

    func begin(_ step: RequestWait) {
        lock.withLock { self.step = step }
    }
}
