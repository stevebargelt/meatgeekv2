import Foundation
public import MeatGeekAPI

public typealias CookChart = Components.Schemas.CookChart

/// A Probe Line: the line on a cook's chart for one probe, the Smoker Probe
/// or a Food Probe. It is keyed like the live panel's rows (`LiveChannel`):
/// Smoker, Food 1 to 4.
public typealias ProbeLine = LiveChannel

/// One Probe Line at one time, in the display unit.
public struct ProbeLineValue: Equatable, Sendable {
    public let avg: Double
    public let lo: Double
    public let hi: Double

    public init(avg: Double, lo: Double, hi: Double) {
        self.avg = avg
        self.lo = lo
        self.hi = hi
    }
}

/// One x position: a server bucket (at its start) or a pushed reading (at its
/// timestamp). A Probe Line with no value here is a gap in its line, not zero.
public struct ChartRow: Equatable, Sendable {
    public let t: Date
    public private(set) var values: [ProbeLine: ProbeLineValue]

    public init(t: Date, values: [ProbeLine: ProbeLineValue] = [:]) {
        self.t = t
        self.values = values
    }

    public subscript(line: ProbeLine) -> ProbeLineValue? {
        get { values[line] }
        set { values[line] = newValue }
    }
}

/// What the cook chart draws: the server's buckets, then the readings pushed
/// since it loaded that fall after the last bucket. A port of
/// apps/web/src/cooks/chart-series.ts.
public struct ChartSeries: Equatable, Sendable {
    /// At most this many pushed readings are drawn after the server series;
    /// the newest are kept (`MAX_PUSHED_ROWS`).
    public static let maxPushedRows = 2000

    public let rows: [ChartRow]
    /// Probe Lines with a value in at least one row, in `ProbeLine.allCases`
    /// order (the web's `PROBE_LINES` in chart-series.ts: Smoker, Food 1–4).
    public let lines: [ProbeLine]

    public init(rows: [ChartRow], lines: [ProbeLine]) {
        self.rows = rows
        self.lines = lines
    }

    /// `buildChartSeries`. A bucket covers `[t, t + bucketSeconds)`, so a
    /// pushed reading earlier than the last bucket's end is already counted
    /// in the server series and is dropped. The kept ones become one row
    /// each (`avg = lo = hi`), oldest first, capped at `maxPushedRows`.
    /// Values arrive in °F and are converted as the live panel converts them.
    public init(chart: CookChart, pushed: [TemperatureMessage], unit: TemperatureUnit) {
        func shown(_ fahrenheit: Double) -> Double { LiveText.displayValue(fahrenheit, unit: unit) }

        var rows: [ChartRow] = chart.points.map { point in
            var row = ChartRow(t: point.t)
            for line in ProbeLine.allCases {
                if let value = Self.value(of: line, in: point) {
                    row[line] = ProbeLineValue(avg: shown(value.avg), lo: shown(value.min), hi: shown(value.max))
                }
            }
            return row
        }

        let seriesEnd = chart.points.last.map { $0.t.addingTimeInterval(TimeInterval(chart.bucketSeconds.rawValue)) }
        let transcoder = APIDateTranscoder()
        // A timestamp that does not parse is dropped, as Date.parse's NaN is.
        let live = pushed
            .compactMap { message in (try? transcoder.decode(message.timestamp)).map { (message, $0) } }
            .filter { _, t in seriesEnd.map { t >= $0 } ?? true }
            .sorted { $0.1 < $1.1 }
            .suffix(Self.maxPushedRows)
        for (message, t) in live {
            var row = ChartRow(t: t)
            for line in ProbeLine.allCases {
                if let value = Self.value(of: line, in: message) {
                    let display = shown(value)
                    row[line] = ProbeLineValue(avg: display, lo: display, hi: display)
                }
            }
            rows.append(row)
        }

        self.rows = rows
        lines = ProbeLine.allCases.filter { line in rows.contains { $0[line] != nil } }
    }

    static func value(of line: ProbeLine, in point: Components.Schemas.CookChartPoint) -> Components.Schemas.CookChartProbeLine? {
        switch line {
        case .smoker: point.smoker
        case .food1: point.food1
        case .food2: point.food2
        case .food3: point.food3
        case .food4: point.food4
        }
    }

    static func value(of line: ProbeLine, in message: TemperatureMessage) -> Double? {
        switch line {
        case .smoker: message.smokerTemp
        case .food1: message.food1Temp
        case .food2: message.food2Temp
        case .food3: message.food3Temp
        case .food4: message.food4Temp
        }
    }

