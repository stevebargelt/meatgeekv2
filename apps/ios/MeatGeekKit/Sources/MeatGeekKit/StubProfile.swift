import Foundation
public import MeatGeekAPI
import OpenAPIRuntime

/// The signed-in Owner's profile for UI tests: `GET /users/me` and
/// `PUT /users/me` (apps/api/src/functions/users/put-user-profile.ts). A put
/// replaces the name and email and deep-merges the preferences; of those,
/// only `defaultSmokerRange` is applied here, checked as
/// `validatePutUserProfile` checks it (above 0, at most 200, else 400), and
/// handed to the cooks so a cook started afterwards gets it (start-cook.ts).
public actor StubProfile {
    private var user: Components.Schemas.User
    private let onDefaultSmokerRange: @Sendable (Double) async -> Void

    public init(user: Components.Schemas.User, onDefaultSmokerRange: @escaping @Sendable (Double) async -> Void) {
        self.user = user
        self.onDefaultSmokerRange = onDefaultSmokerRange
    }

    public func get() -> Operations.GetUserProfile.Output {
        .ok(.init(body: .json(user)))
    }

    public func put(_ input: Operations.PutUserProfile.Input) async -> Operations.PutUserProfile.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        let range = request.preferences?.additionalProperties.value["defaultSmokerRange"].flatMap(Self.number)
        if let range, !(range > 0 && range <= SmokerValidation.rangeMax) {
            return .badRequest(.init(body: .json(.init(
                error: .validationError,
                message: "preferences.defaultSmokerRange: The Smoker Range must be above 0 and at most 200 °F",
                requestId: StubDevices.requestID
            ))))
        }
        user.name = request.name
        user.email = request.email
        if let range {
            user.preferences.defaultSmokerRange = range
            await onDefaultSmokerRange(range)
        }
        return .ok(.init(body: .json(user)))
    }

    private static func number(_ value: (any Sendable)?) -> Double? {
        switch value {
        case let double as Double: double
        case let int as Int: Double(int)
        default: nil
        }
    }
}
