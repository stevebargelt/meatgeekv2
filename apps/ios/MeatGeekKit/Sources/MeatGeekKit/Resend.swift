import Foundation

/// A write the Owner tapped, given up and sent again when an attempt does not
/// answer in time (#480, #656): Start, and Stop (#761).
///
/// Each attempt runs under `Deadline.within(attemptTimeout)` with its own
/// `RequestProgress`. One that has not answered by then is given up (its late
/// answer dropped) and the same request sent again, up to `attempts` times.
/// The request must be safe to send twice: Start's cook id is the API's
/// idempotency key, and stopping a stopped cook answers 200 with it.
enum Resend {
    /// #480: how long one attempt (the access token, then the request) may
    /// take before it is given up and the same request sent again. A token
    /// provider need not bound its own call (MSAL's silent token is a
    /// callback with none; the app's goes through `SharedAccessToken`, whose
    /// `stallLimit` is below this), and URLSession waits 60 s for a request
    /// that went out on a connection that answers nothing.
    static let attemptTimeout: Duration = .seconds(10)
    /// Attempts per tap. A write ends within `attemptTimeout * attempts`,
    /// inside the live proof's 30 s wait for the screen to change.
    static let attempts = 2

    enum Outcome<Output: Sendable>: Sendable {
        /// The first attempt to answer in time.
        case answered(Output)
        /// #656: no attempt answered in time: the step each was waiting for.
        case noAnswer(waitedFor: [RequestWait?])
    }

    /// Runs `operation` up to `attempts` times. Any error but a passed
    /// deadline ends the attempts and is thrown as it came: a
    /// `CancellationError` (the caller went away, or URLSession cancelled
    /// the request), a `SessionError`, or the request's own error.
    @MainActor
    static func run<Output: Sendable>(
        sleep: @escaping LiveSleep,
        _ operation: @escaping @MainActor () async throws -> Output
    ) async throws -> Outcome<Output> {
        var waits: [RequestWait?] = []
        for _ in 0..<attempts {
            let progress = RequestProgress()
            do {
                return .answered(try await RequestProgress.$current.withValue(progress) {
                    try await Deadline.within(attemptTimeout, sleep: sleep, operation)
                })
            } catch is DeadlinePassed {
                waits.append(progress.waitingFor)
            }
        }
        return .noAnswer(waitedFor: waits)
    }

    /// #656: `message`, then the step each attempt was stuck in
    /// (`RequestProgress`), so the live proof reports a silent token apart
    /// from a request that never came back. Plain when no step is known.
    static func noAnswerMessage(_ message: String, waitedFor waits: [RequestWait?]) -> String {
        guard waits.contains(where: { $0 != nil }) else { return message }
        let steps = waits.enumerated().map { index, wait in
            "Attempt \(index + 1): \(wait?.description ?? "no answer")."
        }
        return "\(message) (\(steps.joined(separator: " ")))"
    }
}
