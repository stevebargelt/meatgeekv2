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
/// ends when the response arrives or the call throws; a call that failed
/// (`RequestOutcome.errorType`) is also counted in `metrics` (#597), unless
/// it was cancelled or refused for want of a sign-in. Every call, answered
/// or not, also leaves a breadcrumb in `breadcrumbs` with its trace id (#223).
public struct TraceparentMiddleware: ClientMiddleware {
    private let tracer: any RequestTracer
    private let metrics: any AppMetrics
    private let breadcrumbs: any APICallBreadcrumbs

    public init(
        tracer: any RequestTracer = NewTraceTracer(),
        metrics: any AppMetrics = NoAppMetrics(),
        breadcrumbs: any APICallBreadcrumbs = NoAPICallBreadcrumbs()
    ) {
        self.tracer = tracer
        self.metrics = metrics
        self.breadcrumbs = breadcrumbs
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
        let path = basePath + requestPath
        let span = tracer.startSpan(method: request.method.rawValue, path: path, operationID: operationID)
        var request = request
        request.headerFields[.traceparent] = span.traceparent
        let traceID = APICallBreadcrumb.traceID(fromTraceparent: span.traceparent)
        func breadcrumb(_ status: Int?) {
            breadcrumbs.record(
                APICallBreadcrumb(method: request.method.rawValue, path: path, status: status, traceID: traceID)
            )
        }
        do {
            let (response, responseBody) = try await next(request, body, baseURL)
            end(span, operationID: operationID, status: response.status.code, error: nil)
            breadcrumb(response.status.code)
            return (response, responseBody)
        } catch {
            end(span, operationID: operationID, status: nil, error: error)
            breadcrumb(nil)
            throw error
        }
    }

    private func end(_ span: any RequestSpan, operationID: String, status: Int?, error: (any Error)?) {
        span.end(status: status, error: error)
        // A cancel is not an error, and neither is a call the token
        // middleware refused because the User must sign in again: nothing
        // reached the API, and the session ends rather than showing a problem.
        if let error, SessionModel.isCancellation(error) || error as? TokenProviderError == .signInRequired {
            return
        }
        if let errorType = RequestOutcome(status: status, error: error).errorType {
            metrics.record(.apiError(operationID: operationID, errorType: errorType))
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

    /// `<apiBaseURL>/otlp/v1/metrics` (#597).
    public static func metrics(apiBaseURL: URL) -> URL {
        apiBaseURL.appending(path: "otlp/v1/metrics")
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

/// How one API call ended, as its span records it: `http.response.status_code`
/// and `error.type`. A client span is an error for any 4xx or 5xx (OTel HTTP
/// semantic conventions), and for a call that threw before a response.
public struct RequestOutcome: Equatable, Sendable {
    /// `http.response.status_code`; nil when no response came back.
    public let statusCode: Int?
    /// `error.type`, and the span's error status: the thrown error's type
    /// name, else the status code of a 4xx or 5xx; nil for a success.
    public let errorType: String?

    public init(status: Int?, error: (any Error)?) {
        statusCode = status
        if let error {
            errorType = String(describing: type(of: error))
        } else if let status, status >= 400 {
            errorType = String(status)
        } else {
            errorType = nil
        }
    }
}

/// The app's OTLP resource: what every span says about the app and the phone,
/// on the semantic-convention keys the API's scrub keeps. `service.name` is
/// the API's to set.
public enum TelemetryResource {
    /// `os.name`, `os.version` (`26.1.0`, as semconv wants: the full string
    /// with the build is `os.description`) and, when the bundle has one,
    /// `service.version`.
    public static func attributes(
        osVersion: OperatingSystemVersion,
        appVersion: String?
    ) -> [String: String] {
        var attributes = [
            "os.name": "iOS",
            "os.version": "\(osVersion.majorVersion).\(osVersion.minorVersion).\(osVersion.patchVersion)",
        ]
        if let appVersion {
            attributes["service.version"] = appVersion
        }
        return attributes
    }
}
