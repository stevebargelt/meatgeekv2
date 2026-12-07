import MeatGeekAPI
import MeatGeekKit
import SwiftUI

/// A screen a tab's navigation stack can push.
enum Route: Hashable {
    case device(String)
    case cook(String)
}

extension View {
    /// The screens either tab can push: a device's detail and a cook's detail.
    func routes(devices: DevicesModel, cooks: CooksModel, path: Binding<[Route]>) -> some View {
        navigationDestination(for: Route.self) { route in
            switch route {
            case .device(let id):
                DeviceDetailView(model: devices, cooks: cooks, deviceID: id, path: path)
            case .cook(let id):
                CookDetailView(model: CookDetailModel(cookID: id, cooks: cooks))
            }
        }
    }
}

/// The Cooks tab: newest first, "Load more", device and status filters,
/// pull to refresh, and Start a cook (#572) on a device picked in the form.
/// Tapping a cook opens its detail.
struct CooksView: View {
    let model: CooksModel
    let profile: ProfileModel
    let session: SessionModel
    /// The tab's navigation stack. Held by `SignedInView`, so a tapped alert
    /// or lock-screen activity can open its cook here.
    @Binding var path: [Route]
    @State private var starting: StartCookModel?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let note = model.startChoice.note {
                    Text(note)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier(AccessibilityID.cooksStartNote)
                }
                content
            }
            .navigationTitle("Cooks")
            .routes(devices: model.devices, cooks: model, path: $path)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    AccountMenu(profile: profile, session: session)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    CookFilterMenu(model: model)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Start a cook", systemImage: "plus") { starting = model.startCook() }
                        .disabled(!model.startChoice.canStart)
                        .accessibilityIdentifier(AccessibilityID.cooksStartCook)
                }
            }
            .sheet(item: $starting) { form in
                StartCookView(model: form) { cookID in
                    starting = nil
                    path.append(.cook(cookID))
                }
            }
            .refreshable { await model.refresh() }
            .task { await model.start() }
            // For the device names and the filter's choices.
            .task { await model.devices.start() }
        }
    }

    @ViewBuilder
    private var content: some View {
        if model.isFiltered {
            Section {
                HStack {
                    Text(filterSummary)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier(AccessibilityID.cooksFilterSummary)
                    Spacer()
                    Button("Clear") { Task { await model.clearFilters() } }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier(AccessibilityID.cooksClearFilters)
                }
            }
        }
        switch model.list {
        case .loading:
            ProgressView("Loading cooks…")
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier(AccessibilityID.cooksLoading)
        case .failed(let problem):
            VStack(alignment: .leading, spacing: 12) {
                ProblemText(problem: problem)
                    .accessibilityIdentifier(AccessibilityID.cooksError)
                Button("Try again") { Task { await model.refresh() } }
            }
        case .loaded(let cooks, _, _) where cooks.isEmpty:
            Text(model.emptyText)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier(AccessibilityID.cooksEmpty)
        case .loaded(let cooks, _, let hasMore):
            Section {
                ForEach(cooks) { cook in
                    NavigationLink(value: Route.cook(cook.id)) {
                        CookRow(cook: cook, deviceName: model.deviceName(for: cook.deviceId))
                    }
                    .accessibilityIdentifier(AccessibilityID.cookRow(cook.id))
                }
            }
            if model.moreProblem != nil || hasMore {
                Section {
                    if let problem = model.moreProblem {
                        ProblemText(problem: problem)
                            .accessibilityIdentifier(AccessibilityID.cooksMoreProblem)
                    }
                    if hasMore {
                        Button(model.loadingMore ? "Loading…" : "Load more") {
                            Task { await model.loadMore() }
                        }
                        .disabled(model.loadingMore)
                        .frame(maxWidth: .infinity)
                        .accessibilityIdentifier(AccessibilityID.cooksLoadMore)
                    }
                }
            }
        }
    }

    private var filterSummary: String {
        var parts: [String] = []
        if let deviceID = model.deviceFilter { parts.append(model.deviceName(for: deviceID)) }
        if let status = model.statusFilter { parts.append(CookText.status(status)) }
        return "Showing: " + parts.joined(separator: " · ")
    }
}

/// The device and status filters, in a toolbar menu.
struct CookFilterMenu: View {
    let model: CooksModel

