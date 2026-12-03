import Foundation
import HTTPTypes
@testable import MeatGeekKit
import MeatGeekAPI
import OpenAPIRuntime
import Testing

/// Records every metric it is given, in order.
final class RecordingMetrics: AppMetrics, @unchecked Sendable {
    // @unchecked: `recorded` is only touched under `lock`.
    private let lock = NSLock()
    private var recorded: [AppMetric] = []

    var metrics: [AppMetric] { lock.withLock { recorded } }

    func record(_ metric: AppMetric) {
        lock.withLock { recorded.append(metric) }
    }
}

/// A call that threw before any answer.
private struct Offline: Error {}

/// Answers every request with `status`, `headers` and `body`.
private struct HeaderTransport: ClientTransport {
    let status: HTTPResponse.Status
    let headers: HTTPFields
    let body: Data?

    func send(
        _ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
    ) async throws -> (HTTPResponse, HTTPBody?) {
        (HTTPResponse(status: status, headerFields: headers), self.body.map { HTTPBody($0) })
    }
}

private let traceID = "4bf92f3577b34da6a3ce929d0e0e4736"

private func jsonHeaders(requestID: String?) -> HTTPFields {
    var headers = HTTPFields()
    headers[.contentType] = "application/json"
    if let requestID { headers[.requestID] = requestID }
    return headers
}

/// The devices list, read through the real client from `transport`.
@MainActor
private func devicesList(_ transport: HeaderTransport) async -> DevicesModel.ListState {
    let client = APIClientFactory.makeClient(
        baseURL: URL(string: "https://api.example/api")!, accessToken: { "token" }, transport: transport
    )
    let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: client)
    await session.restore()
    let model = DevicesModel(session: session, now: { fixedNow })
    await model.loadList()
    return model.list
}

