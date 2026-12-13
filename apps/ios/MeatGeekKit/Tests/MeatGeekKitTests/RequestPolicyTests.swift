import Foundation
import HTTPTypes
import MeatGeekAPI
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

/// #919: the client gives up on an attempt that gets no answer within
/// `RequestPolicy.timeLimit`, sends a request that is safe to repeat once
/// more, and then fails with the app's normal error. The time limit runs on a
/// `VirtualClock`; a dropped attempt hangs on `Hang`, as a request routed to a
/// draining Functions instance does.
@Suite("Request policy")
@MainActor
struct RequestPolicyTests {
    static let baseURL = URL(string: "https://api.example.test/api")!

    static func client(_ transport: any ClientTransport, clock: VirtualClock, log: RequestLog? = nil) -> Client {
        APIClientFactory.makeClient(
            baseURL: baseURL, accessToken: { "token" }, transport: transport, requestLog: log, sleep: clock.sleep
        )
    }

    static let claimBody = Components.Schemas.ClaimDeviceRequest(
        deviceId: "meatgeek3", claimCode: "ABCD-EFGH-JKMN", name: "Brisket Box", location: nil
    )

    /// Moves `clock` past the time limit once `hang` holds `attempt`.
    static func dropAttempt(_ attempt: Int, hang: Hang, clock: VirtualClock) async {
        await until("attempt \(attempt) waiting on its time limit") {
            hang.waiting == attempt && clock.pending == [RequestPolicy.timeLimit]
        }
        clock.advance(by: RequestPolicy.timeLimit)
    }

    @Test("the time limit and retry are named in one place")
    func policy() {
        #expect(RequestPolicy.timeLimit == .seconds(15))
        #expect(RequestPolicy.retriesWhenSafe == 1)
        #expect(NoAnswerError.message == "The MeatGeek API did not answer within 15 seconds. Try again.")
    }

    @Test("a GET whose first attempt gets no answer is sent once more, and the second answer is used")
    func getRetriedOnce() async throws {
        let hang = Hang()
        defer { hang.release() }
        let transport = DroppingTransport(drops: 1, hang: hang, answer: .json(status: .ok, Fixtures.deviceList))
        let clock = VirtualClock()
        let client = Self.client(transport, clock: clock)
        let call = Task { try await client.getDevices() }

        await Self.dropAttempt(1, hang: hang, clock: clock)
        let devices = try await call.value.ok.body.json.devices

        #expect(devices.count == 2)
        #expect(transport.sent == ["getDevices", "getDevices"])
        #expect(transport.authorizations == ["Bearer token", "Bearer token"])
    }

    @Test("a GET with no answer twice fails with the app's normal error, after two attempts")
    func getFailsAfterTwo() async {
        let hang = Hang()
        defer { hang.release() }
        let transport = DroppingTransport(drops: 2, hang: hang, answer: .json(status: .ok, Fixtures.deviceList))
        let clock = VirtualClock()
        let client = Self.client(transport, clock: clock)
        let call = Task { try await client.getDevices() }

        await Self.dropAttempt(1, hang: hang, clock: clock)
        await Self.dropAttempt(2, hang: hang, clock: clock)
        let result = await call.result

        #expect(transport.sent == ["getDevices", "getDevices"])
        guard case .failure(let error) = result else {
            Issue.record("the call answered")
            return
        }
        #expect((error as? ClientError)?.underlyingError as? NoAnswerError == NoAnswerError())
        #expect(APIProblem(error: error) == APIProblem(message: NoAnswerError.message))
    }

    @Test("a claim is sent once more: the API answers a second claim by the same user with the device")
    func claimRetried() async throws {
        let hang = Hang()
        defer { hang.release() }
        let transport = DroppingTransport(drops: 1, hang: hang, answer: .json(status: .ok, Fixtures.claimedDevice))
        let clock = VirtualClock()
        let client = Self.client(transport, clock: clock)
        let call = Task { try await client.claimDevice(body: .json(Self.claimBody)) }

        await Self.dropAttempt(1, hang: hang, clock: clock)
        let device = try await call.value.ok.body.json

        #expect(device.id == "meatgeek3")
        #expect(transport.sent == ["claimDevice", "claimDevice"])
        // Both attempts carried the whole body.
        #expect(transport.bodies.count == 2)
        #expect(transport.bodies.allSatisfy { $0 == transport.bodies.first && !$0.isEmpty })
    }

    @Test("a POST the API does not make idempotent is sent once, then fails with the app's normal error")
    func negotiateNotRetried() async {
        let hang = Hang()
        defer { hang.release() }
        let transport = DroppingTransport(drops: 1, hang: hang, answer: .init(status: .ok, body: nil))
        let clock = VirtualClock()
        let client = Self.client(transport, clock: clock)
        let call = Task { try await client.negotiate() }

        await Self.dropAttempt(1, hang: hang, clock: clock)
        let result = await call.result

        #expect(transport.sent == ["negotiate"])
        guard case .failure(let error) = result else {
            Issue.record("the call answered")
            return
        }
        #expect(APIProblem(error: error) == APIProblem(message: NoAnswerError.message))
    }

