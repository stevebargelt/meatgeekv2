import Foundation
public import HTTPTypes
public import OpenAPIRuntime

/// W3C Trace Context (https://www.w3.org/TR/trace-context/): the `traceparent`
/// the app sends on every API call, SignalR negotiate included, so each call
/// starts a trace the API continues and returns as `X-Request-ID` (#596).
/// The app is the trace's root, so it makes the sampling decision: every trace
/// is sampled (flag 01), and the API honours that flag. Mirrors
/// apps/web/src/telemetry/traceparent.ts.
public enum Traceparent {
    /// Returns `count` random bytes.
    public typealias RandomBytes = @Sendable (_ count: Int) -> [UInt8]

    private static let sampled = "01"

    /// A new trace: a random 16-byte trace id and 8-byte span id, sampled.
    public static func new(randomBytes: RandomBytes = systemRandomBytes) -> String {
        "00-\(randomHexID(bytes: 16, randomBytes))-\(randomHexID(bytes: 8, randomBytes))-\(sampled)"
    }

    /// `count` bytes from the system's cryptographically secure generator.
    public static let systemRandomBytes: RandomBytes = { count in
        var generator = SystemRandomNumberGenerator()
        return (0..<count).map { _ in UInt8.random(in: .min ... .max, using: &generator) }
    }

    /// `bytes` random bytes as lowercase hex, drawn again if all zeros (an
    /// invalid id).
    private static func randomHexID(bytes: Int, _ randomBytes: RandomBytes) -> String {
        while true {
            let id = randomBytes(bytes)
            if id.contains(where: { $0 != 0 }) {
                return id.map { String(format: "%02x", $0) }.joined()
            }
        }
    }
}

/// Starts the span behind one API call (#596). The app's tracer is
/// `MeatGeekTelemetry.OpenTelemetryRequestTracer`, which exports its spans
/// through the API's `/otlp`; without one, `NewTraceTracer` only makes a
/// traceparent and records nothing.
public protocol RequestTracer: Sendable {
    /// A new root span for a call of `operationID`: `method` and `path` are
    /// the request's (`path` from the host, query left off).
    func startSpan(method: String, path: String, operationID: String) -> any RequestSpan
}

/// One API call's span.
public protocol RequestSpan: Sendable {
    /// The W3C `traceparent` naming this span, sent on the call.
    var traceparent: String { get }
    /// Ends the span: with the response's `status`, or with the `error` the
    /// call threw before a response came back.
    func end(status: Int?, error: (any Error)?)
}

/// A tracer that records nothing: each call gets a new random traceparent.
public struct NewTraceTracer: RequestTracer {
    private let makeTraceparent: @Sendable () -> String

    public init(makeTraceparent: @escaping @Sendable () -> String = { Traceparent.new() }) {
        self.makeTraceparent = makeTraceparent
    }

    public func startSpan(method: String, path: String, operationID: String) -> any RequestSpan {
        Unrecorded(traceparent: makeTraceparent())
    }

    private struct Unrecorded: RequestSpan {
        let traceparent: String
        func end(status: Int?, error: (any Error)?) {}
    }
}

/// Starts a span for every request and sets its `traceparent`, replacing any
/// already there, so each API call is the root of its own trace. The span
/// ends when the response arrives or the call throws.
public struct TraceparentMiddleware: ClientMiddleware {
    private let tracer: any RequestTracer

    public init(tracer: any RequestTracer = NewTraceTracer()) {
        self.tracer = tracer
    }

    public init(makeTraceparent: @escaping @Sendable () -> String) {
        self.init(tracer: NewTraceTracer(makeTraceparent: makeTraceparent))
    }

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let requestPath = (request.path ?? "").split(separator: "?", maxSplits: 1).first.map(String.init) ?? ""
        let basePath = baseURL.path.hasSuffix("/") ? String(baseURL.path.dropLast()) : baseURL.path
        let span = tracer.startSpan(
            method: request.method.rawValue,
            path: basePath + requestPath,
            operationID: operationID
        )
        var request = request
        request.headerFields[.traceparent] = span.traceparent
        do {
            let (response, responseBody) = try await next(request, body, baseURL)
            span.end(status: response.status.code, error: nil)
            return (response, responseBody)
        } catch {
            span.end(status: nil, error: error)
            throw error
        }
    }
}

/// Where the app's telemetry goes: the API's OTLP/HTTP endpoints (#595),
/// signed in as the User like every other call.
public enum TelemetryEndpoints {
    /// `<apiBaseURL>/otlp/v1/traces`; `apiBaseURL` already ends in `/api`.
    public static func traces(apiBaseURL: URL) -> URL {
        apiBaseURL.appending(path: "otlp/v1/traces")
    }

    /// `request` with `Authorization: Bearer <token>`, replacing any there.
    /// Throws what `accessToken` throws (signed out: nothing is sent).
    public static func authorize(
        _ request: URLRequest,
        accessToken: AccessTokenProvider
    ) async throws -> URLRequest {
        let token = try await accessToken()
        var request = request
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }
}
