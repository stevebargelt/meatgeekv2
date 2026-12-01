import Foundation
public import MeatGeekAPI
import Observation
import OpenAPIRuntime

/// Client-side checks for the Smoker Target and Smoker Range a running cook
/// changes (`UpdateSmokerTargetRequest`, `UpdateSmokerRangeRequest`) and for
/// the Owner's `defaultSmokerRange`. The server stays authoritative.
public enum SmokerValidation {
    public static let targetMessage = "Smoker target must be a number above 0 and at most 1000."
    public static let rangeMessage = "Smoker range must be a number above 0 and at most 200."
    /// The Smoker Range a cook gets when the Owner has set no default (#295).
    public static let defaultRange = 25.0

    /// The Smoker Target typed: blank is nil (no change), else a number above
    /// 0 and at most 1000.
    public static func target(_ value: String) -> Result<Double?, Message> {
        switch CookValidation.parse(value) {
        case .blank: .success(nil)
        case .invalid: .failure(Message(text: targetMessage))
        case .number(let number): number > 0 && number <= 1000 ? .success(number) : .failure(Message(text: targetMessage))
        }
    }

    /// The Smoker Range typed: a number above 0 and at most 200.
    public static func range(_ value: String) -> Result<Double, Message> {
        if case .number(let number) = CookValidation.parse(value), number > 0, number <= 200 {
            return .success(number)
        }
        return .failure(Message(text: rangeMessage))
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

    /// "225 °F ± 25 °F", or "225 °F" with no range; nil with no Smoker Target.
    public static func targetAndRange(_ cook: Cook, unit: TemperatureUnit) -> String? {
        guard let target = cook.smokerTarget else { return nil }
        return [LiveText.temperature(target, unit: unit), range(cook, unit: unit)].compactMap { $0 }.joined(separator: " ")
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

/// A running cook's Smoker Target and Smoker Range (#371): `PUT
/// /cooks/{cookId}/smoker-target` when the target changed, then `PUT
/// /cooks/{cookId}/smoker-range` when the range changed. A sheet; Save closes
/// it once the cook screen shows the saved cook.
@MainActor
@Observable
public final class EditSmokerModel {
    public nonisolated static let notActiveMessage = EditTargetsModel.notActiveMessage

    public let cookID: String
    /// The Smoker Target as typed, filled with the cook's in °F. Blank keeps it.
    public var smokerTarget: String
    /// The Smoker Range as typed, filled with the cook's (else 25).
    public var smokerRange: String
    public private(set) var targetError: String?
    public private(set) var rangeError: String?
    public private(set) var problem: APIProblem?
    public private(set) var saving = false

    @ObservationIgnored private var cook: Cook
    @ObservationIgnored private let session: SessionModel
    @ObservationIgnored private let onSaved: (Cook) -> Void
    @ObservationIgnored private let onNotActive: () async -> Void

    init(cook: Cook, session: SessionModel, onSaved: @escaping (Cook) -> Void, onNotActive: @escaping () async -> Void) {
        self.cookID = cook.id
        self.cook = cook
        self.smokerTarget = cook.smokerTarget.map(CookText.number) ?? ""
        self.smokerRange = CookText.number(cook.smokerRange ?? SmokerValidation.defaultRange)
        self.session = session
        self.onSaved = onSaved
        self.onNotActive = onNotActive
    }

    /// Checks both fields, then sends what changed. Returns the saved cook
    /// (the cook as it was when nothing changed); nil while the form stays.
    /// A target saved before the range failed stays saved and shown.
    public func save() async -> Cook? {
        guard !saving else { return nil }
        let target = SmokerValidation.target(smokerTarget)
        let range = SmokerValidation.range(smokerRange)
        targetError = nil
        rangeError = nil
        if case .failure(let message) = target { targetError = message.text }
        if case .failure(let message) = range { rangeError = message.text }
        guard case .success(let newTarget) = target, case .success(let newRange) = range else { return nil }
        saving = true
        defer { saving = false }
        problem = nil
        let id = cookID
        if let newTarget, newTarget != cook.smokerTarget {
            let body = Components.Schemas.UpdateSmokerTargetRequest(smokerTarget: newTarget)
            guard await send({ api in
                Self.answer(try await api.updateSmokerTarget(path: .init(cookId: id), body: .json(body)))
            }) else { return nil }
        }
        if newRange != cook.smokerRange {
            let body = Components.Schemas.UpdateSmokerRangeRequest(smokerRange: newRange)
            guard await send({ api in
                Self.answer(try await api.updateSmokerRange(path: .init(cookId: id), body: .json(body)))
            }) else { return nil }
        }
        return cook
    }

    /// One answer of either route, reduced to what the form does with it.
    enum Answer: Sendable {
        case saved(Cook?)
        case unauthorized
        case notActive(Components.Schemas.ErrorResponse?)
        case problem(APIProblem)
    }

    /// Sends one change; true when the cook it answered is now shown.
    private func send(_ call: (any APIProtocol) async throws -> Answer) async -> Bool {
        let answer: Answer
        do {
            answer = try await session.perform(call)
        } catch SessionError.sessionEnded {
            return false
        } catch {
            problem = APIProblem(error: error)
            return false
        }
        switch answer {
        case .saved(let saved):
            guard let saved else {
                problem = APIProblem(message: "The smoker was saved, but the answer could not be read.")
                return false
            }
            cook = saved
            onSaved(saved)
            return true
        case .unauthorized:
            session.endSession()
        case .notActive(let body):
            problem = APIProblem(status: 409, code: body?.error.rawValue, message: Self.notActiveMessage, requestID: body?.requestId)
            await onNotActive()
        case .problem(let found):
            problem = found
        }
        return false
    }

    private nonisolated static func answer(_ output: Operations.UpdateSmokerTarget.Output) -> Answer {
        switch output {
        case .ok(let ok): .saved(try? ok.body.json)
        case .unauthorized: .unauthorized
        case .conflict(let response): .notActive(try? response.body.json)
        case .badRequest(let response): .problem(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response): .problem(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response): .problem(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response): .problem(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, _): .problem(APIProblem(status: status, body: nil))
        }
    }

    private nonisolated static func answer(_ output: Operations.UpdateSmokerRange.Output) -> Answer {
        switch output {
        case .ok(let ok): .saved(try? ok.body.json)
        case .unauthorized: .unauthorized
        case .conflict(let response): .notActive(try? response.body.json)
        case .badRequest(let response): .problem(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response): .problem(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response): .problem(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response): .problem(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, _): .problem(APIProblem(status: status, body: nil))
        }
    }
}

/// A sheet's item: one edit per sheet.
extension EditSmokerModel: Identifiable {}

/// The Owner's default Smoker Range in settings (#371): `PUT /users/me` with
/// the profile's name and email and `preferences.defaultSmokerRange`, which
/// the server deep-merges over the stored preferences. A sheet; Save closes
/// it once the profile shows the saved value.
@MainActor
@Observable
public final class DefaultSmokerRangeModel {
    /// The range as typed, filled with the profile's (else 25).
    public var smokerRange: String
    public private(set) var rangeError: String?
    public private(set) var problem: APIProblem?
    public private(set) var saving = false

    @ObservationIgnored private let user: Components.Schemas.User
    @ObservationIgnored private let session: SessionModel
    @ObservationIgnored private let onSaved: (Components.Schemas.User) -> Void

    init(user: Components.Schemas.User, session: SessionModel, onSaved: @escaping (Components.Schemas.User) -> Void) {
        self.user = user
        self.smokerRange = CookText.number(user.preferences.defaultSmokerRange ?? SmokerValidation.defaultRange)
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
                name: user.name,
                email: user.email,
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
        case .undocumented(let status, _):
            problem = APIProblem(status: status, body: nil)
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
