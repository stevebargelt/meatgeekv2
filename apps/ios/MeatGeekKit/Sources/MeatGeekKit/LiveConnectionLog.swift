import Foundation

/// #401: what each live connection in the app did, with times, for the
/// live proof. Off in the real app; the proof launches the app with
/// `MEATGEEK_LIVE_LOG=1` and the cook screen shows the lines, so a run that
/// stays at `connecting` says which call never came back.
///
/// Each line reads `+<seconds since the first line> <source>: <event>`.
/// Only the latest `capacity` lines are kept.
@MainActor
@Observable
public final class LiveConnectionLog {
    /// The launch environment variable that turns the log on.
    public nonisolated static let environmentKey = "MEATGEEK_LIVE_LOG"
    public nonisolated static let capacity = 40

    public private(set) var lines: [String] = []

    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var first: Date?

    public init(now: @escaping @Sendable () -> Date) {
        self.now = now
    }

    /// A log when the launch environment asks for one, else nil.
    public static func from(environment: [String: String], now: @escaping @Sendable () -> Date) -> LiveConnectionLog? {
        environment[environmentKey] == "1" ? LiveConnectionLog(now: now) : nil
    }

    public func append(_ source: String, _ event: LiveConnectionEvent) {
        append(line: "\(source): \(event)")
    }

    /// #484: an access-token step.
    public func append(_ source: String, _ event: TokenEvent) {
        append(line: "\(source): \(event)")
    }

    private func append(line: String) {
        let at = now()
        let start = first ?? at
        first = start
        let seconds = at.timeIntervalSince(start)
        lines.append(String(format: "+%.1f s ", seconds) + line)
        if lines.count > Self.capacity { lines.removeFirst(lines.count - Self.capacity) }
    }

    /// Every line, one per line.
    public var text: String { lines.joined(separator: "\n") }
}