    // MARK: Drawing

    /// One unbroken run of a Probe Line's values.
    public struct Segment: Equatable, Sendable, Identifiable {
        /// "<line>-<n>": unique in the series, so each run is its own line.
        public let id: String
        public let line: ProbeLine
        public let points: [Point]
    }

    public struct Point: Equatable, Sendable {
        public let t: Date
        public let value: ProbeLineValue
    }

    /// `line`'s values split at every row that has none, so a line breaks
    /// there instead of joining across the gap (recharts' `connectNulls`
    /// off). A run of one point has no line to draw: the view marks it.
    public func segments(of line: ProbeLine) -> [Segment] {
        var segments: [Segment] = []
        var run: [Point] = []
        func close() {
            guard !run.isEmpty else { return }
            segments.append(Segment(id: "\(line.rawValue)-\(segments.count)", line: line, points: run))
            run = []
        }
        for row in rows {
            if let value = row[line] {
                run.append(Point(t: row.t, value: value))
            } else {
                close()
            }
        }
        close()
        return segments
    }

    /// The row nearest `date`, for the selection; nil when there are none.
    public func row(nearest date: Date) -> ChartRow? {
        rows.min { abs($0.t.timeIntervalSince(date)) < abs($1.t.timeIntervalSince(date)) }
    }

    /// Each Probe Line's value in `row`, as the selection lists it: "230 °F",
    /// with the bucket's range when it has one ("230 °F (220–240)").
    public func values(in row: ChartRow, unit: TemperatureUnit) -> [(line: ProbeLine, text: String)] {
        lines.compactMap { line in
            guard let value = row[line] else { return nil }
            var text = Self.temperature(value.avg, unit: unit)
            if value.lo != value.hi {
                text += " (\(CookText.number(value.lo))–\(CookText.number(value.hi)))"
            }
            return (line, text)
        }
    }

    /// The chart in words, for VoiceOver: the Probe Lines drawn, how many points,
    /// and each Probe Line's latest value ("Smoker, Food 1; 2 points; latest
    /// Smoker 229.5 °F, Food 1 135 °F"), then, with a Smoker line, its lowest
    /// value anywhere on the chart ("; lowest Smoker 220 °F"). The live proof
    /// (#879) reads the lowest to see a dip stored while the app was in the
    /// background, which neither the latest value nor the count shows.
    public func summary(unit: TemperatureUnit) -> String {
        let latest = lines.compactMap { line in
            rows.last { $0[line] != nil }?[line].map { "\(line.label) \(Self.temperature($0.avg, unit: unit))" }
        }
        let count = rows.count == 1 ? "1 point" : "\(rows.count) points"
        let lowest = rows.compactMap { $0[.smoker]?.lo }.min().map {
            "; lowest \(ProbeLine.smoker.label) \(Self.temperature($0, unit: unit))"
        } ?? ""
        return "\(lines.map(\.label).joined(separator: ", ")); \(count); latest \(latest.joined(separator: ", "))\(lowest)"
    }

    static func temperature(_ value: Double, unit: TemperatureUnit) -> String {
        "\(CookText.number(value)) \(LiveText.symbol(unit))"
    }
}

/// One step of the Smoker Target's line on the cook chart (#371): from `t`
/// the Smoker Target is `value`, in the device's unit.
public struct SmokerTargetStep: Equatable, Sendable {
    public let t: Date
    public let value: Double

    public init(t: Date, value: Double) {
        self.t = t
        self.value = value
    }
}

extension ChartSeries {
    /// The Smoker Target as a step line: one step per change, oldest first,
    /// and, while a Smoker Target is current, the last one held to the
    /// chart's last row. A cleared Smoker Target ends the line at its last
    /// change. Values arrive in °F and are converted as the Probe Lines are.
    public func smokerTargetSteps(
        _ changes: [Components.Schemas.SmokerTargetChange],
        current: Double?,
        unit: TemperatureUnit
    ) -> [SmokerTargetStep] {
        var steps = changes
            .sorted { $0.setAt < $1.setAt }
            .map { SmokerTargetStep(t: $0.setAt, value: LiveText.displayValue($0.temperature, unit: unit)) }
        if current != nil, let last = steps.last, let end = rows.last?.t, end > last.t {
            steps.append(SmokerTargetStep(t: end, value: last.value))
        }
        return steps
    }
}
