import Foundation
public import HTTPTypes
public import OpenAPIRuntime

extension HTTPField.Name {
    /// `X-Request-ID`: on every API response, the request's trace id (#433
    /// decision 3), the id a User quotes and App Insights finds the request by.
    public static let requestID = Self("X-Request-ID")!
}

/// The W3C trace id a User can quote (#597).
public enum TraceID {
    /// Whether `id` is a W3C trace id: 32 lowercase hex digits, not all zero.
    /// The body's invocation id (a UUID, with dashes) is not one.
    public static func isTraceID(_ id: String) -> Bool {
        id.utf8.count == 32
            && id.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
            && id.utf8.contains { $0 != 0x30 }
    }
}

/// Puts the response's trace id where every problem message reads its id
/// (#597): for an error answer (4xx, 5xx) with an `X-Request-ID` and a JSON
/// object body, the body's `requestId` becomes that `X-Request-ID` before the
/// generated client decodes it. The API's handlers write their invocation id
/// in the body and its post-invocation hook stamps the trace id on the header
/// only (apps/api/src/shared/telemetry/trace-request-id.ts); the web app
/// shows the header's id too (apps/web/src/api/problem.ts).
///
/// Anything else (a success, no header, a body that is not a JSON object or
/// has no `requestId`) passes through untouched. An undocumented answer's
/// id comes from its headers instead (`APIProblem(status:undocumented:)`).
public struct TraceIDMiddleware: ClientMiddleware {
    /// An error body that says it is bigger than this is passed on unread.
    static let maxBodyBytes = 64 * 1024

    public init() {}

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let (response, responseBody) = try await next(request, body, baseURL)
        guard response.status.code >= 400,
              let traceID = response.headerFields[.requestID], !traceID.isEmpty,
              let responseBody, Self.fits(responseBody.length)
        else { return (response, responseBody) }
        let bytes = try await Data(collecting: responseBody, upTo: Self.maxBodyBytes)
        return (response, HTTPBody(Self.stamping(traceID, into: bytes)))
    }

    /// A body of unknown length (chunked) is read, up to `maxBodyBytes`:
    /// the API's error bodies are a few hundred bytes.
    private static func fits(_ length: HTTPBody.Length) -> Bool {
        if case .known(let count) = length { return count <= maxBodyBytes }
        return true
    }

    /// `body` with its `requestId` set to `traceID`, when it is a JSON object
    /// that has one; otherwise `body` unchanged.
    static func stamping(_ traceID: String, into body: Data) -> Data {
        guard var object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
              object["requestId"] is String
        else { return body }
        object["requestId"] = traceID
        return (try? JSONSerialization.data(withJSONObject: object)) ?? body
    }
}
