import Foundation
public import MeatGeekAPI
import Observation
import OpenAPIRuntime

/// Client-side checks for the Smoker Target and Smoker Range a running cook
/// changes in its device's unit (`UpdateCookTargetsRequest`,
/// `UpdateSmokerRangeRequest`) and for the Owner's `defaultSmokerRange`.
/// The server stays authoritative.
public enum SmokerValidation {
    /// The contract's bounds, °F (`invalidSmokerTarget`, `invalidSmokerRange`
    /// in apps/api/src/functions/cooks/smoker-rule.ts).
    public static let targetMax = 1000.0
    public static let rangeMax = 200.0
    public static let rangeMessage = rangeMessage(in: .fahrenheit)
    /// The Smoker Range a cook gets when the Owner has set no default (#295).
    public static let defaultRange = 25.0

    /// The bounds in `unit`, as the field is typed.
    public static func rangeMessage(in unit: TemperatureUnit) -> String {
        let symbol = LiveText.symbol(unit)
        return "Smoker range must be a number above 0 \(symbol) and at most \(CookText.number(SmokerText.difference(rangeMax, unit: unit))) \(symbol)."
    }

    /// The bounds of a running cook's Smoker Target in `unit`, as the field is
    /// typed; in °F the start form's message.
    public static func targetMessage(in unit: TemperatureUnit) -> String {
        guard unit == .celsius else { return CookValidation.smokerTargetMessage }
        return "Smoker target must be a number from \(LiveText.temperature(0, unit: unit)) to \(LiveText.temperature(targetMax, unit: unit))."
    }

    /// A running cook's Smoker Target typed in `unit` (#1068), as °F for
    /// `PUT /cooks/{cookId}/targets`: blank is nil (clears it), else from
    /// 0 °F to 1000 °F as the field shows them, so 537.8 °C is 1000 °F. In °F
    /// it checks what the start form checks.
    public static func target(_ value: String, unit: TemperatureUnit) -> Result<Double?, Message> {
        switch CookValidation.parse(value) {
        case .blank:
            return .success(nil)
        case .invalid:
            return .failure(Message(text: targetMessage(in: unit)))
        case .number(let number):
            guard number >= LiveText.displayValue(0, unit: unit), number <= LiveText.displayValue(targetMax, unit: unit) else {
                return .failure(Message(text: targetMessage(in: unit)))
            }
            let fahrenheit = unit == .celsius ? number * 9 / 5 + 32 : number
            return .success(min(max(fahrenheit, 0), targetMax))
        }
    }

    /// The Smoker Range typed in `unit`, as ± °F (a difference: no 32°
    /// offset): above 0 and at most 200 °F.
    public static func range(_ value: String, unit: TemperatureUnit = .fahrenheit) -> Result<Double, Message> {
        if case .number(let number) = CookValidation.parse(value),
           let fahrenheit = bounded(unit == .celsius ? number * 9 / 5 : number, max: rangeMax, unit: unit) {
            return .success(fahrenheit)
        }
        return .failure(Message(text: rangeMessage(in: unit)))
    }

    /// `fahrenheit` when above 0 and at most `max`. A celsius value typed as
    /// the message's rounded bound ("at most 111.1 °C") converts to just over
    /// `max`, so within half a displayed step it is `max`.
    private static func bounded(_ fahrenheit: Double, max: Double, unit: TemperatureUnit) -> Double? {
        let slack = unit == .celsius ? 0.05 * 9 / 5 : 0
        guard fahrenheit > 0, fahrenheit <= max + slack else { return nil }
        return min(fahrenheit, max)
    }

    public struct Message: Error, Equatable, Sendable {
        public let text: String
    }
}

/// What a cook screen says about the Smoker Target, Smoker Range and Smoker
/// Ready (GLOSSARY.md), in the device's unit. The cook carries °F.
public enum SmokerText {
    /// "± 25 °F", or "± 13.9 °C" on a celsius device (a difference, so no
    /// 32° offset); nil when the cook carries none.
    public static func range(_ cook: Cook, unit: TemperatureUnit) -> String? {
        cook.smokerRange.map { "± \(CookText.number(difference($0, unit: unit))) \(LiveText.symbol(unit))" }
    }

