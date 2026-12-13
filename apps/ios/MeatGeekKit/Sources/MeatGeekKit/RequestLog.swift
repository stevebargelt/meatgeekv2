import Foundation
import HTTPTypes
import OpenAPIRuntime

/// #656: each API request the app sends, with times, for the live proof. Off
/// in the real app; under `MEATGEEK_LIVE_LOG=1` (`LiveConnectionLog.environmentKey`)
/// the app writes every line to a file the proof's runner prints when the
/// test fails, and shows the requests still waiting, so a screen that never
/// appears names the request it was waiting for:
///
///     GET /cooks/c1 sent 31.2 s ago, token after 0.1 s, no answer
///
/// A line holds only the request's method and path (no query), its status,
/// and times: never a header (so never the bearer token), a body or a query.
public final class RequestLog: @unchecked Sendable {
    /// The file the app writes, in its Caches directory. The runner reads it
    /// from the simulator's app container (apps/ios/scripts/run-live-proof.sh).
    public static let fileName = "meatgeek-requests.log"

    private struct Entry {
        let request: String
        let sent: Date
        var token: Date?
    }

    private let lock = NSLock()
    private let now: @Sendable () -> Date
    private let write: @Sendable (String) -> Void
    private var first: Date?
    private var nextID = 0
    /// The requests not yet answered, by the order they were sent.
    private var pending: [Int: Entry] = [:]

    /// - Parameters:
    ///   - now: the clock each step is read on.
    ///   - write: takes each line as it is made (the app appends it to the file).
    public init(now: @escaping @Sendable () -> Date, write: @escaping @Sendable (String) -> Void = { _ in }) {
        self.now = now
        self.write = write
    }

    /// The requests sent and not yet answered, one line each, oldest first;
    /// empty when there are none.
    public func waiting() -> [String] {
        lock.withLock {
            let at = now()
            return pending.keys.sorted().compactMap { id in
                guard let entry = pending[id] else { return nil }
                let sent = "\(entry.request) sent \(Self.seconds(at.timeIntervalSince(entry.sent))) s ago"
                guard let token = entry.token else { return sent + ", no access token yet" }
                return sent + ", token after \(Self.seconds(token.timeIntervalSince(entry.sent))) s, no answer"
            }
        }
    }

    /// Records `request` as sent; the returned mark records its next steps.
    func sent(_ request: HTTPRequest) -> RequestLogMark {
        let described = Self.describe(request)
        return lock.withLock {
            let at = now()
            let id = nextID
            nextID += 1
            pending[id] = Entry(request: described, sent: at)
            line(at, "\(described) sent")
            return RequestLogMark(log: self, id: id)
        }
    }

    fileprivate func tokenAcquired(_ id: Int) {
        lock.withLock {
            guard var entry = pending[id] else { return }
            let at = now()
            entry.token = at
            pending[id] = entry
            line(at, "\(entry.request) token after \(Self.seconds(at.timeIntervalSince(entry.sent))) s")
        }
    }

    /// #919: the request got no answer within `limit` and is sent once more.
    /// The live proof's runner counts these lines (`sentAgainMarker`).
    fileprivate func sentAgain(_ id: Int, after limit: Duration) {
        lock.withLock {
            guard let entry = pending[id] else { return }
            line(now(), "\(entry.request) no answer in \(limit.components.seconds) s; \(Self.sentAgainMarker)")
        }
    }

    /// What every retry line ends with; apps/ios/scripts/run-live-proof.sh
    /// counts the lines holding it.
    public static let sentAgainMarker = "sent once more"

    fileprivate func ended(_ id: Int, _ outcome: String) {
        lock.withLock {
            guard let entry = pending.removeValue(forKey: id) else { return }
            let at = now()
            let before = entry.token == nil ? ", before its token" : ""
            line(at, "\(entry.request) \(outcome) after \(Self.seconds(at.timeIntervalSince(entry.sent))) s\(before)")
        }
    }

    /// Called with the lock held, so lines are written in order.
    private func line(_ at: Date, _ text: String) {
        let start = first ?? at
        first = start
        write("+\(Self.seconds(at.timeIntervalSince(start))) s \(text)")
    }

    /// `GET /cooks/c1`: the method and the path without its query.
    static func describe(_ request: HTTPRequest) -> String {
        let path = request.path.map { String($0.prefix { $0 != "?" && $0 != "#" }) } ?? "?"
        return "\(request.method.rawValue) \(path)"
    }

    /// Why a request ended without an answer, without its error's message.
    static func reason(_ error: any Error) -> String {
        if let error = error as? ClientError { return reason(error.underlyingError) }
        if error is CancellationError { return "cancelled" }
        if let error = error as? URLError { return "URLError \(error.code.rawValue)" }
        return String(describing: type(of: error))
    }

    static func seconds(_ interval: TimeInterval) -> String {
        String(format: "%.1f", interval)
    }
}

/// One request's place in a `RequestLog`. `BearerTokenMiddleware` marks its
/// token through `current`, a task local `RequestLogMiddleware` sets.
struct RequestLogMark: Sendable {
    @TaskLocal static var current: RequestLogMark?

    let log: RequestLog
    let id: Int

    func tokenAcquired() { log.tokenAcquired(id) }
    func sentAgain(after limit: Duration) { log.sentAgain(id, after: limit) }
    func answered(_ status: HTTPResponse.Status) { log.ended(id, "\(status.code)") }
    func failed(_ error: any Error) { log.ended(id, "failed (\(RequestLog.reason(error)))") }
}

/// Records each request in `log`: sent, its token, and its answer or error.
/// The client's first middleware, so a request is logged from the moment the
/// app hands it to the client. A request counts as answered when its status
/// and headers arrive: a body that stalls after them is not shown as waiting.
struct RequestLogMiddleware: ClientMiddleware {
    let log: RequestLog

    func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let mark = log.sent(request)
        do {
            let (response, responseBody) = try await RequestLogMark.$current.withValue(mark) {
                try await next(request, body, baseURL)
            }
            mark.answered(response.status)
            return (response, responseBody)
        } catch {
            mark.failed(error)
            throw error
        }
    }
}
