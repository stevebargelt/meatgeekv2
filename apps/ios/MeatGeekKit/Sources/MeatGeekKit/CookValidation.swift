import Foundation
public import MeatGeekAPI

/// The keys of a lock-screen activity's targets (`TargetTemperatures`): the
/// smoker and four probes.
public enum TargetKey: String, CaseIterable, Sendable, Hashable {
    case grill, probe1, probe2, probe3, probe4

    /// This key's value in a cook's targets.
    public func value(in temps: Components.Schemas.TargetTemperatures?) -> Double? {
        guard let temps else { return nil }
        switch self {
        case .grill: return temps.grill
        case .probe1: return temps.probe1
        case .probe2: return temps.probe2
        case .probe3: return temps.probe3
        case .probe4: return temps.probe4
        }
    }
}

/// What the start form holds: every field as typed. A cook starts with a
/// name, optionally a Smoker Target, and its Cuts with their Milestones (#357).
public struct StartCookInput: Equatable, Sendable {
    public var name: String
    public var smokerTarget: String
    public var cuts: [CutDraft]

    public init(name: String = "", smokerTarget: String = "", cuts: [CutDraft] = []) {
        self.name = name
        self.smokerTarget = smokerTarget
        self.cuts = cuts
    }
}

/// The start form's per-field messages; nil where the field is fine. Each
/// Cut's are under its id.
public struct StartCookFieldErrors: Equatable, Sendable {
    /// No device chosen on the Cooks tab's form (#572).
    public var device: String?
    public var name: String?
    public var smokerTarget: String?
    public var cuts: [String: CutFieldErrors]

    public init(
        device: String? = nil, name: String? = nil, smokerTarget: String? = nil, cuts: [String: CutFieldErrors] = [:]
    ) {
        self.device = device
        self.name = name
        self.smokerTarget = smokerTarget
        self.cuts = cuts
    }

    public var isEmpty: Bool { self == StartCookFieldErrors() }
}

/// Client-side checks that mirror the API's `StartCookRequest`
/// (libs/api-specs/spec/components/schemas/cook.yaml). The server stays
/// authoritative; these only save a round trip.
public enum CookValidation {
    public static let smokerTargetMessage = "Smoker target must be a number from 0 to 1000."

    /// A field's number: nil when blank, `.invalid` when it is not a finite
    /// number (JavaScript's `Number(trimmed)` and `isFinite`).
    enum Parsed: Equatable {
        case blank
        case invalid
        case number(Double)
    }

    static func parse(_ value: String) -> Parsed {
        let trimmed = DeviceValidation.trimmed(value)
        if trimmed.isEmpty { return .blank }
        guard let number = Double(trimmed), number.isFinite else { return .invalid }
        return .number(number)
    }

    public static func validate(_ input: StartCookInput) -> StartCookFieldErrors {
        StartCookFieldErrors(
            name: DeviceValidation.label("Name", input.name),
            smokerTarget: validateSmokerTarget(input.smokerTarget),
            cuts: CutValidation.validate(input.cuts)
        )
    }

    /// The Smoker Target's message, nil when it is fine: blank is no
    /// target, anything else must be a number from 0 to 1000. The start
    /// form and each Milestone's Smoker target use it; a running cook's
    /// Edit targets checks its Smoker target in the Device's unit with
    /// `SmokerValidation.target(_:unit:)`.
    public static func validateSmokerTarget(_ value: String) -> String? {
        switch parse(value) {
        case .blank: nil
        case .invalid: smokerTargetMessage
        case .number(let target): target < 0 || target > 1000 ? smokerTargetMessage : nil
        }
    }

    /// The Smoker Target typed; nil when blank.
    public static func smokerTarget(_ value: String) -> Double? {
        if case .number(let target) = parse(value) { return target }
        return nil
    }

    /// The `POST /cooks` body for a valid input. `id` is the start intent's
    /// idempotency key; a blank Smoker Target is left out, and the Cuts are
    /// sent with their Milestones (none: left out).
    public static func request(id: String, deviceID: String, input: StartCookInput) -> Components.Schemas.StartCookRequest {
        Components.Schemas.StartCookRequest(
            id: id,
            name: DeviceValidation.trimmed(input.name),
            deviceId: deviceID,
            smokerTarget: smokerTarget(input.smokerTarget),
            cuts: input.cuts.isEmpty ? nil : CutValidation.inputs(input.cuts)
        )
    }

    /// A cook's Cuts as `CutInput`s, for a save that keeps them as they are.
    public static func cutInputs(_ cuts: [Components.Schemas.Cut]?) -> [Components.Schemas.CutInput] {
        (cuts ?? []).map { cut in
            Components.Schemas.CutInput(
                id: cut.id,
                name: cut.name,
                meatType: cut.meatType,
                weight: cut.weight,
                foodPort: cut.foodPort,
                milestones: cut.milestones.map { milestone in
                    Components.Schemas.MilestoneInput(
                        id: milestone.id,
                        temperature: milestone.temperature,
                        action: milestone.action,
                        smokerTarget: milestone.smokerTarget
                    )
                }
            )
        }
    }
}

/// How cook fields read on screen. Mirrors apps/web/src/cooks/time.ts.
public enum CookText {
    /// A date and time in the user's locale and time zone (`toLocaleString`).
    public static func dateTime(_ date: Date, locale: Locale = .autoupdatingCurrent, timeZone: TimeZone = .autoupdatingCurrent) -> String {
        date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: timeZone))
    }

    /// A duration as `H:MM:SS`; hours grow past 24 rather than rolling into
    /// days, and a negative duration is 0:00:00 (`formatElapsed`).
    public static func elapsed(_ seconds: TimeInterval) -> String {
        let total = max(0, Int(seconds.rounded(.down)))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let rest = total % 60
        return "\(hours):\(twoDigits(minutes)):\(twoDigits(rest))"
    }

    /// The status word, capitalized: "Active", "Completed".
    public static func status(_ status: Components.Schemas.CookStatus) -> String {
        status.rawValue.prefix(1).uppercased() + status.rawValue.dropFirst()
    }

    /// "<n> °F", without a trailing ".0".
    public static func temperature(_ value: Double) -> String {
        "\(number(value)) °F"
    }

    /// A number as JavaScript prints it: 225, 4.25.
    static func number(_ value: Double) -> String {
        value == value.rounded() && abs(value) < 1e15 ? String(Int64(value)) : String(value)
    }

    private static func twoDigits(_ value: Int) -> String {
        value < 10 ? "0\(value)" : "\(value)"
    }
}
