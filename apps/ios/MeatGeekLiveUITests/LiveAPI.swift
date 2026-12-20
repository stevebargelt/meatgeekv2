import Foundation

/// #882: the live proof's "elsewhere". The app, launched with
/// `MEATGEEK_LIVE_TOKEN_FILE` (`environmentKey`, MeatGeekKit's Debug-only
/// `LiveTokenHandoff`), writes each access token it uses, with the API's base
/// URL, to `fileName` in the runner's handshake directory. The proof reads it
/// again before every call (the app refreshes its token) and makes the calls
/// the web app makes, as the same acceptance user, while the cook screen is
/// open: the screen can then only show the change through a push.
///
/// The token is never printed, logged or attached: a failure names the
/// method, the path, the status and the API's error code only.
struct LiveAPI: Sendable {
    /// `LiveTokenHandoff.environmentKey` in MeatGeekKit: the same name.
    static let environmentKey = "MEATGEEK_LIVE_TOKEN_FILE"
    static let fileName = "token.json"

    let dir: String

    var path: String { (dir as NSString).appendingPathComponent(Self.fileName) }

    /// The token and the base URL from the handoff file's JSON, or nil.
    nonisolated static func parse(_ data: Data) -> (token: String, baseURL: URL)? {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let token = object["accessToken"] as? String, !token.isEmpty,
            let base = (object["apiBaseURL"] as? String).flatMap(URL.init(string:))
        else { return nil }
        return (token, base)
    }

    /// The error code of an API error body (`{"error":{"code":…}}`), if any.
    nonisolated static func errorCode(_ data: Data) -> String? {
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return (object?["error"] as? [String: Any])?["code"] as? String
    }

