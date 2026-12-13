import Foundation

/// #927: whether a swiped-away Acknowledge that never answered failed because
/// iOS starved the background-launched app (#915), the one failure
/// `testAcknowledgeMilestoneFromNotificationWithTheAppSwipedAway` retries.
///
/// iOS launches the app for the action at priority 4; on a busy host the app
/// gets no CPU, and RunningBoard kills it when its 30 s of background time
/// run out. Its MG884 trace then shows the action delivered
/// (`didReceive ACKNOWLEDGE_MILESTONE`), the time held (`beginBackgroundTask`
/// with an id), and no answer from the stub (`stub acknowledge <status>`).
/// Anything else is not starvation, and fails at once: no `didReceive` (no
/// press, no Acknowledge action), `didReceive` with no time held (#903's bug),
/// or a stub answer.
///
/// It reads MG884 lines, as the app logs them (a log line's prefix, such as
/// its time, is ignored) or as the UI test mirrors them from the app's Darwin
/// notifications (`Notified.trace`): `beginBackgroundTask` with no id there,
/// since the app posts it only when iOS gave the time.
enum StarvedLaunch {
    enum Verdict: Equatable {
        case starved
        case notStarved(String)
    }

    static let delivered = "didReceive ACKNOWLEDGE_MILESTONE"
    static let timeHeld = "beginBackgroundTask"
    static let stubAnswer = "stub acknowledge "

    static func classify(_ trace: [String]) -> Verdict {
        guard let delivery = trace.firstIndex(where: { $0.contains(delivered) }) else {
            return .notStarved("no `\(delivered)`: the Acknowledge action never reached the app")
        }
        guard trace[delivery...].contains(where: holdsTime) else {
            return .notStarved("`\(delivered)` with no background time held after it (#903's bug)")
        }
        if let answer = trace.first(where: answered) {
            return .notStarved("the stub answered (`\(answer)`)")
        }
        return .starved
    }

    /// `beginBackgroundTask id=<n>` with n not 0 (`.invalid`: iOS refused the
    /// time), or the mirrored step, which has no id.
    private static func holdsTime(_ line: String) -> Bool {
        guard let step = line.range(of: timeHeld) else { return false }
        let rest = line[step.upperBound...]
        guard rest.hasPrefix(" id=") else { return true }
        let id = rest.dropFirst(4).prefix(while: \.isNumber)
        return !id.isEmpty && id != "0"
    }

    /// `stub acknowledge <status>`; not `stub acknowledge handler start`,
    /// which the stub logs before its answer.
    private static func answered(_ line: String) -> Bool {
        var rest = Substring(line)
        while let step = rest.range(of: stubAnswer) {
            rest = rest[step.upperBound...]
            if rest.first?.isNumber == true { return true }
        }
        return false
    }
}