    /// "225 °F", or "107.2 °C" on a celsius device; nil with no Smoker Target.
    public static func target(_ cook: Cook, unit: TemperatureUnit) -> String? {
        cook.smokerTarget.map { LiveText.temperature($0, unit: unit) }
    }

    /// "Ready at 226 °F" or "Not yet"; nil with no Smoker Target, since
    /// there is nothing to be ready for.
    public static func ready(_ cook: Cook, unit: TemperatureUnit) -> String? {
        guard cook.smokerTarget != nil, let ready = cook.smokerReady else { return nil }
        switch ready.state {
        case .ready: return ready.temperature.map { "Ready at \(LiveText.temperature($0, unit: unit))" } ?? "Ready"
        case .pending: return "Not yet"
        }
    }

    /// A °F difference in `unit`, rounded to one decimal.
    static func difference(_ fahrenheit: Double, unit: TemperatureUnit) -> Double {
        let value = unit == .celsius ? fahrenheit * 5 / 9 : fahrenheit
        return (value * 10).rounded() / 10
    }
}

/// The Owner's default Smoker Range in settings (#371): `PUT /users/me` with
/// the profile's name and email and `preferences.defaultSmokerRange`, which
/// the server deep-merges over the stored preferences. With no profile yet the
/// name and email are the signed-in account's, and the put creates the
/// profile (#546). A sheet; Save closes it once the profile shows the saved
/// value.
@MainActor
@Observable
public final class DefaultSmokerRangeModel {
    /// The range as typed, filled with the profile's (else 25).
    public var smokerRange: String
    public private(set) var rangeError: String?
    public private(set) var problem: APIProblem?
    public private(set) var saving = false

    @ObservationIgnored private let name: String
    @ObservationIgnored private let email: String
    @ObservationIgnored private let session: SessionModel
    @ObservationIgnored private let onSaved: (Components.Schemas.User) -> Void

    /// - Parameter range: the stored default, ± °F; nil when none is set.
    init(
        name: String,
        email: String,
        range: Double?,
        session: SessionModel,
        onSaved: @escaping (Components.Schemas.User) -> Void
    ) {
        self.name = name
        self.email = email
        self.smokerRange = CookText.number(range ?? SmokerValidation.defaultRange)
        self.session = session
        self.onSaved = onSaved
    }

    /// Checks the field, then saves it. Returns the saved profile; nil while
    /// the form stays.
    public func save() async -> Components.Schemas.User? {
        guard !saving else { return nil }
        let range: Double
        switch SmokerValidation.range(smokerRange) {
        case .success(let value):
            range = value
            rangeError = nil
        case .failure(let message):
            rangeError = message.text
            return nil
        }
        saving = true
        defer { saving = false }
        let body: Components.Schemas.PutUserProfileRequest
        do {
            body = Components.Schemas.PutUserProfileRequest(
                name: name,
                email: email,
                preferences: .init(additionalProperties: try OpenAPIObjectContainer(unvalidatedValue: ["defaultSmokerRange": range]))
            )
        } catch {
            problem = APIProblem(error: error)
            return nil
        }
        let output: Operations.PutUserProfile.Output
        do {
            output = try await session.perform { api in try await api.putUserProfile(body: .json(body)) }
        } catch SessionError.sessionEnded {
            return nil
        } catch {
            problem = APIProblem(error: error)
            return nil
        }
        let saved: Components.Schemas.User?
        switch output {
        case .ok(let ok):
            saved = try? ok.body.json
        case .created(let created):
            saved = try? created.body.json
        case .unauthorized:
            session.endSession()
            return nil
        case .badRequest(let response):
            problem = APIProblem(status: 400, body: try? response.body.json)
            return nil
        case .conflict(let response):
            problem = APIProblem(status: 409, body: try? response.body.json)
            return nil
        case .internalServerError(let response):
            problem = APIProblem(status: 500, body: try? response.body.json)
            return nil
        case .undocumented(let status, let payload):
            problem = APIProblem(status: status, undocumented: payload)
            return nil
        }
        guard let saved else {
            problem = APIProblem(message: "The range was saved, but the answer could not be read.")
            return nil
        }
        problem = nil
        onSaved(saved)
        return saved
    }
}

/// A sheet's item: one edit per sheet.
extension DefaultSmokerRangeModel: Identifiable {}