@Suite("Trace id a User can quote (#597)")
@MainActor
struct TraceIDTests {
    static let errorBody = Data(#"{"error":"INTERNAL_SERVER_ERROR","message":"Cosmos is down","requestId":"8d1c2f4e-0b7a-4c55-9a51-3f0d0c8e9a10"}"#.utf8)

    @Test("an error answer's problem shows the X-Request-ID trace id, not the body's invocation id")
    func errorShowsTraceID() async {
        let list = await devicesList(HeaderTransport(
            status: .internalServerError, headers: jsonHeaders(requestID: traceID), body: Self.errorBody
        ))

        let problem = APIProblem(status: 500, code: "INTERNAL_SERVER_ERROR", message: "Cosmos is down", requestID: traceID)
        #expect(list == .failed(problem))
        #expect(problem.text == "Cosmos is down Trace ID: \(traceID)")
    }

    @Test("with no X-Request-ID the body's request id stays, labelled Request ID")
    func noHeaderKeepsBodyID() async {
        let list = await devicesList(HeaderTransport(
            status: .internalServerError, headers: jsonHeaders(requestID: nil), body: Self.errorBody
        ))

        guard case .failed(let problem) = list else {
            Issue.record("expected a problem, got \(list)")
            return
        }
        #expect(problem.requestID == "8d1c2f4e-0b7a-4c55-9a51-3f0d0c8e9a10")
        #expect(problem.text == "Cosmos is down Request ID: 8d1c2f4e-0b7a-4c55-9a51-3f0d0c8e9a10")
    }

    @Test("an undocumented, bodiless answer still shows its trace id")
    func undocumentedShowsTraceID() async {
        var headers = HTTPFields()
        headers[.requestID] = traceID
        let list = await devicesList(HeaderTransport(status: .badGateway, headers: headers, body: nil))

        let problem = APIProblem(status: 502, message: "The request failed with HTTP 502.", requestID: traceID)
        #expect(list == .failed(problem))
        #expect(problem.text == "The request failed with HTTP 502. Trace ID: \(traceID)")
    }

    @Test("a success's body is passed on untouched")
    func successUntouched() async throws {
        let body = Data(#"{"requestId":"keep"}"#.utf8)
        let (_, passed) = try await TraceIDMiddleware().intercept(
            HTTPRequest(method: .get, scheme: "https", authority: "api.example", path: "/x"),
            body: nil, baseURL: URL(string: "https://api.example")!, operationID: "op"
        ) { _, _, _ in
            (HTTPResponse(status: .ok, headerFields: jsonHeaders(requestID: traceID)), HTTPBody(body))
        }
        #expect(try await Data(collecting: try #require(passed), upTo: 1024) == body)
    }

    @Test("a body that is not a JSON object with a requestId is kept as it came", arguments: [
        "not json", #"["a"]"#, #"{"error":"X"}"#, #"{"requestId":7}"#,
    ])
    func otherBodiesKept(_ text: String) {
        #expect(TraceIDMiddleware.stamping(traceID, into: Data(text.utf8)) == Data(text.utf8))
    }

    @Test("a trace id is 32 lowercase hex digits, not all zero", arguments: [
        (traceID, true),
        (String(repeating: "0", count: 32), false),
        (traceID.uppercased(), false),
        (String(traceID.dropLast()), false),
        (traceID + "0", false),
        ("8d1c2f4e-0b7a-4c55-9a51-3f0d0c8e9a10", false),
        ("4bf92f3577b34da6a3ce929d0e0e473g", false),
    ])
    func isTraceID(_ id: String, _ expected: Bool) {
        #expect(TraceID.isTraceID(id) == expected)
    }
}

@Suite("App metrics (#597)")
@MainActor
struct AppMetricsTests {
    @Test("Reading to screen is the Device's timestamp to the moment shown, in milliseconds")
    func readingToScreenCalculation() {
        let readAt = fixedNow
        #expect(ReadingToScreen.milliseconds(readAt: readAt, shownAt: readAt.addingTimeInterval(1.25)) == 1250)
        #expect(ReadingToScreen.milliseconds(readAt: readAt, shownAt: readAt.addingTimeInterval(-0.5)) == -500)
        #expect(ReadingToScreen.milliseconds(readAt: nil, shownAt: readAt) == nil)
    }

    @Test("the live panel records each pushed Reading it shows on its clock; not a backfill, an older push or another device's")
    func livePanelRecordsLatency() async {
        let p = PanelHarness()
        p.current.value = TemperatureReading(deviceId: "box", timestamp: LiveFixtures.iso(-60), smokerTemp: 200)
        await p.open()
        #expect(p.metrics.metrics.isEmpty)

        p.now.value = fixedNow.addingTimeInterval(2.5)
        p.hub.emit(LiveFixtures.temperature(at: 0))
        #expect(p.metrics.metrics == [.readingToScreen(milliseconds: 2500)])

        p.hub.emit(LiveFixtures.temperature(at: -10))
        p.hub.emit(LiveFixtures.temperature(device: "other", at: 1))
        #expect(p.metrics.metrics == [.readingToScreen(milliseconds: 2500)])

        p.now.value = fixedNow.addingTimeInterval(5.125)
        p.hub.emit(LiveFixtures.temperature(at: 5))
        #expect(p.metrics.metrics == [.readingToScreen(milliseconds: 2500), .readingToScreen(milliseconds: 125)])
        p.model.disappear()
    }

    @Test("launch is process start to the first active; foreground is leaving the background to active")
    func launchAndForeground() {
        let metrics = RecordingMetrics()
        let start = fixedNow
        // Offsets in binary fractions of a second, so the milliseconds are exact.
        let clock = Box(start.addingTimeInterval(0.75))
        let timing = LaunchTiming(processStart: start, now: { clock.value }, metrics: metrics)

        timing.scenePhase(.inactive)
        clock.value = start.addingTimeInterval(1.25)
        timing.scenePhase(.active)
        #expect(metrics.metrics == [.launch(milliseconds: 1250)])

        // A system alert over the app: inactive and back, no background.
        timing.scenePhase(.inactive)
        clock.value = start.addingTimeInterval(5)
        timing.scenePhase(.active)
        #expect(metrics.metrics == [.launch(milliseconds: 1250)])

        timing.scenePhase(.inactive)
        timing.scenePhase(.background)
        clock.value = start.addingTimeInterval(100)
        timing.scenePhase(.inactive)
        clock.value = start.addingTimeInterval(100.375)
        timing.scenePhase(.active)
        #expect(metrics.metrics == [.launch(milliseconds: 1250), .foreground(milliseconds: 375)])

        // Straight from background to active: no time passed between them.
        timing.scenePhase(.background)
        clock.value = start.addingTimeInterval(200)
        timing.scenePhase(.active)
        #expect(metrics.metrics.last == .foreground(milliseconds: 0))
        #expect(metrics.metrics.count == 3)
    }

    @Test("sign-in records 1 on success, 0 on failure, nothing when cancelled")
    func signInSuccess() async {
        let metrics = RecordingMetrics()
        func signIn(failing error: TokenProviderError?) async {
            let session = SessionModel(tokenProvider: FakeTokenProvider(signInError: error), api: StubAPI())
            session.metrics = metrics
            await session.restore()
            await session.signIn()
        }

        await signIn(failing: .cancelled)
        #expect(metrics.metrics.isEmpty)

        await signIn(failing: .failed("AADSTS50020"))
        #expect(metrics.metrics == [.signIn(succeeded: false)])

        await signIn(failing: nil)
        #expect(metrics.metrics == [.signIn(succeeded: false), .signIn(succeeded: true)])
    }

    @Test("a failed API call is counted with its operation and error type; a success, a cancel or a signed-out refusal is not")
    func apiErrors() async throws {
        let metrics = RecordingMetrics()
        let middleware = TraceparentMiddleware(metrics: metrics)
        let request = HTTPRequest(method: .get, scheme: "https", authority: "api.example", path: "/devices")
        let base = URL(string: "https://api.example/api")!

        _ = try await middleware.intercept(request, body: nil, baseURL: base, operationID: "getDevices") { _, _, _ in
            (HTTPResponse(status: .ok), nil)
        }
        _ = try await middleware.intercept(request, body: nil, baseURL: base, operationID: "getDevices") { _, _, _ in
            (HTTPResponse(status: .internalServerError), nil)
        }
        await #expect(throws: CancellationError.self) {
            _ = try await middleware.intercept(request, body: nil, baseURL: base, operationID: "getDevices") { _, _, _ in
                throw CancellationError()
            }
        }
        // Signed out: the token middleware refuses the call and nothing is sent.
        await #expect(throws: TokenProviderError.signInRequired) {
            _ = try await middleware.intercept(request, body: nil, baseURL: base, operationID: "getDevices") { _, _, _ in
                throw TokenProviderError.signInRequired
            }
        }
        await #expect(throws: Offline.self) {
            _ = try await middleware.intercept(request, body: nil, baseURL: base, operationID: "getCooks") { _, _, _ in
                throw Offline()
            }
        }

        #expect(metrics.metrics == [
            .apiError(operationID: "getDevices", errorType: "500"),
            .apiError(operationID: "getCooks", errorType: "Offline"),
        ])
    }
}
