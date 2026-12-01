import MeatGeekAPI
import MeatGeekKit
import SwiftUI

/// The Cuts and their Milestones on the start and edit forms (#357): one
/// section per Cut (name, meat, weight, Food Port, Milestones), then Add cut
/// while a Food Port is free. `form` prefixes the accessibility ids.
struct CutsEditor: View {
    @Binding var cuts: [CutDraft]
    let errors: [String: CutFieldErrors]
    let form: String

    var body: some View {
        ForEach(Array(cuts.enumerated()), id: \.element.id) { index, cut in
            CutEditor(cuts: $cuts, cutID: cut.id, index: index, errors: errors[cut.id] ?? CutFieldErrors(), form: form)
        }
        Section {
            Button("Add cut", systemImage: "plus.circle") { cuts.addCut() }
                .disabled(!cuts.canAddCut)
                .accessibilityIdentifier(AccessibilityID.addCut(form))
        } footer: {
            Text("One Cut per Food Port. A Milestone is a temperature that calls for an action, such as Wrap.")
        }
    }
}

/// One Cut's section.
private struct CutEditor: View {
    @Binding var cuts: [CutDraft]
    let cutID: String
    let index: Int
    let errors: CutFieldErrors
    let form: String

    var body: some View {
        if let position = cuts.firstIndex(where: { $0.id == cutID }) {
            let cut = $cuts[position]
            Section {
                TextField("Name, such as Brisket", text: cut.name)
                    .accessibilityIdentifier(AccessibilityID.cutField(form, index, "name"))
                FieldError(message: errors.name)
                TextField("Meat, such as brisket", text: cut.meatType)
                    .accessibilityIdentifier(AccessibilityID.cutField(form, index, "meat"))
                FieldError(message: errors.meatType)
                TextField("Weight (lb, optional)", text: cut.weight)
                    .keyboardType(.decimalPad)
                    .accessibilityIdentifier(AccessibilityID.cutField(form, index, "weight"))
                FieldError(message: errors.weight)
                Picker("Food Port", selection: cut.foodPort) {
                    ForEach(Components.Schemas.FoodPort.allCases, id: \.self) { port in
                        Text(CutText.port(port)).tag(port)
                    }
                }
                .accessibilityIdentifier(AccessibilityID.cutField(form, index, "port"))
                FieldError(message: errors.foodPort)
                ForEach(Array(cut.wrappedValue.milestones.enumerated()), id: \.element.id) { number, milestone in
                    MilestoneEditor(
                        cuts: $cuts, cutID: cutID, milestoneID: milestone.id, cutIndex: index, index: number,
                        errors: errors.milestones[milestone.id] ?? MilestoneFieldErrors(), form: form
                    )
                }
                Button("Add milestone", systemImage: "plus") { cuts.addMilestone(to: cutID) }
                    .accessibilityIdentifier(AccessibilityID.cutField(form, index, "addMilestone"))
                Button("Remove cut", systemImage: "trash", role: .destructive) { cuts.removeCut(cutID) }
                    .accessibilityIdentifier(AccessibilityID.cutField(form, index, "remove"))
            } header: {
                Text("Cut \(index + 1)")
            }
        }
    }
}

/// One Milestone's fields: temperature, action and an optional Smoker Target.
private struct MilestoneEditor: View {
    @Binding var cuts: [CutDraft]
    let cutID: String
    let milestoneID: String
    let cutIndex: Int
    let index: Int
    let errors: MilestoneFieldErrors
    let form: String

    var body: some View {
        if let cutPosition = cuts.firstIndex(where: { $0.id == cutID }),
           let position = cuts[cutPosition].milestones.firstIndex(where: { $0.id == milestoneID }) {
            let milestone = $cuts[cutPosition].milestones[position]
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Milestone \(index + 1)").font(.subheadline.weight(.semibold))
                    Spacer()
                    Button("Remove", role: .destructive) { cuts.removeMilestone(milestoneID, from: cutID) }
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier(AccessibilityID.milestoneField(form, cutIndex, index, "remove"))
                }
                TextField("Temperature (°F)", text: milestone.temperature)
                    .keyboardType(.decimalPad)
                    .accessibilityIdentifier(AccessibilityID.milestoneField(form, cutIndex, index, "temperature"))
                FieldError(message: errors.temperature)
                TextField("Action, such as Wrap", text: milestone.action)
                    .accessibilityIdentifier(AccessibilityID.milestoneField(form, cutIndex, index, "action"))
                FieldError(message: errors.action)
                TextField("Smoker target on acknowledge (°F, optional)", text: milestone.smokerTarget)
                    .keyboardType(.decimalPad)
                    .accessibilityIdentifier(AccessibilityID.milestoneField(form, cutIndex, index, "smoker"))
                FieldError(message: errors.smokerTarget)
            }
            .padding(.vertical, 4)
        }
    }
}

