import Foundation
public import MeatGeekAPI
import OpenAPIRuntime

/// The signed-in Owner's profile for UI tests: `GET /users/me` and
/// `PUT /users/me` (apps/api/src/functions/users/put-user-profile.ts). A put
/// checks and trims the name and email as the API does (400 otherwise),
/// replaces them and deep-merges the preferences; of those,
/// only `defaultSmokerRange` is applied here, checked as
/// `validatePutUserProfile` checks it (above 0, at most 200, else 400), and
/// handed to the cooks so a cook started afterwards gets it (start-cook.ts).
/// With no profile, a get is 404 USER_NOT_FOUND and a put creates one (201)
/// with the API's default preferences (#546).
public actor StubProfile {
    private var user: Components.Schemas.User?
    private let onDefaultSmokerRange: @Sendable (Double) async -> Void

    public init(user: Components.Schemas.User?, onDefaultSmokerRange: @escaping @Sendable (Double) async -> Void) {
        self.user = user
        self.onDefaultSmokerRange = onDefaultSmokerRange
    }

    public func get() -> Operations.GetUserProfile.Output {
        guard let user else {
            return .notFound(.init(body: .json(.init(
                error: .userNotFound, message: "User not found", requestId: StubDevices.requestID
            ))))
        }
        return .ok(.init(body: .json(user)))
    }

    public func put(_ input: Operations.PutUserProfile.Input) async -> Operations.PutUserProfile.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        // Checked in validatePutUserProfile's order
        // (apps/api/src/functions/users/user-requests.ts).
        let name = request.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...100).contains(name.utf16.count) else {
            return Self.invalid("name must be 1-100 non-blank characters")
        }
        let email = request.email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard email.utf16.count <= 254, email.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil else {
            return Self.invalid("email must be a valid address of at most 254 characters")
        }
        let range = request.preferences?.additionalProperties.value["defaultSmokerRange"].flatMap(Self.number)
        if let range, !(range > 0 && range <= SmokerValidation.rangeMax) {
            return Self.invalid("preferences.defaultSmokerRange: The Smoker Range must be above 0 and at most 200 °F")
        }
        let created = user == nil
        // The stub's fixed user decodes from a literal, so it never fails.
        // swiftlint:disable:next force_try
        var saved = user ?? (try! StubAPI.user(name: name))
        saved.name = name
        saved.email = email
        if let range {
            saved.preferences.defaultSmokerRange = range
            await onDefaultSmokerRange(range)
        }
        user = saved
        return created ? .created(.init(body: .json(saved))) : .ok(.init(body: .json(saved)))
    }

    private static func invalid(_ message: String) -> Operations.PutUserProfile.Output {
        .badRequest(.init(body: .json(.init(error: .validationError, message: message, requestId: StubDevices.requestID))))
    }

    private static func number(_ value: (any Sendable)?) -> Double? {
        switch value {
        case let double as Double: double
        case let int as Int: Double(int)
        default: nil
        }
    }
}
