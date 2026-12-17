import Foundation
import HTTPTypes
public import MeatGeekAPI
public import OpenAPIRuntime

/// Supplies the bearer token for each API request: an Entra ID access token
/// for the API's audience. Called once per request, so it can refresh.
public typealias AccessTokenProvider = @Sendable () async throws -> String

/// Builds the generated API client (`MeatGeekAPI.Client`).
///
/// Every request it sends carries `Authorization: Bearer <token>` from
/// `accessToken` and the W3C `traceparent` of a span `tracer` starts for it
/// (see `TraceparentMiddleware`); the UI
/// tests' `StubAPI` sends nothing, so carries neither. The operations and their types are generated from the
/// OpenAPI contract (see apps/ios/README.md, "API client"); nothing here
/// knows a route.
public enum APIClientFactory {
    /// A client for the API at `baseURL` (the spec's server URL: the API's
    /// origin plus `/api`).
    ///
    /// - Parameters:
    ///   - baseURL: e.g. `https://<app>.azurewebsites.net/api`.
    ///   - accessToken: called before each request for the bearer token.
    ///   - tracer: starts each call's span; the app passes MeatGeekTelemetry's,
    ///     which exports through `/otlp`.
    ///   - metrics: where a failed call is counted (`app_errors`).
    ///   - breadcrumbs: where each call's crash-report breadcrumb goes (#223).
    ///   - transport: how requests are sent, for a test. Nil (the app):
    ///     URLSession, through a `ConnectionPool` that a request with no
    ///     answer replaces (#1037).
    ///   - requestLog: #656: where each request's steps are logged; only
    ///     under the live proof's `MEATGEEK_LIVE_LOG=1`.
    ///   - sleep: #919: the clock each attempt's `RequestPolicy.timeLimit`
    ///     runs on; `Task.sleep` unless a test passes its own.
    public static func makeClient(
        baseURL: URL,
        accessToken: @escaping AccessTokenProvider,
        tracer: any RequestTracer = NewTraceTracer(),
        metrics: any AppMetrics = NoAppMetrics(),
        breadcrumbs: any APICallBreadcrumbs = NoAPICallBreadcrumbs(),
        transport: (any ClientTransport)? = nil,
        requestLog: RequestLog? = nil,
        sleep: @escaping LiveSleep = LiveServices.realSleep
    ) -> Client {
        makeClient(
            baseURL: baseURL,
            accessToken: accessToken,
            tracer: tracer,
            metrics: metrics,
            breadcrumbs: breadcrumbs,
            connections: connections(for: transport),
            requestLog: requestLog,
            sleep: sleep
        )
    }

    /// #1037: a test's transport, or, in the app, URLSession pools that a
    /// request with no answer replaces.
    static func connections(for transport: (any ClientTransport)?) -> ConnectionPool {
        transport.map(ConnectionPool.fixed) ?? .urlSession()
    }

    /// As above, with the connection pools requests go through.
    static func makeClient(
        baseURL: URL,
        accessToken: @escaping AccessTokenProvider,
        tracer: any RequestTracer = NewTraceTracer(),
        metrics: any AppMetrics = NoAppMetrics(),
        breadcrumbs: any APICallBreadcrumbs = NoAPICallBreadcrumbs(),
        connections: ConnectionPool,
        requestLog: RequestLog? = nil,
        sleep: @escaping LiveSleep = LiveServices.realSleep
    ) -> Client {
        // #597: TraceIDMiddleware sits nearest the transport, so the span
        // ends on the answer as it came and the body the client decodes
        // already carries the trace id.
        var middlewares: [any ClientMiddleware] = [
            TraceparentMiddleware(tracer: tracer, metrics: metrics, breadcrumbs: breadcrumbs),
            BearerTokenMiddleware(accessToken: accessToken),
            TraceIDMiddleware(),
        ]
        // #656: first, so a request is timed from when the app sent it.
        if let requestLog { middlewares.insert(RequestLogMiddleware(log: requestLog), at: 0) }
        // #919: every request is time-limited, and sent once more when safe.
        return Client(
            serverURL: baseURL,
            configuration: configuration,
            transport: RequestPolicyTransport(connections: connections, sleep: sleep),
            middlewares: middlewares
        )
    }

    /// A client whose bearer token comes from `tokenProvider.accessToken()`.
    /// When the provider throws `TokenProviderError.signInRequired`, the call
    /// throws a `ClientError` wrapping it and sends nothing;
    /// `SessionModel.perform(_:)` turns that into a signed-out session.
    /// `tracer`, `metrics` and `breadcrumbs` are required: the app's sessions
    /// come through here, and one left out would silently export or record
    /// nothing.
    public static func makeClient(
        baseURL: URL,
        tokenProvider: any TokenProvider,
        tracer: any RequestTracer,
        metrics: any AppMetrics,
        breadcrumbs: any APICallBreadcrumbs,
        transport: (any ClientTransport)? = nil,
        requestLog: RequestLog? = nil
    ) -> Client {
        makeClient(
            baseURL: baseURL,
            accessToken: { try await tokenProvider.accessToken() },
            tracer: tracer,
            metrics: metrics,
            breadcrumbs: breadcrumbs,
            transport: transport,
            requestLog: requestLog
        )
    }
}

extension APIClientFactory {
    /// The generated client's configuration: dates as the API writes them.
    public static let configuration = Configuration(dateTranscoder: APIDateTranscoder())

    /// A JSON decoder for API bodies that do not arrive through the client,
    /// such as SignalR hub messages (`Components.Schemas.TemperatureMessage`
    /// and the others listed under `x-signalr`). Decodes dates as the client does.
    public static func makeJSONDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        let transcoder = APIDateTranscoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            return try transcoder.decode(try container.decode(String.self))
        }
        return decoder
    }
}

/// ISO-8601 dates as the API writes them. The API writes JavaScript's
/// `Date.toISOString()` (`2026-11-20T15:00:00.500Z`), which the runtime's
/// default `.iso8601` transcoder rejects because of the fractional seconds;
/// this one reads a date with or without them and writes them.
public struct APIDateTranscoder: DateTranscoder {
    private let fractional = ISO8601DateTranscoder.iso8601WithFractionalSeconds
    private let whole = ISO8601DateTranscoder.iso8601

    public init() {}

    public func encode(_ date: Date) throws -> String {
        try fractional.encode(date)
    }

    public func decode(_ string: String) throws -> Date {
        if let date = try? fractional.decode(string) { return date }
        return try whole.decode(string)
    }
}

/// Sets `Authorization: Bearer <token>` on every request, replacing any
/// Authorization header already there. If `accessToken` throws, the request
/// is not sent and the call throws (as a `ClientError` wrapping the error).
public struct BearerTokenMiddleware: ClientMiddleware {
    private let accessToken: AccessTokenProvider

    public init(accessToken: @escaping AccessTokenProvider) {
        self.accessToken = accessToken
    }

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        // #656: which step a request given up on was waiting for.
        let progress = RequestProgress.current
        progress?.begin(.token)
        let token = try await accessToken()
        var request = request
        request.headerFields[.authorization] = "Bearer \(token)"
        progress?.begin(.api)
        RequestLogMark.current?.tokenAcquired()
        return try await next(request, body, baseURL)
    }
}