    /// Sends one request and returns its JSON body; throws unless the API
    /// answers 200 within `LiveBound.app`.
    func send(
        _ method: String, _ apiPath: String, query: [URLQueryItem] = [], body: [String: Any]? = nil,
        session: URLSession = .shared
    ) throws -> Any {
        guard let data = FileManager.default.contents(atPath: path) else {
            throw LiveFailure("the app wrote no \(Self.fileName) in the runner's handshake directory (a Release build?)")
        }
        guard let handoff = Self.parse(data) else {
            throw LiveFailure("\(Self.fileName) holds no access token and API base URL")
        }
        let token = handoff.token
        let base = handoff.baseURL
        let what = "\(method) \(apiPath)"
        guard var components = URLComponents(url: base.appendingPathComponent(apiPath), resolvingAgainstBaseURL: false)
        else { throw LiveFailure("\(what): no URL from the API's base URL") }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw LiveFailure("\(what): no URL") }
        var request = URLRequest(url: url, timeoutInterval: LiveBound.app)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let answer = Answer()
        let done = DispatchSemaphore(value: 0)
        session.dataTask(with: request) { data, response, error in
            answer.set(data: data, status: (response as? HTTPURLResponse)?.statusCode, error: error)
            done.signal()
        }.resume()
        // URLSession gives up at the request's timeout; a few seconds more for it to say so.
        guard done.wait(timeout: .now() + LiveBound.app + 5) == .success else {
            throw LiveFailure("\(what): no answer within \(Int(LiveBound.app)) s")
        }
        let (answered, status, failure) = answer.get()
        if let failure { throw LiveFailure("\(what) failed: \(failure.localizedDescription)") }
        guard status == 200 else {
            let code = answered.flatMap(Self.errorCode).map { " \($0)" } ?? ""
            throw LiveFailure("\(what) answered \(status.map { String($0) } ?? "no status")\(code)")
        }
        guard let answered, let json = try? JSONSerialization.jsonObject(with: answered) else {
            throw LiveFailure("\(what) answered 200 with no JSON body")
        }
        return json
    }

    /// The URLSession callback's answer, read once the semaphore signals.
    private final class Answer: @unchecked Sendable {
        private let lock = NSLock()
        private var data: Data?
        private var status: Int?
        private var error: (any Error)?
        func set(data: Data?, status: Int?, error: (any Error)?) {
            lock.lock()
            defer { lock.unlock() }
            self.data = data
            self.status = status
            self.error = error
        }
        func get() -> (Data?, Int?, (any Error)?) {
            lock.lock()
            defer { lock.unlock() }
            return (data, status, error)
        }
    }

    // MARK: The calls

    /// The acceptance user's active cook on `deviceID` (GET /cooks), as JSON.
    func activeCook(on deviceID: String) throws -> [String: Any] {
        let page = try send("GET", "cooks", query: [
            URLQueryItem(name: "deviceId", value: deviceID), URLQueryItem(name: "status", value: "active"),
        ])
        guard let cook = ((page as? [String: Any])?["cooks"] as? [[String: Any]])?.first else {
            throw LiveFailure("GET /cooks lists no active cook on \(deviceID)")
        }
        return cook
    }

    /// #1074: how many times the cleanup's API stop (`stopActiveCooks`) tries.
    /// Each request waits at most `LiveBound.app` + 5 s (35 s, `send`'s
    /// semaphore), and an attempt is one GET plus one POST per active cook,
    /// so with the one cook a device holds the fallback adds at most about
    /// 3 × 2 × 35 s to a failed run's teardown.
    static let cleanupAttempts = 3

    /// #1074: the cleanup's stop when the app's own Stop failed (in runs
    /// 50265033818 and 50469927636 the app's `POST /cooks/{id}/stop` got no
    /// answer twice, the cook stayed active and the dev
    /// `device-silent-during-cook` alert stayed fired for hours). Called from
    /// the test runner, not the app: it lists the acceptance user's active
    /// cooks on `deviceID` and stops each (the stop answers 200 for a cook
    /// already completed). Each attempt opens a fresh URLSession from
    /// `configuration` (`.ephemeral` in the proof; offline tests stub its
    /// protocol), so a connection that stopped answering is not reused, and
    /// cancels what the attempt left in flight. The first page of
    /// `GET /cooks` is enough: a device has at most one active cook.
    /// Returns what it did.
    func stopActiveCooks(on deviceID: String, configuration: URLSessionConfiguration) throws -> String {
        try LiveRetry.attempts(Self.cleanupAttempts) {
            let session = URLSession(configuration: configuration)
            defer { session.invalidateAndCancel() }
            let page = try send("GET", "cooks", query: [
                URLQueryItem(name: "deviceId", value: deviceID), URLQueryItem(name: "status", value: "active"),
            ], session: session)
            guard let cooks = (page as? [String: Any])?["cooks"] as? [[String: Any]] else {
                throw LiveFailure("GET /cooks answered no cooks array")
            }
            let ids = cooks.compactMap { $0["id"] as? String }
            if ids.isEmpty { return "no cook was active on \(deviceID)" }
            for id in ids {
                _ = try send("POST", "cooks/\(id)/stop", session: session)
            }
            return "stopped \(ids.joined(separator: ", ")) on \(deviceID)"
        }
    }

    /// GET /cooks/{cookId}: the cook as it is now.
    func cook(_ cookID: String) throws -> [String: Any] {
        guard let cook = try send("GET", "cooks/\(cookID)") as? [String: Any] else {
            throw LiveFailure("GET /cooks/{cookId} answered no cook object")
        }
        return cook
    }

    /// PUT /cooks/{cookId}/targets, as the web app's Save cuts sends it.
    @discardableResult
    func putTargets(_ cookID: String, smokerTarget: Double?, cuts: [[String: Any]]) throws -> [String: Any] {
        var body: [String: Any] = ["cuts": cuts]
        if let smokerTarget { body["smokerTarget"] = smokerTarget }
        guard let cook = try send("PUT", "cooks/\(cookID)/targets", body: body) as? [String: Any] else {
            throw LiveFailure("PUT /cooks/{cookId}/targets answered no cook object")
        }
        return cook
    }

    /// POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge.
    @discardableResult
    func acknowledge(_ cookID: String, milestone: String) throws -> [String: Any] {
        guard let cook = try send("POST", "cooks/\(cookID)/milestones/\(milestone)/acknowledge") as? [String: Any] else {
            throw LiveFailure("POST …/acknowledge answered no cook object")
        }
        return cook
    }

    /// A stored cook's Cuts as `CutInput`s (UpdateCookTargetsRequest): what
    /// the web app's Save cuts sends for the Cuts it did not change.
    nonisolated static func cutInputs(of cook: [String: Any]) -> [[String: Any]] {
        let cuts = cook["cuts"] as? [[String: Any]] ?? []
        return cuts.map { cut in
            var input = cut.filter { ["id", "name", "meatType", "weight", "foodPort"].contains($0.key) }
            input["milestones"] = (cut["milestones"] as? [[String: Any]] ?? []).map { milestone in
                milestone.filter { ["id", "temperature", "action", "smokerTarget"].contains($0.key) }
            }
            return input
        }
    }
}