    var body: some View {
        Menu {
            Picker("Device", selection: Binding(
                get: { model.deviceFilter },
                set: { deviceID in Task { await model.setDeviceFilter(deviceID) } }
            )) {
                Text("All devices").tag(String?.none)
                ForEach(model.deviceOptions) { option in
                    Text(option.name).tag(Optional(option.id))
                }
            }
            .pickerStyle(.menu)
            Picker("Status", selection: Binding(
                get: { model.statusFilter },
                set: { status in Task { await model.setStatusFilter(status) } }
            )) {
                Text("All").tag(Components.Schemas.CookStatus?.none)
                ForEach(CooksModel.statusFilters, id: \.self) { status in
                    Text(CookText.status(status)).tag(Optional(status))
                }
            }
            .pickerStyle(.menu)
        } label: {
            Label(
                "Filter",
                systemImage: model.isFiltered
                    ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle"
            )
        }
        .accessibilityIdentifier(AccessibilityID.cooksFilter)
    }
}

/// One cook: name, device, status and start time.
struct CookRow: View {
    let cook: Cook
    let deviceName: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(cook.name)
                .font(.headline)
                .accessibilityIdentifier(AccessibilityID.cookName(cook.id))
            Text(deviceName)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            HStack(spacing: 6) {
                Text(CookText.status(cook.status))
                    .foregroundStyle(cook.status == .active ? .green : .secondary)
                    .accessibilityIdentifier(AccessibilityID.cookStatus(cook.id))
                Text("·").foregroundStyle(.secondary)
                Text(CookText.dateTime(cook.startTime))
                    .foregroundStyle(.secondary)
            }
            .font(.subheadline)
        }
        .padding(.vertical, 2)
    }
}

/// One cook: the live readings while it is active, its chart, its fields,
/// and Stop while it is active.
struct CookDetailView: View {
    @State var model: CookDetailModel
    @State private var confirmingStop = false
    @State private var editingTargets: EditTargetsModel?
    @State private var editingSmoker: EditSmokerModel?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch model.state {
            case .loading:
                ProgressView("Loading cook…")
                    .accessibilityIdentifier(AccessibilityID.cookDetailLoading)
            case .notFound:
                ContentUnavailableView {
                    Label(CookDetailModel.notFoundMessage, systemImage: "questionmark.circle")
                        .accessibilityIdentifier(AccessibilityID.cookDetailNotFound)
                } description: {
                    Text("Go back to your cooks.")
                }
            case .failed(let problem):
                VStack(spacing: 12) {
                    ProblemText(problem: problem)
                        .accessibilityIdentifier(AccessibilityID.cookDetailError)
                    Button("Try again") { Task { await model.reload() } }
                }
                .padding()
            case .loaded(let cook):
                fields(cook)
            }
        }
        .navigationTitle(model.cook?.name ?? "Cook")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let live = model.live, let controls = live.testControls {
                ToolbarItem(placement: .topBarTrailing) {
                    LiveTestMenu(controls: controls, cookID: live.cookID)
                }
            }
        }
        .task { await model.start() }
        // The live panel connects while this screen shows and the app is in
        // the foreground; a trip to the background closes it.
        .onAppear { model.appear() }
        .onDisappear { model.disappear() }
        .onChange(of: scenePhase, initial: true) { _, phase in model.setScenePhase(AppScenePhase(phase)) }
        .confirmationDialog(
            CookDetailModel.stopConfirmTitle(name: model.cook?.name ?? "this cook"),
            isPresented: $confirmingStop,
            titleVisibility: .visible
        ) {
            Button("Yes, stop cook", role: .destructive) {
                Task { await model.stop() }
            }
            .accessibilityIdentifier(AccessibilityID.confirmStop)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(CookDetailModel.stopConfirmMessage)
        }
        .sheet(item: $editingTargets) { edit in
            EditTargetsView(model: edit)
        }
        .sheet(item: $editingSmoker) { edit in
            EditSmokerView(model: edit)
        }
    }

    private func fields(_ cook: Cook) -> some View {
        List {
            // The live readings first: while a cook runs they are what the
            // screen is for.
            // An open Alarm above everything (#296): it needs the Owner now.
            AlarmsSection(model: model, cook: cook)

            if cook.status == .active, let live = model.live {
                LivePanelView(model: live)
            }

            if cook.status == .active, model.alertsOff {
                AlertsOffSection()
            }

            // Then the whole cook as a chart, active or ended.
            if let chart = model.chart {
                CookChartSection(model: chart)
            }

            Section {
                LabeledContent("Status") {
                    Text(CookText.status(cook.status))
                        .accessibilityIdentifier(AccessibilityID.cookDetailStatus)
                }
                LabeledContent("Device", value: model.deviceName(for: cook))
                LabeledContent("Started", value: CookText.dateTime(cook.startTime))
                if let end = cook.endTime {
                    LabeledContent("Ended") {
                        Text(CookText.dateTime(end))
                            .accessibilityIdentifier(AccessibilityID.cookDetailEnded)
                    }
                } else if cook.status == .active {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        LabeledContent("Elapsed", value: model.elapsedText(for: cook))
                    }
                }
                LabeledContent("Smoker target") {
                    Text(model.smokerTarget(of: cook) ?? "—")
                        .accessibilityIdentifier(AccessibilityID.cookDetailSmokerTarget)
                }
                if let range = SmokerText.range(cook, unit: model.unit(of: cook)) {
                    LabeledContent("Smoker range") {
                        Text(range)
                            .accessibilityIdentifier(AccessibilityID.cookDetailSmokerRange)
                    }
                }
                if let ready = SmokerText.ready(cook, unit: model.unit(of: cook)) {
                    LabeledContent("Smoker ready") {
                        Text(ready)
                            .accessibilityIdentifier(AccessibilityID.cookDetailSmokerReady)
                    }
                }
                LabeledContent("Notes", value: cook.notes ?? "—")
            }

            CutsSection(model: model, cook: cook)

            if cook.status == .active {
                Section {
                    Button("Change smoker", systemImage: "flame") {
                        editingSmoker = model.editSmoker()
                    }
                    .accessibilityIdentifier(AccessibilityID.cookDetailEditSmoker)
                    Button("Edit targets", systemImage: "target") {
                        editingTargets = model.editTargets()
                    }
                    .accessibilityIdentifier(AccessibilityID.cookDetailEditTargets)
                }
                stopSection
            }
        }
        .refreshable { await model.reload() }
    }

    @ViewBuilder
    private var stopSection: some View {
        Section {
            switch model.stopState {
            case .twinFailed(let problem):
                Text(CookDetailModel.stopTwinFailedMessage)
                ProblemText(problem: problem)
                    .accessibilityIdentifier(AccessibilityID.cookDetailStopProblem)
                Button("Retry") { Task { await model.stop() } }
            case .failed(let problem):
                ProblemText(problem: problem)
                    .accessibilityIdentifier(AccessibilityID.cookDetailStopProblem)
                stopButton
            case .idle, .stopping:
                stopButton
            }
        }
    }

    private var stopButton: some View {
        Button(model.stopState == .stopping ? "Stopping…" : "Stop cook", systemImage: "stop.circle", role: .destructive) {
            confirmingStop = true
        }
        .disabled(model.stopState == .stopping)
        .accessibilityIdentifier(AccessibilityID.cookDetailStop)
    }
}

