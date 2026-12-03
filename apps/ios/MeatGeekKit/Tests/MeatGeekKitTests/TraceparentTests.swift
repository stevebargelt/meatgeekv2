import Foundation
import HTTPTypes
import MeatGeekAPI
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

/// W3C Trace Context on every API call (#596): the app is the root of the
/// trace, so it makes the sampling decision; the API continues the trace and
/// returns its id as `X-Request-ID`. Mirrors apps/web/src/telemetry/traceparent.ts.
@Suite("traceparent")
struct TraceparentTests {
    /// A version-00 traceparent: lowercase hex, neither id all zeros.
    static var pattern: Regex<Substring> { /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-01$/ }

    @Test("a new traceparent is version 00, a 16-byte trace id, an 8-byte span id, sampled")
    func format() {
        let bytes = ByteSequence([Array(1...16), Array(17...24)])

        let header = Traceparent.new(randomBytes: bytes.next)

        #expect(header == "00-0102030405060708090a0b0c0d0e0f10-1112131415161718-01")
        #expect(bytes.requested == [16, 8])
    }

    @Test("an all-zero id is drawn again: W3C forbids it")
    func allZeroRedrawn() {
        let bytes = ByteSequence([
            Array(repeating: 0, count: 16), Array(repeating: 0xab, count: 16),
            Array(repeating: 0, count: 8), Array(repeating: 0xcd, count: 8),
        ])

        let header = Traceparent.new(randomBytes: bytes.next)

        #expect(header == "00-\(String(repeating: "ab", count: 16))-\(String(repeating: "cd", count: 8))-01")
        #expect(bytes.requested == [16, 16, 8, 8])
    }

    @Test("the system's random bytes make a valid traceparent, a new one each time")
    func systemRandom() {
        let first = Traceparent.new()
        let second = Traceparent.new()

        #expect(first.wholeMatch(of: Self.pattern) != nil)
        #expect(second.wholeMatch(of: Self.pattern) != nil)
        #expect(first != second)
    }

    @Test("every API call carries its own traceparent, the token's too")
    func everyCall() async throws {
        let transport = FakeTransport(response: .json(status: .ok, Fixtures.deviceList))
        let client = APIClientFactory.makeClient(
            baseURL: APIClientTests.baseURL,
            accessToken: { "token" },
            transport: transport
        )

        _ = try await client.getDevices()
        _ = try await client.getDevices()

        let headers = await transport.requests.map { $0.request.headerFields[.traceparent] }
        #expect(headers.count == 2)
        for header in headers {
            #expect(try #require(header).wholeMatch(of: Self.pattern) != nil)
        }
        #expect(headers[0] != headers[1])
        #expect(await transport.requests.allSatisfy { $0.request.headerFields[.authorization] == "Bearer token" })
    }

    @Test("SignalR negotiate carries a traceparent")
    func negotiate() async throws {
        // negotiate.ts's 200: the hub URL and a token minted for the caller.
        let body = Data(#"{"url":"https://hub.example.test/client/?hub=temperatureHub","accessToken":"hub-token"}"#.utf8)
        let transport = FakeTransport(response: .json(status: .ok, body))
        let client = APIClientFactory.makeClient(
            baseURL: APIClientTests.baseURL,
            accessToken: { "token" },
            transport: transport
        )

        _ = try await client.negotiate()

        let sent = try #require(await transport.requests.first)
        #expect(sent.operationID == "negotiate")
        #expect(try #require(sent.request.headerFields[.traceparent]).wholeMatch(of: Self.pattern) != nil)
    }

    @Test("a traceparent already on the request is replaced, never sent twice")
    func replaces() async throws {
        let middleware = TraceparentMiddleware(makeTraceparent: { "00-\(String(repeating: "1", count: 32))-\(String(repeating: "2", count: 16))-01" })
        var request = HTTPRequest(method: .get, scheme: "https", authority: "api.example.test", path: "/devices")
        request.headerFields.append(HTTPField(name: .traceparent, value: "00-old-old-00"))
        let seen = Captured()

        _ = try await middleware.intercept(
            request, body: nil, baseURL: APIClientTests.baseURL, operationID: "getDevices"
        ) { request, body, _ in
            await seen.set(request.headerFields[values: .traceparent])
            return (HTTPResponse(status: .ok), body)
        }

        #expect(await seen.values == ["00-\(String(repeating: "1", count: 32))-\(String(repeating: "2", count: 16))-01"])
    }
}

/// Hands out byte arrays in order, recording each count asked for.
private final class ByteSequence: @unchecked Sendable {
    private var queue: [[UInt8]]
    private(set) var requested: [Int] = []

    init(_ queue: [[UInt8]]) {
        self.queue = queue
    }

    func next(_ count: Int) -> [UInt8] {
        requested.append(count)
        return queue.removeFirst()
    }
}

private actor Captured {
    private(set) var values: [String] = []
    func set(_ values: [String]) { self.values = values }
}

/// The span behind each call's traceparent (#596): `MeatGeekTelemetry`'s
/// OpenTelemetry tracer in the app, `RecordingTracer` here.
@Suite("request spans")
struct RequestSpanTests {
    static let traceparent = "00-\(String(repeating: "a", count: 32))-\(String(repeating: "b", count: 16))-01"

