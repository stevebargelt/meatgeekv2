import Foundation
public import MeatGeekAPI

/// A Milestone as the start and edit forms hold it (#357): every field as
/// typed. `id` is the client's, kept across edits so the server keeps the
/// Milestone's state when its temperature stays the same.
public struct MilestoneDraft: Equatable, Sendable, Identifiable {
    public let id: String
    public var temperature: String
    public var action: String
    public var smokerTarget: String

    public init(id: String, temperature: String = "", action: String = "", smokerTarget: String = "") {
        self.id = id
        self.temperature = temperature
        self.action = action
        self.smokerTarget = smokerTarget
    }
}

/// A Cut as the forms hold it: one per Food Port, with its Milestones.
public struct CutDraft: Equatable, Sendable, Identifiable {
    public let id: String
    public var name: String
    public var meatType: String
    public var weight: String
    public var foodPort: Components.Schemas.FoodPort
    public var milestones: [MilestoneDraft]

    public init(
        id: String, name: String = "", meatType: String = "", weight: String = "",
        foodPort: Components.Schemas.FoodPort, milestones: [MilestoneDraft] = []
    ) {
        self.id = id
        self.name = name
        self.meatType = meatType
        self.weight = weight
        self.foodPort = foodPort
        self.milestones = milestones
    }
}

/// One Milestone's messages; nil where the field is fine.
public struct MilestoneFieldErrors: Equatable, Sendable {
    public var temperature: String?
    public var action: String?
    public var smokerTarget: String?

    public init(temperature: String? = nil, action: String? = nil, smokerTarget: String? = nil) {
        self.temperature = temperature
        self.action = action
        self.smokerTarget = smokerTarget
    }

    public var isEmpty: Bool { self == MilestoneFieldErrors() }
}

/// One Cut's messages, and its Milestones' by Milestone id (only those with one).
public struct CutFieldErrors: Equatable, Sendable {
    public var name: String?
    public var meatType: String?
    public var weight: String?
    public var foodPort: String?
    public var milestones: [String: MilestoneFieldErrors]

    public init(
        name: String? = nil, meatType: String? = nil, weight: String? = nil, foodPort: String? = nil,
        milestones: [String: MilestoneFieldErrors] = [:]
    ) {
        self.name = name
        self.meatType = meatType
        self.weight = weight
        self.foodPort = foodPort
        self.milestones = milestones
    }

    public var isEmpty: Bool { self == CutFieldErrors() }
}

/// Client-side checks of Cuts and Milestones that mirror the API's
/// `CutInput` and `MilestoneInput` (libs/api-specs/spec/components/schemas/cook.yaml).
public enum CutValidation {
    public static let weightMessage = "Weight must be a number greater than 0 and at most 1000."
    public static let foodPortMessage = "Another Cut is on this Food Port."
    public static let temperatureMessage = "Temperature must be a number."
    public static let actionMessage = "Action is required."

    /// Each Cut's messages by Cut id; only Cuts with a message are in it.
    public static func validate(_ cuts: [CutDraft]) -> [String: CutFieldErrors] {
        var ports: [Components.Schemas.FoodPort: Int] = [:]
        for cut in cuts { ports[cut.foodPort, default: 0] += 1 }
        var result: [String: CutFieldErrors] = [:]
        for cut in cuts {
            var errors = CutFieldErrors(
                name: DeviceValidation.label("Name", cut.name),
                meatType: DeviceValidation.label("Meat", cut.meatType),
                weight: weightError(cut.weight),
                foodPort: (ports[cut.foodPort] ?? 0) > 1 ? foodPortMessage : nil
            )
            for milestone in cut.milestones {
                let milestoneErrors = validate(milestone)
                if !milestoneErrors.isEmpty { errors.milestones[milestone.id] = milestoneErrors }
            }
            if !errors.isEmpty { result[cut.id] = errors }
        }
        return result
    }

    static func validate(_ milestone: MilestoneDraft) -> MilestoneFieldErrors {
        let temperature: String? = switch CookValidation.parse(milestone.temperature) {
        case .number: nil
        case .blank, .invalid: temperatureMessage
        }
        return MilestoneFieldErrors(
            temperature: temperature,
            action: DeviceValidation.trimmed(milestone.action).isEmpty ? actionMessage : nil,
            smokerTarget: CookValidation.validateSmokerTarget(milestone.smokerTarget)
        )
    }

