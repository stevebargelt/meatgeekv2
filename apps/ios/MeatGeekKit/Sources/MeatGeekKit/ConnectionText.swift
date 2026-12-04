import Foundation
public import MeatGeekAPI

/// What a device row says about its Device (#297): its state and its latest
/// Reading's age. Mirrors apps/web/src/devices/connection.ts.
public enum ConnectionText {
    public static let live = "Live"
    public static let online = "Online"
    public static let offline = "Offline"
    public static let unknown = "Status unknown"
    public static let noReadings = "no Readings yet"

    /// The Device's `liveness` as `GET /devices` reported it, aged against
    /// `now`: the moment the list was read, not a ticking clock.
    ///
    /// - "Live · last Reading <age> ago", "Online · …" or "Offline · …";
    /// - "Online · no Readings yet" and "Offline · no Readings yet";
    /// - "Status unknown", plus " · last Reading <age> ago" when there is one
    ///   (MeatGeek could not ask IoT Hub; it is not a Device state).
    ///
    /// The age is the latest Reading's, never IoT Hub's `lastActivityAt`,
    /// which lags by minutes.
    public static func text(_ liveness: Components.Schemas.DeviceLiveness?, now: Date) -> String {
        let age = liveness?.latestReadingAt.map { lastReading($0, now: now) }
        let word: String
        switch liveness?.state {
        case .live: word = live
        case .online: word = online
        case .offline: word = offline
        case nil:
            guard let age else { return unknown }
            return "\(unknown) · \(age)"
        }
        return "\(word) · \(age ?? noReadings)"
    }

    /// "last Reading 3 min 4 s ago".
    public static func lastReading(_ at: Date, now: Date) -> String {
        "last Reading \(DurationText.text(now.timeIntervalSince(at))) ago"
    }
}

/// Durations in the live panel's style. Mirrors `formatDuration` in
/// apps/web/src/live/format.ts.
public enum DurationText {
    /// "12 s", "1 min 40 s" or "2 h 5 min". Negative counts as zero.
    public static func text(_ interval: TimeInterval) -> String {
        // Whole milliseconds first: a Date is a Double, and an age of exactly
        // 12 s can come out as 11.9999999 s, which would floor to 11.
        let milliseconds = max(0, Int((interval * 1000).rounded()))
        let total = milliseconds / 1000
        if total < 60 { return "\(total) s" }
        let minutes = total / 60
        if minutes < 60 { return "\(minutes) min \(total % 60) s" }
        return "\(minutes / 60) h \(minutes % 60) min"
    }
}