    @Test("the call's traceparent is its span's, and the span ends with the response status")
    func spanEndsWithStatus() async throws {
        let tracer = RecordingTracer(traceparent: Self.traceparent)
        let transport = FakeTransport(response: .json(status: .ok, Fixtures.deviceList))
        let client = APIClientFactory.makeClient(
            baseURL: APIClientTests.baseURL,
            accessToken: { "token" },
            tracer: tracer,
            transport: transport
        )

        _ = try await client.getDevices()

        let sent = try #require(await transport.requests.first)
        #expect(sent.request.headerFields[values: .traceparent] == [Self.traceparent])
        let spans = tracer.spans
        #expect(spans.count == 1)
        #expect(spans.first?.method == "GET")
        #expect(spans.first?.path == "/api/devices")
        #expect(spans.first?.operationID == "getDevices")
        #expect(spans.first?.endedWith == .status(200))
    }

    @Test("a call that fails before a response ends its span with the error")
    func spanEndsWithError() async throws {
        struct Offline: Error {}
        let tracer = RecordingTracer(traceparent: Self.traceparent)
        let middleware = TraceparentMiddleware(tracer: tracer)
        let request = HTTPRequest(method: .post, scheme: "https", authority: "api.example.test", path: "/negotiate")

        await #expect(throws: Offline.self) {
            _ = try await middleware.intercept(
                request, body: nil, baseURL: APIClientTests.baseURL, operationID: "negotiate"
            ) { _, _, _ in throw Offline() }
        }

        #expect(tracer.spans.first?.endedWith == .error("Offline"))
    }

    @Test("the traces endpoint is the API's otlp/v1/traces, under its /api base")
    func tracesEndpoint() {
        let url = TelemetryEndpoints.traces(apiBaseURL: URL(string: "https://app.example.test/api")!)
        #expect(url.absoluteString == "https://app.example.test/api/otlp/v1/traces")
    }

    @Test("#597: the metrics endpoint is the API's otlp/v1/metrics, under its /api base")
    func metricsEndpoint() {
        let url = TelemetryEndpoints.metrics(apiBaseURL: URL(string: "https://app.example.test/api")!)
        #expect(url.absoluteString == "https://app.example.test/api/otlp/v1/metrics")
    }

    @Test("an export request carries the User's bearer token and keeps its body")
    func exportAuthorized() async throws {
        var request = URLRequest(url: URL(string: "https://app.example.test/api/otlp/v1/traces")!)
        request.httpMethod = "POST"
        request.httpBody = Data([1, 2, 3])
        request.setValue("Bearer stale", forHTTPHeaderField: "Authorization")

        let authorized = try await TelemetryEndpoints.authorize(request, accessToken: { "user-token" })

        #expect(authorized.value(forHTTPHeaderField: "Authorization") == "Bearer user-token")
        #expect(authorized.httpBody == Data([1, 2, 3]))
    }

    @Test("signed out, authorizing an export throws the token's error, so there is no request to send")
    func exportSignedOut() async {
        let request = URLRequest(url: URL(string: "https://app.example.test/api/otlp/v1/traces")!)

        await #expect(throws: TokenProviderError.signInRequired) {
            _ = try await TelemetryEndpoints.authorize(request, accessToken: { throw TokenProviderError.signInRequired })
        }
    }

    @Test(
        "a client span is an error for any 4xx or 5xx, with the status as error.type",
        arguments: [(200, nil), (204, nil), (399, nil), (400, "400"), (401, "401"), (404, "404"), (503, "503")]
            as [(Int, String?)]
    )
    func outcomeFromStatus(status: Int, errorType: String?) {
        let outcome = RequestOutcome(status: status, error: nil)

        #expect(outcome.statusCode == status)
        #expect(outcome.errorType == errorType)
    }

    @Test("a call that threw has no status, and its error's type is error.type")
    func outcomeFromError() {
        struct Offline: Error {}

        let outcome = RequestOutcome(status: nil, error: Offline())

        #expect(outcome.statusCode == nil)
        #expect(outcome.errorType == "Offline")
    }

    @Test("the resource carries the OS as semconv's os.version and the app's version")
    func resourceAttributes() {
        let attributes = TelemetryResource.attributes(
            osVersion: OperatingSystemVersion(majorVersion: 26, minorVersion: 1, patchVersion: 0),
            appVersion: "1.4"
        )

        #expect(attributes == ["os.name": "iOS", "os.version": "26.1.0", "service.version": "1.4"])
    }

    @Test("a bundle with no version sends no service.version")
    func resourceWithoutAppVersion() {
        let attributes = TelemetryResource.attributes(
            osVersion: OperatingSystemVersion(majorVersion: 26, minorVersion: 0, patchVersion: 2),
            appVersion: nil
        )

        #expect(attributes == ["os.name": "iOS", "os.version": "26.0.2"])
    }
}

/// Records each span started and how it ended.
private final class RecordingTracer: RequestTracer, @unchecked Sendable {
    enum Ending: Equatable { case status(Int), error(String) }
    final class Span: RequestSpan, @unchecked Sendable {
        let traceparent: String
        let method: String
        let path: String
        let operationID: String
        private(set) var endedWith: Ending?

        init(traceparent: String, method: String, path: String, operationID: String) {
            self.traceparent = traceparent
            self.method = method
            self.path = path
            self.operationID = operationID
        }

        func end(status: Int?, error: (any Error)?) {
            endedWith = error.map { .error(String(describing: type(of: $0))) } ?? status.map { .status($0) }
        }
    }

    private let traceparent: String
    private let lock = NSLock()
    private var started: [Span] = []

    init(traceparent: String) {
        self.traceparent = traceparent
    }

    var spans: [Span] { lock.withLock { started } }

    func startSpan(method: String, path: String, operationID: String) -> any RequestSpan {
        let span = Span(traceparent: traceparent, method: method, path: path, operationID: operationID)
        lock.withLock { started.append(span) }
        return span
    }
}
