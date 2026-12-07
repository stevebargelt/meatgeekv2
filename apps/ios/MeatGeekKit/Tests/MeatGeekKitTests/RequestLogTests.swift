import Foundation
import HTTPTypes
import MeatGeekAPI
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

/// #656: the live proof's request log, through the real client (the
/// middlewares, then a fake transport), on a clock the test moves.
@Suite("RequestLog")
@MainActor
struct RequestLogTests {
    nonisolated static let token = "eyJ0eXAiOiJKV1Qi.secret-token-value"

    /// A client on `transport` whose token comes from `accessToken`, logging to a
    /// `RequestLog` on `now`; `lines` gets every line it writes.
    static func client(
        now: Box<Date>, lines: Recorder<String>, transport: any ClientTransport,
        accessToken: @escaping AccessTokenProvider
    ) -> (Client, RequestLog) {
        let log = RequestLog(now: { now.value }, write: { lines.record($0) })
        let client = APIClientFactory.makeClient(
            baseURL: URL(string: "https://api.example/api")!, accessToken: accessToken, transport: transport,
            requestLog: log
        )
        return (client, log)
    }

    @Test("#656: a request with its token and no answer is named with its age and its token's")
    func waitingForTheAPI() async {
        let hang = Hang()
        defer { hang.release() }
        let now = Box(fixedNow)
        let lines = Recorder<String>()
        let (client, log) = Self.client(now: now, lines: lines, transport: HangingTransport(hang: hang)) {
            now.value = fixedNow.addingTimeInterval(0.1)
            return Self.token
        }
        let call = Task { try await client.getCook(.init(path: .init(cookId: "c1"))) }
        await until("the request reaches the transport") { hang.waiting == 1 }
        now.value = fixedNow.addingTimeInterval(31.3)

        #expect(log.waiting() == ["GET /cooks/c1 sent 31.3 s ago, token after 0.1 s, no answer"])

        hang.release()
        _ = try? await call.value
        #expect(log.waiting().isEmpty)
        #expect(lines.all == [
            "+0.0 s GET /cooks/c1 sent",
            "+0.1 s GET /cooks/c1 token after 0.1 s",
            "+31.3 s GET /cooks/c1 500 after 31.3 s",
        ])
    }

    @Test("#656: a request whose token never comes says so, and sends nothing")
    func waitingForTheToken() async {
        let hang = Hang()
        defer { hang.release() }
        let now = Box(fixedNow)
        let lines = Recorder<String>()
        let transport = FakeTransport(response: .init(status: .ok, body: nil))
        let (client, log) = Self.client(now: now, lines: lines, transport: transport) {
            await hang.forever()
            throw TokenUnavailable()
        }
        let call = Task { try await client.stopCook(.init(path: .init(cookId: "c1"))) }
        await until("the token is asked for") { hang.waiting == 1 }
        now.value = fixedNow.addingTimeInterval(12)

        #expect(log.waiting() == ["POST /cooks/c1/stop sent 12.0 s ago, no access token yet"])

        hang.release()
        _ = try? await call.value
        #expect(log.waiting().isEmpty)
        #expect(lines.all.last == "+12.0 s POST /cooks/c1/stop failed (TokenUnavailable) after 12.0 s, before its token")
        #expect(await transport.requests.isEmpty)
    }

    @Test("#656: an answered request leaves the waiting list, and several waiting ones are listed oldest first")
    func answeredAndOrder() async {
        let hang = Hang()
        defer { hang.release() }
        let now = Box(fixedNow)
        let lines = Recorder<String>()
        let (client, log) = Self.client(now: now, lines: lines, transport: HangingTransport(hang: hang)) { Self.token }
        let first = Task { try await client.getCook(.init(path: .init(cookId: "a"))) }
        await until("the first request hangs") { hang.waiting == 1 }
        now.value = fixedNow.addingTimeInterval(2)
        let second = Task { try await client.getCook(.init(path: .init(cookId: "b"))) }
        await until("the second request hangs") { hang.waiting == 2 }
        now.value = fixedNow.addingTimeInterval(5)

        #expect(log.waiting() == [
            "GET /cooks/a sent 5.0 s ago, token after 0.0 s, no answer",
            "GET /cooks/b sent 3.0 s ago, token after 0.0 s, no answer",
        ])
        hang.release()
        _ = try? await first.value
        _ = try? await second.value
        #expect(log.waiting().isEmpty)
    }

    @Test("#656: no line carries the bearer token, a header, a query or a body")
    func noSecrets() async throws {
        let now = Box(fixedNow)
        let lines = Recorder<String>()
        let log = RequestLog(now: { now.value }, write: { lines.record($0) })
        var request = HTTPRequest(method: .post, scheme: "https", authority: "api.example", path: "/devices/claim?code=ABCD-EFGH-JKMN#frag")
        request.headerFields[.authorization] = "Bearer \(Self.token)"
        request.headerFields[.cookie] = "session=cookie-value"
        let body = HTTPBody("{\"claimCode\":\"ABCD-EFGH-JKMN\"}")
        let middleware = RequestLogMiddleware(log: log)
        _ = try await middleware.intercept(request, body: body, baseURL: URL(string: "https://api.example/api")!, operationID: "claimDevice") { _, _, _ in
            #expect(log.waiting() == ["POST /devices/claim sent 0.0 s ago, no access token yet"])
            return (HTTPResponse(status: .created), nil)
        }

        let all = lines.all + log.waiting()
        #expect(lines.all == ["+0.0 s POST /devices/claim sent", "+0.0 s POST /devices/claim 201 after 0.0 s, before its token"])
        for line in all {
            for secret in [Self.token, "Bearer", "ABCD", "cookie-value", "?", "#"] {
                #expect(!line.contains(secret), "\(line) holds \(secret)")
            }
        }
    }

    @Test("#656: a failure names the error's kind, never its message")
    func reasons() {
        #expect(RequestLog.reason(URLError(.timedOut)) == "URLError -1001")
        #expect(RequestLog.reason(CancellationError()) == "cancelled")
        #expect(RequestLog.reason(TokenProviderError.failed("secret detail")) == "TokenProviderError")
    }
}
