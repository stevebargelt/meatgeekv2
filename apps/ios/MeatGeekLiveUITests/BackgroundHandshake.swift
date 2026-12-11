import Foundation

/// #879: how the live proof and its runner (apps/ios/scripts/run-live-proof.sh)
/// talk while the proof has the app in the background. A directory on the
/// Mac, which the simulator's test runner reads and writes as the Mac's own
/// files:
///
/// 1. the proof writes `backgrounded` once the app is in the background;
/// 2. the runner stops its steady sender, sends the burst (`burstCount`
///    Readings with the Smoker Probe at `burstSmoker` °F), starts the sender
///    again and writes `sent`, holding the burst's last timestamp, or
///    `failed`, holding why;
/// 3. the proof waits for either, then for the rollup, then brings the app
///    back.
///
/// Every name and number here is also in run-live-proof.sh; change both.
struct BackgroundHandshake {
    static let backgrounded = "backgrounded"
    static let sent = "sent"
    static let failed = "failed"
    /// The burst's Smoker Probe reading: far below simdevice's synthetic
    /// smoker (about 221–229 °F), so the chart's lowest Smoker value shows
    /// whether the burst is on it.
    static let burstSmoker = 150.0
    static let burstCount = 5

    enum Answer: Equatable {
        case sent(String)
        case failed(String)
    }

    let dir: String

    /// Tells the runner the app is in the background. Throws when the file
    /// cannot be written (the directory is not shared with the simulator).
    func sayBackgrounded(at date: Date) throws {
        do {
            try ISO8601DateFormatter().string(from: date)
                .write(toFile: path(Self.backgrounded), atomically: true, encoding: .utf8)
        } catch {
            throw LiveFailure("could not write \(Self.backgrounded) in the runner's handshake directory: \(error)")
        }
    }

    /// The runner's answer, if it has written one.
    func answer() -> Answer? {
        Self.answer(sent: read(Self.sent), failed: read(Self.failed))
    }

    /// `failed` wins: the runner writes one or the other, but a stale `sent`
    /// must never hide a failure.
    nonisolated static func answer(sent: String?, failed: String?) -> Answer? {
        if let failed { return .failed(failed.trimmingCharacters(in: .whitespacesAndNewlines)) }
        if let sent { return .sent(sent.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    /// The Smoker's lowest value in the chart's accessibility value
    /// (`ChartSeries.summary`: "…; lowest Smoker 150 °F"), or nil when it
    /// names none.
    nonisolated static func lowestSmoker(in summary: String?) -> Double? {
        guard let summary, let range = summary.range(of: "; lowest Smoker ") else { return nil }
        let rest = summary[range.upperBound...]
        return Double(rest.prefix { $0 != " " })
    }

    private func path(_ name: String) -> String { (dir as NSString).appendingPathComponent(name) }

    private func read(_ name: String) -> String? {
        FileManager.default.contents(atPath: path(name)).flatMap { String(data: $0, encoding: .utf8) }
    }
}
