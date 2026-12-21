import Foundation
import HTTPTypes
public import OpenAPIRuntime
import OpenAPIURLSession

/// #919: how long the app waits for the API, and which requests it sends
/// twice. Now and then a request routed to a dev Functions instance that is
/// stopping gets no answer at all, and URLSession would wait out its 60 s
/// default. So each attempt has a time limit, and a request that is safe to
/// repeat is sent once more when the first attempt got no answer.
///
/// Safe to repeat: GET, HEAD, OPTIONS, PUT and DELETE, and the POSTs the API
/// makes idempotent: `claimDevice` (a second claim with the same code by the
/// same user answers 200 with the stored device). A POST that creates
/// something (start a Cook, negotiate) and a PATCH are sent once; Start and
/// Stop have their own resend (`Resend`, 10 s × 2), whose attempt ends before
/// this limit does. A body that can be read only once is never sent twice.
///
/// Only the time limit running out is retried. An HTTP error status is an
/// answer, and a request that fails fast (offline, a refused connection) or
/// that its caller cancelled throws as it came. Mirrors
/// apps/web/src/api/request-policy.ts (20 s there: the web has no proof bound
/// to fit under).
public enum RequestPolicy {
    /// Each attempt's time limit: a dev cold start (about 10 s) fits, and a
    /// dropped first attempt plus the answer to the second fits inside the
    /// live proof's 30 s wait for a screen (`LiveBound.app`). A screen read
    /// that can wait behind another in flight is given two (`LiveBound.pushedRead`).
    public static let timeLimit: Duration = .seconds(15)
    /// How many more times a request that is safe to repeat is sent.
    public static let retriesWhenSafe = 1

    static let safeMethods: Set<HTTPRequest.Method> = [.get, .head, .options, .put, .delete]
    /// The operations whose POST the API makes idempotent.
    static let idempotentPosts: Set<String> = ["claimDevice"]

    /// Whether `request` may be sent again after an attempt got no answer.
    static func isSafeToRepeat(_ request: HTTPRequest, body: HTTPBody?, operationID: String) -> Bool {
        if let body, body.iterationBehavior == .single { return false }
        if safeMethods.contains(request.method) { return true }
        return request.method == .post && idempotentPosts.contains(operationID)
    }
}

/// What a request that never got an answer throws (wrapped in the client's
/// `ClientError`); its description is the message a screen shows.
public struct NoAnswerError: Error, Equatable, Sendable, LocalizedError {
    public static let message =
        "The MeatGeek API did not answer within \(RequestPolicy.timeLimit.components.seconds) seconds. Try again."

    public init() {}

    public var errorDescription: String? { Self.message }
}

/// Applies `RequestPolicy` to every request: wraps the client's transport,
/// below every middleware, so each attempt carries the same token and
/// `traceparent` and the middlewares see one request and its final outcome.
/// (A transport rather than a middleware: a middleware's `next` cannot be
/// handed to `Deadline`, whose work may outlive the call.)
///
/// #1037: an attempt that got no answer was most likely queued on a pooled
/// HTTP/2 connection to a draining instance, and a retry on the same
/// `URLSession` rides that same connection. So an attempt that runs out of
/// time replaces its connection pool (`ConnectionPool.replace`) before the
/// retry: the retry, and every request after it, opens a new connection,
/// which the front end routes to a live instance.
struct RequestPolicyTransport: ClientTransport {
    let connections: ConnectionPool
    let sleep: LiveSleep

    func send(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let safe = RequestPolicy.isSafeToRepeat(request, body: body, operationID: operationID)
        let attempts = 1 + (safe ? RequestPolicy.retriesWhenSafe : 0)
        let mark = RequestLogMark.current
        for attempt in 1...attempts {
            let connection = connections.current
            do {
                return try await Deadline.within(RequestPolicy.timeLimit, sleep: sleep) {
                    try await connection.transport.send(
                        request, body: body, baseURL: baseURL, operationID: operationID
                    )
                }
            } catch is DeadlinePassed {
                connections.replace(connection)
                if attempt < attempts { mark?.sentAgain(after: RequestPolicy.timeLimit) }
            }
        }
        throw NoAnswerError()
    }
}

/// #1037: the connection pool the app's API requests go through, which a
/// request that got no answer replaces. In the app each connection is its
/// own `URLSession`, which keeps its own pool of HTTP connections; a test
/// hands out its own transports.
final class ConnectionPool: @unchecked Sendable {
    /// One pool's transport, and how to close the pool.
    struct Connection: Sendable {
        let transport: any ClientTransport
        let close: @Sendable () -> Void
        fileprivate let id = UUID()
    }

    private let open: @Sendable () -> Connection
    private let lock = NSLock()
    private var connection: Connection

    init(open: @escaping @Sendable () -> Connection) {
        self.open = open
        connection = open()
    }

    /// The pool new attempts go through.
    var current: Connection { lock.withLock { connection } }

    /// Closes `stale` and opens a new pool in its place, unless another
    /// request has already replaced it. Requests still on `stale` finish
    /// there (or run out of time and retry on the new one).
    func replace(_ stale: Connection) {
        let replaced: Bool = lock.withLock {
            guard connection.id == stale.id else { return false }
            connection = open()
            return true
        }
        if replaced { stale.close() }
    }

    /// A test's transport: the same one, whatever replaces it.
    static func fixed(_ transport: any ClientTransport) -> ConnectionPool {
        ConnectionPool { Connection(transport: transport, close: {}) }
    }

    /// The app's: each pool its own `URLSession`, closed with
    /// `finishTasksAndInvalidate` so requests already on it are not cancelled.
    /// `makeSession` is for a test that watches the sessions.
    static func urlSession(
        makeSession: @escaping @Sendable () -> URLSession = { URLSession(configuration: .default) }
    ) -> ConnectionPool {
        ConnectionPool {
            let session = makeSession()
            return Connection(transport: URLSessionTransport(configuration: .init(session: session))) {
                session.finishTasksAndInvalidate()
            }
        }
    }
}