    static func weightError(_ value: String) -> String? {
        switch CookValidation.parse(value) {
        case .blank: nil
        case .invalid: weightMessage
        case .number(let weight): weight <= 0 || weight > 1000 ? weightMessage : nil
        }
    }

    /// Valid drafts as the request's `CutInput`s: names trimmed, blank
    /// optional numbers left out.
    public static func inputs(_ cuts: [CutDraft]) -> [Components.Schemas.CutInput] {
        cuts.map { cut in
            Components.Schemas.CutInput(
                id: cut.id,
                name: DeviceValidation.trimmed(cut.name),
                meatType: DeviceValidation.trimmed(cut.meatType),
                weight: number(cut.weight),
                foodPort: cut.foodPort,
                milestones: cut.milestones.map { milestone in
                    Components.Schemas.MilestoneInput(
                        id: milestone.id,
                        temperature: number(milestone.temperature) ?? 0,
                        action: DeviceValidation.trimmed(milestone.action),
                        smokerTarget: number(milestone.smokerTarget)
                    )
                }
            )
        }
    }

    /// A cook's Cuts as drafts, to edit.
    public static func drafts(_ cuts: [Components.Schemas.Cut]?) -> [CutDraft] {
        (cuts ?? []).sorted { $0.foodPort.rawValue < $1.foodPort.rawValue }.map { cut in
            CutDraft(
                id: cut.id,
                name: cut.name,
                meatType: cut.meatType,
                weight: cut.weight.map(CookText.number) ?? "",
                foodPort: cut.foodPort,
                milestones: cut.milestones.map { milestone in
                    MilestoneDraft(
                        id: milestone.id,
                        temperature: CookText.number(milestone.temperature),
                        action: milestone.action,
                        smokerTarget: milestone.smokerTarget.map(CookText.number) ?? ""
                    )
                }
            )
        }
    }

    private static func number(_ value: String) -> Double? {
        if case .number(let number) = CookValidation.parse(value) { return number }
        return nil
    }
}

extension [CutDraft] {
    /// The Food Ports no Cut is on, in order.
    public var freePorts: [Components.Schemas.FoodPort] {
        let used = Set(map(\.foodPort))
        return Components.Schemas.FoodPort.allCases.filter { !used.contains($0) }
    }

    /// A Cut can be added while a Food Port is free.
    public var canAddCut: Bool { !freePorts.isEmpty }

    /// Adds an empty Cut on the first free Food Port, with one empty
    /// Milestone; nothing when every port has a Cut.
    public mutating func addCut(makeID: () -> String = CutDrafts.newID) {
        guard let port = freePorts.first else { return }
        append(CutDraft(id: makeID(), foodPort: port, milestones: [MilestoneDraft(id: makeID())]))
    }

    public mutating func removeCut(_ id: String) {
        removeAll { $0.id == id }
    }

    public mutating func addMilestone(to cutID: String, makeID: () -> String = CutDrafts.newID) {
        guard let index = firstIndex(where: { $0.id == cutID }) else { return }
        self[index].milestones.append(MilestoneDraft(id: makeID()))
    }

    public mutating func removeMilestone(_ id: String, from cutID: String) {
        guard let index = firstIndex(where: { $0.id == cutID }) else { return }
        self[index].milestones.removeAll { $0.id == id }
    }
}

public enum CutDrafts {
    /// A new client id for a Cut or Milestone.
    public static func newID() -> String { UUID().uuidString.lowercased() }
}

/// How Cuts and Milestones read on screen.
public enum CutText {
    /// "Food Port 2".
    public static func port(_ port: Components.Schemas.FoodPort) -> String {
        "Food Port \(port.rawValue)"
    }

    /// "Pending", "Reached", "Acknowledged".
    public static func state(_ state: Components.Schemas.MilestoneState) -> String {
        state.rawValue.prefix(1).uppercased() + state.rawValue.dropFirst()
    }

    /// "165 °F · Wrap", with "· smoker 275 °F" when it carries a Smoker Target.
    public static func milestone(_ milestone: Components.Schemas.Milestone) -> String {
        var text = "\(CookText.temperature(milestone.temperature)) · \(milestone.action)"
        if let target = milestone.smokerTarget { text += " · smoker \(CookText.temperature(target))" }
        return text
    }

    /// "Brisket · brisket · 12 lb".
    public static func cut(_ cut: Components.Schemas.Cut) -> String {
        var parts = [cut.name, cut.meatType]
        if let weight = cut.weight { parts.append("\(CookText.number(weight)) lb") }
        return parts.joined(separator: " · ")
    }
}
