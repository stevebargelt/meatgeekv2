import Foundation
public import HTTPTypes
public import MeatGeekAPI
public import OpenAPIRuntime

/// What a screen shows when an API call fails: the API's message (or one the
/// screen chose for that status), and the id a User can quote to support.
/// Mirrors `ApiProblem` in apps/web/src/api/problem.ts.
///
/// A 401 is never shown as a problem: the models hand it to
/// `SessionModel.endSession()` (a documented `.unauthorized`) or let
/// `SessionModel.perform(_:)` end the session (Easy Auth's bodiless 401).
public struct APIProblem: Error, Equatable, Sendable {
    /// The HTTP status, when the API answered.
    public var status: Int?
    /// The body's `error` code (`ErrorCode`), e.g. "CLAIM_REFUSED".
    public var code: String?
    public var message: String
    /// The id a User quotes: the response's `X-Request-ID`, which is the
    /// request's trace id (#597). `TraceIDMiddleware` puts it in the error
    /// body's `requestId` before the body is decoded; an undocumented answer
    /// takes it from its headers. Else the body's own `requestId`.
    public var requestID: String?

    public init(status: Int? = nil, code: String? = nil, message: String, requestID: String? = nil) {
        self.status = status
        self.code = code
        self.message = message
        self.requestID = requestID
    }

    /// From an answer with `status` and, when it had one, its error body.
    /// Without a body the message says the status, as the web app does.
    public init(status: Int, body: (any ProblemBody)?) {
        self.init(
            status: status,
            code: body?.problemCode,
            message: body?.problemMessage ?? "The request failed with HTTP \(status).",
            requestID: body?.problemRequestID
        )
    }

    /// From a thrown error: no answer (offline, a token failure) or a body
    /// that did not decode.
    public init(error: any Error) {
        if let problem = error as? APIProblem {
            self = problem
        } else {
            self.init(message: SessionModel.describe(error))
        }
    }

    /// From an answer the spec does not document (a bodiless 502 from the
    /// platform, say): the message says the status, and the id is the
    /// response's `X-Request-ID` when it has one.
    public init(status: Int, undocumented payload: UndocumentedPayload) {
        self.init(status: status, body: nil)
        requestID = payload.headerFields[.requestID].flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The same problem with another message (a screen's own words for a
    /// status), keeping the status, code and request id.
    public func with(message: String) -> APIProblem {
        var copy = self
        copy.message = message
        return copy
    }

    /// The line a screen shows: the message, then the id a User can quote
    /// when known (apps/web/src/api/problem-message.tsx): "Trace ID: <id>"
    /// for a W3C trace id (the response's `X-Request-ID`, #433 decision 3),
    /// "Request ID: <id>" for any other id (the body's invocation id, when
    /// the answer carried no trace id).
    public var text: String {
        guard let requestID else { return message }
        let label = TraceID.isTraceID(requestID) ? "Trace ID" : "Request ID"
        return "\(message) \(label): \(requestID)"
    }
}

/// An API error body: `ErrorResponse` and its variants that add fields.
public protocol ProblemBody: Sendable {
    var problemCode: String { get }
    var problemMessage: String { get }
    var problemRequestID: String { get }
}

extension Components.Schemas.ErrorResponse: ProblemBody {
    public var problemCode: String { error.rawValue }
    public var problemMessage: String { message }
    public var problemRequestID: String { requestId }
}

extension Components.Schemas.DeviceClaimTwinFailedError: ProblemBody {
    public var problemCode: String { error.rawValue }
    public var problemMessage: String { message }
    public var problemRequestID: String { requestId }
}

extension Components.Schemas.CookAlreadyActiveError: ProblemBody {
    public var problemCode: String { error.rawValue }
    public var problemMessage: String { message }
    public var problemRequestID: String { requestId }
}

extension Components.Schemas.DeviceTwinUpdateFailedError: ProblemBody {
    public var problemCode: String { error.rawValue }
    public var problemMessage: String { message }
    public var problemRequestID: String { requestId }
}