/// Notification permission was declined: no alerts until it is turned on
/// in the app's page in Settings.
struct AlertsOffSection: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            Label(NotificationsModel.alertsOffMessage, systemImage: "bell.slash")
                .accessibilityIdentifier(AccessibilityID.cookDetailAlertsOff)
            Button("Open Settings", systemImage: "gear") {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            }
            .accessibilityIdentifier(AccessibilityID.cookDetailOpenSettings)
        }
    }
}

/// A running cook's Smoker Target and its Cuts and Milestones, as on the
/// start form. A sheet; Save closes it once the cook screen shows the saved
/// cook.
struct EditTargetsView: View {
    @State var model: EditTargetsModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Smoker target", text: $model.smokerTarget)
                        .keyboardType(.decimalPad)
                        .accessibilityIdentifier(AccessibilityID.editTarget("grill"))
                    FieldError(message: model.fieldError)
                } header: {
                    Text("Smoker target (°F, optional)")
                } footer: {
                    Text("Leave it blank to clear it. A changed target can notify again.")
                }
                CutsEditor(cuts: $model.cuts, errors: model.cutErrors, form: "editTargets")
                if let problem = model.problem {
                    Section {
                        ProblemText(problem: problem)
                            .accessibilityIdentifier(AccessibilityID.editTargetsProblem)
                    }
                }
            }
            .navigationTitle("Edit targets")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.saving ? "Saving…" : "Save") {
                        Task {
                            if await model.save() != nil { dismiss() }
                        }
                    }
                    .disabled(model.saving)
                    .accessibilityIdentifier(AccessibilityID.editTargetsSave)
                }
            }
            .interactiveDismissDisabled(model.saving)
        }
    }
}

