import Foundation
public import MeatGeekKit
@preconcurrency import OpenTelemetryApi
@preconcurrency import OpenTelemetryProtocolExporterCommon
@preconcurrency import OpenTelemetryProtocolExporterHttp
@preconcurrency import OpenTelemetrySdk

/// #596 (#433 decision 9): the app's `RequestTracer`. Each API call, SignalR
/// negotiate included, is a client span whose context is the call's
/// `traceparent`, so the API's request joins the app's trace under one trace
/// id. Spans are batched and exported as OTLP/HTTP protobuf to the API's
/// `/otlp/v1/traces` (#595) with the User's bearer token; the API sets
/// `service.name` and forwards them to Azure Monitor.
///
/// The UI tests' stubs never build the real API client, so in UI-test mode
/// nothing makes a tracer and nothing is exported.
public final class OpenTelemetryRequestTracer: RequestTracer, @unchecked Sendable {
    // @unchecked: the SDK's tracer and provider are thread-safe classes that
    // OpenTelemetry Swift does not mark Sendable; both are set once in init.
    private let tracer: any Tracer
    /// Held so its batch processor keeps exporting for the app's lifetime.
    private let provider: TracerProviderSdk

    /// Starts exporting to `apiBaseURL`'s `/otlp/v1/traces`. `accessToken` is
    /// asked before each export; a signed-out export is dropped.
    public init(apiBaseURL: URL, accessToken: @escaping AccessTokenProvider) {
        let exporter = OtlpHttpTraceExporter(
            endpoint: TelemetryEndpoints.traces(apiBaseURL: apiBaseURL),
            // The API takes protobuf only (JSON is a 415); gzip is the default.
            config: OtlpConfiguration(exportAsJson: false),
            httpClient: BearerHTTPClient(accessToken: accessToken),
            // Never headers from the process environment.
            envVarHeaders: nil,
            // A refused batch (signed out, 4xx) is dropped, not queued forever.
            requeueOnFailure: false
        )
        provider = TracerProviderBuilder()
            .with(resource: Resource(attributes: Self.resourceAttributes()))
            .add(spanProcessor: BatchSpanProcessor(spanExporter: exporter))
            .build()
        tracer = provider.get(instrumentationName: "meatgeek-ios")
    }

    public func startSpan(method: String, path: String, operationID: String) -> any RequestSpan {
        let span = tracer.spanBuilder(spanName: operationID)
            .setSpanKind(spanKind: .client)
            // Every call is the root of its own trace: the app makes the
            // sampling decision (always on) and the API honours it.
            .setNoParent()
            .setAttribute(key: "http.request.method", value: method)
            .setAttribute(key: "url.path", value: path)
            .startSpan()
        return OpenTelemetrySpan(span: span)
    }

    /// The app's version and the phone's OS, on the semantic-convention keys
    /// the API's scrub keeps. `service.name` is the API's to set.
    private static func resourceAttributes() -> [String: AttributeValue] {
        var attributes: [String: AttributeValue] = [
            "os.name": .string("iOS"),
            "os.version": .string(ProcessInfo.processInfo.operatingSystemVersionString),
        ]
        if let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String {
            attributes["service.version"] = .string(version)
        }
        return attributes
    }
}

/// One API call's OpenTelemetry span.
private final class OpenTelemetrySpan: RequestSpan, @unchecked Sendable {
    // @unchecked: the SDK's span locks its own state; it is not marked Sendable.
    private let span: any Span
    let traceparent: String

    init(span: any Span) {
        self.span = span
        let context = span.context
        traceparent = "00-\(context.traceId.hexString)-\(context.spanId.hexString)-\(context.traceFlags.hexString)"
    }

    func end(status: Int?, error: (any Error)?) {
        if let status {
            span.setAttribute(key: "http.response.status_code", value: status)
            if status >= 500 {
                span.setAttribute(key: "error.type", value: String(status))
                span.status = .error(description: "HTTP \(status)")
            }
        }
        if let error {
            let type = String(describing: Swift.type(of: error))
            span.setAttribute(key: "error.type", value: type)
            span.status = .error(description: type)
        }
        span.end()
    }
}

/// The exporter's HTTP client: each request goes out with the User's bearer
/// token (`TelemetryEndpoints.authorize`), on its own ephemeral session.
private final class BearerHTTPClient: HTTPClient, @unchecked Sendable {
    // @unchecked: both stored properties are Sendable; HTTPClient is not.
    private let accessToken: AccessTokenProvider
    private let session: URLSession

    init(accessToken: @escaping AccessTokenProvider) {
        self.accessToken = accessToken
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        session = URLSession(configuration: configuration)
    }

    func send(request: URLRequest, completion: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        nonisolated(unsafe) let completion = completion
        Task {
            do {
                completion(.success(try await self.send(request: request)))
            } catch {
                completion(.failure(error))
            }
        }
    }

    func send(request: URLRequest) async throws -> HTTPURLResponse {
        let authorized = try await TelemetryEndpoints.authorize(request, accessToken: accessToken)
        let (_, response) = try await session.data(for: authorized)
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        guard (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse, userInfo: ["statusCode": http.statusCode])
        }
        return http
    }
}
