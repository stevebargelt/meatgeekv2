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

/// Sets a new `traceparent` on every request, replacing any already there, so
/// each API call is the root of its own trace.
public struct TraceparentMiddleware: ClientMiddleware {
    private let makeTraceparent: @Sendable () -> String

    public init(makeTraceparent: @escaping @Sendable () -> String = { Traceparent.new() }) {
        self.makeTraceparent = makeTraceparent
    }

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        var request = request
        request.headerFields[.traceparent] = makeTraceparent()
        return try await next(request, body, baseURL)
    }
}