/// The cook screen's Cuts: each with its Milestones and their states, and
/// Acknowledge on a reached one while the cook runs.
struct CutsSection: View {
    let model: CookDetailModel
    let cook: Cook

    var body: some View {
        let cuts = model.cuts(of: cook)
        if !cuts.isEmpty {
            Section("Cuts") {
                ForEach(cuts, id: \.id) { cut in
                    VStack(alignment: .leading, spacing: 6) {
                        Text("\(CutText.port(cut.foodPort)): \(CutText.cut(cut))")
                            .font(.headline)
                            .accessibilityIdentifier(AccessibilityID.cookDetailCut(cut.foodPort.rawValue))
                        if cut.milestones.isEmpty {
                            Text("No milestones").foregroundStyle(.secondary)
                        }
                        ForEach(cut.milestones, id: \.id) { milestone in
                            milestoneRow(milestone)
                        }
                    }
                    .padding(.vertical, 2)
                }
                if let problem = model.acknowledgeProblem {
                    ProblemText(problem: problem)
                        .accessibilityIdentifier(AccessibilityID.cookDetailAcknowledgeProblem)
                }
            }
        }
    }

    private func milestoneRow(_ milestone: Components.Schemas.Milestone) -> some View {
        HStack {
            Text(CutText.milestone(milestone))
                .accessibilityIdentifier(AccessibilityID.cookDetailMilestone(milestone.id))
            Spacer()
            if model.canAcknowledge(milestone) {
                Button(model.acknowledging.contains(milestone.id) ? "Acknowledging…" : "Acknowledge") {
                    Task { await model.acknowledge(milestoneID: milestone.id) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.acknowledging.contains(milestone.id))
                .accessibilityIdentifier(AccessibilityID.cookDetailAcknowledge(milestone.id))
            }
            Text(CutText.state(milestone.state))
                .font(.subheadline)
                .foregroundStyle(milestone.state == .reached ? .orange : .secondary)
                .accessibilityIdentifier(AccessibilityID.cookDetailMilestoneState(milestone.id))
        }
    }
}

/// The cook screen's open Alarms (#296), prominent at the top while the cook
/// runs, each with Acknowledge until acknowledged. An acknowledged Alarm stays
/// until it clears.
struct AlarmsSection: View {
    let model: CookDetailModel
    let cook: Cook

    var body: some View {
        let alarms = model.openAlarms(of: cook)
        if !alarms.isEmpty {
            Section {
                ForEach(alarms, id: \.id) { alarm in
                    VStack(alignment: .leading, spacing: 6) {
                        Label(AlarmText.title(alarm, cook: cook, unit: model.unit(of: cook)), systemImage: "exclamationmark.triangle.fill")
                            .font(.headline)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier(AccessibilityID.cookDetailAlarm(alarm.id))
                        if alarm.acknowledgedAt != nil {
                            Text("Acknowledged").foregroundStyle(.secondary)
                        } else {
                            Button(model.acknowledgingAlarms.contains(alarm.id) ? "Acknowledging…" : "Acknowledge") {
                                Task { await model.acknowledge(alarmID: alarm.id) }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.red)
                            .disabled(model.acknowledgingAlarms.contains(alarm.id))
                            .accessibilityIdentifier(AccessibilityID.cookDetailAcknowledgeAlarm(alarm.id))
                        }
                    }
                    .padding(.vertical, 4)
                }
                if let problem = model.acknowledgeAlarmProblem {
                    ProblemText(problem: problem)
                        .accessibilityIdentifier(AccessibilityID.cookDetailAcknowledgeAlarmProblem)
                }
            } header: {
                Text("Alarm")
            }
        }
    }
}