    @Test("an answer, an HTTP error included, is never sent again, and starts no wait after it")
    func answerNotRetried() async throws {
        let failed = Data(#"{"error":"INTERNAL_SERVER_ERROR","message":"Cosmos is down","requestId":"req-500"}"#.utf8)
        let transport = DroppingTransport(
            drops: 0, hang: Hang(), answer: .json(status: .internalServerError, failed)
        )
        let clock = VirtualClock()
        let client = Self.client(transport, clock: clock)

        let output = try await client.getDevices()

        guard case .internalServerError = output else {
            Issue.record("the 500 decoded as \(output)")
            return
        }
        #expect(transport.sent == ["getDevices"])
        await until("the time limit's wait is cancelled") { clock.pending.isEmpty }
    }

    @Test("the request log says when a request is sent once more, for the live proof's count")
    func logsTheRetry() async throws {
        let hang = Hang()
        defer { hang.release() }
        let transport = DroppingTransport(drops: 1, hang: hang, answer: .json(status: .ok, Fixtures.deviceList))
        let clock = VirtualClock()
        let lines = Lines()
        let log = RequestLog(now: { Date(timeIntervalSince1970: 0) }, write: lines.append)
        let client = Self.client(transport, clock: clock, log: log)
        let call = Task { try await client.getDevices() }

        await Self.dropAttempt(1, hang: hang, clock: clock)
        _ = try await call.value

        #expect(lines.all.contains("+0.0 s GET /devices no answer in 15 s; sent once more"))
        #expect(lines.all.filter { $0.contains(RequestLog.sentAgainMarker) }.count == 1)
        #expect(lines.all.last == "+0.0 s GET /devices 200 after 0.0 s")
    }

    @Test(
        "safe to repeat: GET, HEAD, OPTIONS, PUT, DELETE and the claim POST; not PATCH or another POST",
        arguments: [
            (HTTPRequest.Method.get, "getDevices", true),
            (.head, "getDevices", true),
            (.options, "getDevices", true),
            (.put, "putUserProfile", true),
            (.delete, "deleteDevice", true),
            (.post, "claimDevice", true),
            (.post, "startCook", false),
            (.post, "negotiate", false),
            (.patch, "updateDevice", false),
        ]
    )
    func safeToRepeat(method: HTTPRequest.Method, operationID: String, safe: Bool) {
        let request = HTTPRequest(method: method, scheme: "https", authority: "api.example.test", path: "/api/x")
        #expect(RequestPolicy.isSafeToRepeat(request, body: nil, operationID: operationID) == safe)
    }

    @Test("a body that can be read only once is never sent twice")
    func singleUseBody() {
        let request = HTTPRequest(method: .post, scheme: "https", authority: "api.example.test", path: "/api/x")
        let once = HTTPBody(AsyncStream<ArraySlice<UInt8>> { $0.finish() }, length: .unknown, iterationBehavior: .single)
        let again = HTTPBody(Data("{}".utf8))
        #expect(!RequestPolicy.isSafeToRepeat(request, body: once, operationID: "claimDevice"))
        #expect(RequestPolicy.isSafeToRepeat(request, body: again, operationID: "claimDevice"))
    }
}

extension Fixtures {
    /// `POST /devices/claim`'s answer: the claimed device.
    static let claimedDevice = Data(
        """
        {"id":"meatgeek3","userId":"tid:oid","name":"Brisket Box","model":"MeatGeek","isActive":true}
        """.utf8
    )
}

/// A transport whose first `drops` requests hang on `hang` (a dropped
/// request), and whose later ones answer `answer`. Records each request's
/// operation id, Authorization header and body.
final class DroppingTransport: ClientTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let drops: Int
    private let hang: Hang
    private let answer: FakeTransport.Response
    private var operations: [String] = []
    private var auths: [String] = []
    private var sentBodies: [Data] = []

    init(drops: Int, hang: Hang, answer: FakeTransport.Response) {
        self.drops = drops
        self.hang = hang
        self.answer = answer
    }

    var sent: [String] { lock.withLock { operations } }
    var authorizations: [String] { lock.withLock { auths } }
    var bodies: [Data] { lock.withLock { sentBodies } }

    func send(
        _ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let data: Data? = if let body { try await Data(collecting: body, upTo: 1 << 20) } else { nil }
        let attempt = lock.withLock {
            operations.append(operationID)
            auths.append(request.headerFields[.authorization] ?? "")
            if let data { sentBodies.append(data) }
            return operations.count
        }
        if attempt <= drops {
            await hang.forever()
        }
        var headers = HTTPFields()
        if let contentType = answer.contentType { headers[.contentType] = contentType }
        return (HTTPResponse(status: answer.status, headerFields: headers), answer.body.map { HTTPBody($0) })
    }
}

/// Collects a `RequestLog`'s lines.
final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []

    var all: [String] { lock.withLock { lines } }

    func append(_ line: String) { lock.withLock { lines.append(line) } }
}