/// A running cook's Smoker Target and Smoker Range (#371). A sheet; Save
/// closes it once the cook screen shows the saved cook.
struct EditSmokerView: View {
    @State var model: EditSmokerModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Smoker target", text: $model.smokerTarget)
                        .keyboardType(.decimalPad)
                        .accessibilityIdentifier(AccessibilityID.editSmokerTarget)
                    FieldError(message: model.targetError)
                } header: {
                    Text("Smoker target (\(LiveText.symbol(model.unit)))")
                } footer: {
                    Text("A new target makes Smoker Ready notify again.")
                }
                Section {
                    TextField("Smoker range", text: $model.smokerRange)
                        .keyboardType(.decimalPad)
                        .accessibilityIdentifier(AccessibilityID.editSmokerRange)
                    FieldError(message: model.rangeError)
                } header: {
                    Text("Smoker range (± \(LiveText.symbol(model.unit)))")
                } footer: {
                    Text("The smoker is ready when it reads within this much of the target.")
                }
                if let problem = model.problem {
                    Section {
                        ProblemText(problem: problem)
                            .accessibilityIdentifier(AccessibilityID.editSmokerProblem)
                    }
                }
            }
            .navigationTitle("Change smoker")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.saving ? "Saving…" : "Save") {
                        Task {
                            if await model.save() != nil { dismiss() }
                        }
                    }
                    .disabled(model.saving)
                    .accessibilityIdentifier(AccessibilityID.editSmokerSave)
                }
            }
            .interactiveDismissDisabled(model.saving)
        }
    }
}

/// Start a cook: on a Device row's device, or (from the Cooks tab, #572) on
/// the device picked first. A sheet; `onOpen` closes it and opens a cook:
/// the new one, or the device's active cook after a 409.
struct StartCookView: View {
    @State var model: StartCookModel
    let onOpen: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                if model.picksDevice {
                    Section {
                        Picker("Device", selection: Binding(
                            get: { model.deviceID },
                            set: { if let id = $0 { model.choose(deviceID: id) } }
                        )) {
                            if model.deviceID == nil {
                                Text("Choose…").tag(String?.none)
                            }
                            ForEach(model.choices) { device in
                                Text(StartCookModel.choiceLabel(device)).tag(Optional(device.id))
                            }
                        }
                        .disabled(!model.canChooseDevice)
                        .accessibilityIdentifier(AccessibilityID.startDevice)
                        FieldError(message: model.fieldErrors.device)
                    } footer: {
                        Text("An offline device picks the cook up when it reconnects.")
                    }
                }
                Section {
                    TextField("Name", text: $model.input.name)
                        .accessibilityIdentifier(AccessibilityID.startName)
                    FieldError(message: model.fieldErrors.name)
                } header: {
                    if !model.picksDevice, let name = model.deviceName {
                        Text("On \(name)")
                    }
                }
                Section("Smoker target (°F, optional)") {
                    TextField("Smoker target", text: $model.input.smokerTarget)
                        .keyboardType(.decimalPad)
                        .accessibilityIdentifier(AccessibilityID.startTarget("grill"))
                    FieldError(message: model.fieldErrors.smokerTarget)
                }
                CutsEditor(cuts: $model.input.cuts, errors: model.fieldErrors.cuts, form: "startCook")
                if let outcome = model.outcome {
                    outcomeSection(outcome)
                }
            }
            .navigationTitle("Start a cook")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .accessibilityIdentifier(AccessibilityID.startCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.sending ? "Starting…" : "Start") {
                        Task {
                            if let cook = await model.submit() { onOpen(cook.id) }
                        }
                    }
                    .disabled(model.sending)
                    .accessibilityIdentifier(AccessibilityID.startSubmit)
                }
            }
            .interactiveDismissDisabled(model.sending)
        }
    }

    @ViewBuilder
    private func outcomeSection(_ outcome: StartCookModel.Outcome) -> some View {
        Section {
            switch outcome {
            case .problem(let problem):
                ProblemText(problem: problem)
                    .accessibilityIdentifier(AccessibilityID.startProblem)
            case .alreadyActive(let activeCookID, _):
                Text(StartCookModel.alreadyActiveMessage)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier(AccessibilityID.startProblem)
                Button("Open the active cook") { onOpen(activeCookID) }
                    .accessibilityIdentifier(AccessibilityID.startOpenActive)
            case .twinFailed(let cookID, let problem):
                Text(StartCookModel.twinFailedMessage)
                    .accessibilityIdentifier(AccessibilityID.startProblem)
                ProblemText(problem: problem)
                Button(model.sending ? "Retrying…" : "Retry") {
                    Task {
                        if let cook = await model.retry() { onOpen(cook.id) }
                    }
                }
                .disabled(model.sending)
                Button("Open the cook") { onOpen(cookID) }
                    .accessibilityIdentifier(AccessibilityID.startOpenSaved)
            }
        }
    }
}
