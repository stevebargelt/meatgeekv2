import Foundation
public import MeatGeekAPI
import Observation

/// Starting a cook on one device: a name, a Smoker Target and the Cuts with
/// their Milestones (#357), checked before `POST /cooks`.
///
/// Two entry points share it: a Device row's Start cook, with that device
/// fixed (`init(device:cooks:)`), and the Cooks tab's Start a cook (#572),
/// with a picker of the free devices (`init(choosingFrom:cooks:)`,
/// `CooksModel.startCook()`).
///
/// The cook id is made once, with the model (one start intent), and sent on
/// every submit and retry of it: it is the API's idempotency key. A new form
/// is a new model and a new id. Choosing another device after the API
/// refused a request is a new intent too, so it gets a new id: the API would
/// replay the first device's answer for the old one. After an answer that
/// may mean the cook exists, the device cannot change (`canChooseDevice`).
@MainActor
@Observable
public final class StartCookModel {
    /// Why the cook did not start.
    public enum Outcome: Equatable, Sendable {
        case problem(APIProblem)
        /// 409 COOK_ALREADY_ACTIVE: the device's active cook, to open.
        case alreadyActive(activeCookID: String, problem: APIProblem)
        /// 503 DEVICE_TWIN_UPDATE_FAILED: the cook was saved, the device was
        /// not told. Retry resends the same request.
        case twinFailed(cookID: String, problem: APIProblem)
    }

    public nonisolated static let alreadyActiveMessage = "This device already has an active cook."
    public nonisolated static let twinFailedMessage =
        "The cook was saved, but the device was not told about it. Retry to tell the device."
    public nonisolated static let noAnswerMessage =
        "Starting the cook got no answer. It may have started: tap Start again to check, which cannot start it twice."

    /// #656: `noAnswerMessage`, then the step each attempt was stuck in
    /// (`Resend.noAnswerMessage(_:waitedFor:)`).
    public nonisolated static func noAnswerMessage(waitedFor waits: [RequestWait?]) -> String {
        Resend.noAnswerMessage(noAnswerMessage, waitedFor: waits)
    }

    /// #480: how long one attempt (the access token, then `POST /cooks`) may
    /// take before it is given up and the same request sent again
    /// (`Resend.attemptTimeout`).
    public nonisolated static let attemptTimeout = Resend.attemptTimeout
    /// Attempts per tap, each with the same id, so a resend after one that
    /// did reach the API replays that cook (200) instead of starting another.
    /// Start ends within `attemptTimeout * attempts`.
    public nonisolated static let attempts = Resend.attempts

    public nonisolated static let chooseDeviceMessage = "Choose a device."

    /// The picker's line for a device: its name, and " · Offline" when the
    /// hub reports it disconnected. An Offline device can still be chosen:
    /// it picks the cook up when it reconnects.
    public nonisolated static func choiceLabel(_ device: Device) -> String {
        device.connection?.state == .disconnected ? "\(device.name) · \(ConnectionText.offline)" : device.name
    }

    /// The devices the form can start on: the picker's choices, or the one
    /// fixed device.
    public let choices: [Device]
    /// Whether the form shows a device picker (the Cooks tab), rather than
    /// starting on a fixed device (a Device row).
    public let picksDevice: Bool
    /// The device the cook starts on; nil until one is chosen.
    public private(set) var deviceID: String?
    /// The start intent's id, sent on every submit and retry.
    public private(set) var cookID: String
    public var input = StartCookInput()

    public private(set) var fieldErrors = StartCookFieldErrors()
    public private(set) var outcome: Outcome?
    public private(set) var sending = false

    @ObservationIgnored private let cooks: CooksModel
    @ObservationIgnored private let makeID: () -> String
    /// What `attemptTimeout` is measured with.
    @ObservationIgnored private let sleep: LiveSleep
    /// The body last sent, for Retry after a 503.
    @ObservationIgnored private var sent: Components.Schemas.StartCookRequest?

    /// A Device row's form: `device` fixed, no picker.
    public convenience init(
        device: Device,
        cooks: CooksModel,
        makeID: @escaping () -> String = { UUID().uuidString.lowercased() },
        sleep: @escaping LiveSleep = LiveServices.realSleep
    ) {
        self.init(choices: [device], picksDevice: false, chosen: device.id, cooks: cooks, makeID: makeID, sleep: sleep)
    }

    /// The Cooks tab's form (#572): a picker of `devices`, the free ones.
    /// With exactly one, it is chosen already.
    public convenience init(
        choosingFrom devices: [Device],
        cooks: CooksModel,
        makeID: @escaping () -> String = { UUID().uuidString.lowercased() },
        sleep: @escaping LiveSleep = LiveServices.realSleep
    ) {
        self.init(
            choices: devices, picksDevice: true, chosen: devices.count == 1 ? devices[0].id : nil,
            cooks: cooks, makeID: makeID, sleep: sleep
        )
    }

    private init(
        choices: [Device], picksDevice: Bool, chosen: String?, cooks: CooksModel,
        makeID: @escaping () -> String, sleep: @escaping LiveSleep
    ) {
        self.choices = choices
        self.picksDevice = picksDevice
        self.deviceID = chosen
        self.cookID = makeID()
        self.cooks = cooks
        self.makeID = makeID
        self.sleep = sleep
    }

    /// The chosen device's name; nil until one is chosen.
    public var deviceName: String? {
        choices.first { $0.id == deviceID }?.name
    }

    /// Whether the picker can change the device: on the Cooks tab's form,
    /// not while a start is under way, and, once a request has gone out,
    /// only after the API refused it (a 4xx, such as the 409 for a busy
    /// device), when no cook was made. After a 503, a 5xx, no answer or an
    /// interruption the cook may exist on the chosen device, so the form
    /// stays on it: Retry or Start again replays that cook under the same id
    /// rather than leaving it behind and starting a second one elsewhere.
    public var canChooseDevice: Bool {
        guard picksDevice, !sending else { return false }
        guard sent != nil else { return true }
        switch outcome {
        case .alreadyActive: return true
        case .problem(let problem): return problem.status.map { (400..<500).contains($0) } ?? false
        case .twinFailed, nil: return false
        }
    }

    /// The picker's choice. Nothing changes when `canChooseDevice` is false
    /// or for a device not offered. Once a request has gone out, another
    /// device is a new start intent: a new id, and the last answer (about
    /// the other device) is cleared.
    public func choose(deviceID id: String) {
        guard canChooseDevice, id != deviceID, choices.contains(where: { $0.id == id }) else { return }
        deviceID = id
        fieldErrors.device = nil
        if sent != nil {
            sent = nil
            outcome = nil
            cookID = makeID()
        }
    }

    /// Checks the fields, then starts the cook. Returns it once started
    /// (201, or 200 for a replay), after the lists have it; nil while the
    /// form stays.
    public func submit() async -> Cook? {
        guard !sending else { return nil }
        fieldErrors = CookValidation.validate(input)
        if deviceID == nil { fieldErrors.device = Self.chooseDeviceMessage }
        guard fieldErrors.isEmpty, let deviceID else { return nil }
        return await send(CookValidation.request(id: cookID, deviceID: deviceID, input: input))
    }

    /// After a 503: the same request again, which replays the cook and
    /// retries telling the device.
    public func retry() async -> Cook? {
        guard !sending, case .twinFailed = outcome, let sent else { return nil }
        return await send(sent)
    }

    private func send(_ body: Components.Schemas.StartCookRequest) async -> Cook? {
        sending = true
        defer { sending = false }
        sent = body
        // #251: names this phone, so the server does not start a second
        // activity here for the cook this phone starts itself.
        let phone = cooks.notifications?.registeredTokenID
        let session = cooks.session
        let output: Operations.StartCook.Output
        do {
            // #480: an attempt that has not answered by its deadline is given
            // up (its late answer is dropped) and the same body sent again.
            switch try await Resend.run(sleep: sleep, {
                try await session.perform { api in
                    try await api.startCook(headers: .init(xPushTokenId: phone), body: .json(body))
                }
            }) {
            case .answered(let answered):
                output = answered
            case .noAnswer(let waits):
                outcome = .problem(APIProblem(message: Self.noAnswerMessage(waitedFor: waits)))
                return nil
            }
        } catch is CancellationError {
            // Whoever ran Start went away: no resend, nothing to show.
            // A request URLSession cancelled while Start's caller is
            // still here is no answer, and the cook may exist: say so,
            // as the screen did before #492 (in other words).
            if !Task.isCancelled {
                outcome = .problem(APIProblem(message: SessionModel.interruptedMessage))
            }
            return nil
        } catch SessionError.sessionEnded {
            return nil
        } catch {
            outcome = .problem(APIProblem(error: error))
            return nil
        }
        switch output {
        case .created(let created):
            return started(try? created.body.json)
        case .ok(let ok):
            return started(try? ok.body.json)
        case .unauthorized:
            cooks.session.endSession()
        case .conflict(let response):
            if let body = try? response.body.json {
                outcome = .alreadyActive(activeCookID: body.activeCookId, problem: APIProblem(status: 409, body: body))
            } else {
                outcome = .problem(APIProblem(status: 409, body: nil))
            }
        case .serviceUnavailable(let response):
            if let body = try? response.body.json {
                outcome = .twinFailed(cookID: body.cookId, problem: APIProblem(status: 503, body: body))
            } else {
                outcome = .problem(APIProblem(status: 503, body: nil))
            }
        case .badRequest(let response):
            outcome = .problem(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response):
            outcome = .problem(APIProblem(status: 403, body: try? response.body.json))
        case .unprocessableContent(let response):
            outcome = .problem(APIProblem(status: 422, body: try? response.body.json))
        case .internalServerError(let response):
            outcome = .problem(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, let payload):
            outcome = .problem(APIProblem(status: status, undocumented: payload))
        }
        return nil
    }

    private func started(_ cook: Cook?) -> Cook? {
        guard let cook else {
            outcome = .problem(APIProblem(message: "The cook was started, but the answer could not be read."))
            return nil
        }
        outcome = nil
        cooks.apply(cook)
        return cook
    }
}

/// Changing a running cook's Smoker Target (#240), its Cuts and Milestones
/// (#357) and its Smoker Range (#371, #1068): one sheet, filled from the cook.
/// The Smoker Target and the Smoker Range are typed and checked in the
/// device's unit; the Cuts are checked as the start form checks them. The
/// Smoker Target and the Cuts go to `PUT /cooks/{cookId}/targets`, the Smoker
/// Range to `PUT /cooks/{cookId}/smoker-range`.
/// Each is sent only when it changed, the targets first. A blank Smoker Target
/// clears it. Cuts can be added, removed and moved to another Food Port; the
/// server makes a Milestone pending again when its temperature or its Cut's
/// Food Port changes.
@MainActor
@Observable
public final class EditTargetsModel {
    public nonisolated static let notActiveMessage = "This cook has ended, so its targets can no longer be changed."

    public let cookID: String
    /// The device's unit: the Smoker Target and the Smoker Range are typed,
    /// checked and shown in it, and sent in °F.
    public let unit: TemperatureUnit
    /// The Smoker Target as typed, filled with the cook's in `unit`.
    public var smokerTarget: String
    /// The Cuts as edited, filled with the cook's.
    public var cuts: [CutDraft]
    /// The Smoker Range as typed, ± `unit`, filled with the cook's (else ± 25 °F).
    public var smokerRange: String
    public private(set) var fieldError: String?
    public private(set) var rangeError: String?
    /// Each Cut's messages by Cut id.
    public private(set) var cutErrors: [String: CutFieldErrors] = [:]
    public private(set) var problem: APIProblem?
    public private(set) var saving = false

    /// The cook as last saved: what "changed" is measured against.
    @ObservationIgnored private var cook: Cook
    /// The targets body as last saved; a body equal to it is not sent.
    @ObservationIgnored private var savedTargets: Components.Schemas.UpdateCookTargetsRequest
    /// The Smoker Range as last saved or filled, ± `unit` as shown; a range
    /// shown the same is not sent.
    @ObservationIgnored private var savedRange: Double
    @ObservationIgnored private let session: SessionModel
    @ObservationIgnored private let onSaved: (Cook) -> Void
    @ObservationIgnored private let onNotActive: () async -> Void

    init(
        cook: Cook,
        unit: TemperatureUnit,
        session: SessionModel,
        onSaved: @escaping (Cook) -> Void,
        onNotActive: @escaping () async -> Void
    ) {
        self.cookID = cook.id
        self.unit = unit
        self.cook = cook
        let cuts = CutValidation.drafts(cook.cuts)
        self.smokerTarget = cook.smokerTarget.map { CookText.number(LiveText.displayValue($0, unit: unit)) } ?? ""
        self.cuts = cuts
        self.savedTargets = Components.Schemas.UpdateCookTargetsRequest(
            smokerTarget: cook.smokerTarget,
            cuts: CutValidation.inputs(cuts)
        )
        let range = SmokerText.difference(cook.smokerRange ?? SmokerValidation.defaultRange, unit: unit)
        self.savedRange = range
        self.smokerRange = CookText.number(range)
        self.session = session
        self.onSaved = onSaved
        self.onNotActive = onNotActive
    }

    /// Checks every field, then sends what changed: the targets, then the
    /// Smoker Range. Returns the saved cook (the cook as it was when nothing
    /// changed); nil while the form stays. Targets saved before the range
    /// failed stay saved and shown, and a retry sends only the range.
    public func save() async -> Cook? {
        guard !saving else { return nil }
        let target = SmokerValidation.target(smokerTarget, unit: unit)
        fieldError = nil
        if case .failure(let message) = target { fieldError = message.text }
        cutErrors = CutValidation.validate(cuts)
        let range = SmokerValidation.range(smokerRange, unit: unit)
        rangeError = nil
        if case .failure(let message) = range { rangeError = message.text }
        guard case .success(let typedTarget) = target, cutErrors.isEmpty, case .success(let newRange) = range else { return nil }
        saving = true
        defer { saving = false }
        problem = nil
        let id = cookID
        // Changed means changed as shown: 107.2 °C left as filled is the
        // cook's 225 °F, not 224.96 °F.
        let shown = { (fahrenheit: Double?) in fahrenheit.map { LiveText.displayValue($0, unit: self.unit) } }
        let targets = Components.Schemas.UpdateCookTargetsRequest(
            smokerTarget: shown(typedTarget) == shown(savedTargets.smokerTarget) ? savedTargets.smokerTarget : typedTarget,
            cuts: CutValidation.inputs(cuts)
        )
        if targets != savedTargets {
            guard await send({ api in
                Self.answer(try await api.updateCookTargets(path: .init(cookId: id), body: .json(targets)))
            }) else { return nil }
            savedTargets = targets
        }
        // Changed means changed as shown: ± 13.9 °C left as filled is the
        // cook's ± 25 °F, not ± 25.02 °F; the 25 a cook with no range is
        // filled with is not sent unless it is changed.
        let shownRange = SmokerText.difference(newRange, unit: unit)
        if shownRange != savedRange {
            let body = Components.Schemas.UpdateSmokerRangeRequest(smokerRange: newRange)
            guard await send({ api in
                Self.answer(try await api.updateSmokerRange(path: .init(cookId: id), body: .json(body)))
            }) else { return nil }
            savedRange = shownRange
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
                problem = APIProblem(message: "The change was saved, but the answer could not be read.")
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

    private nonisolated static func answer(_ output: Operations.UpdateCookTargets.Output) -> Answer {
        switch output {
        case .ok(let ok): .saved(try? ok.body.json)
        case .unauthorized: .unauthorized
        case .conflict(let response): .notActive(try? response.body.json)
        case .badRequest(let response): .problem(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response): .problem(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response): .problem(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response): .problem(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, let payload): .problem(APIProblem(status: status, undocumented: payload))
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
        case .undocumented(let status, let payload): .problem(APIProblem(status: status, undocumented: payload))
        }
    }
}

/// A sheet's item: one edit per sheet.
extension EditTargetsModel: Identifiable {}

/// A sheet's item: one start form per sheet.
extension StartCookModel: Identifiable {}

/// One cook: its fields, Stop while it is active, the live panel of an
/// active cook, and the chart. Mirrors apps/web/src/cooks/cook-detail-page.tsx.
@MainActor
@Observable
public final class CookDetailModel {
    public enum State: Equatable, Sendable {
        case loading
        /// 404: no such cook for this user.
        case notFound
        case failed(APIProblem)
        case loaded(Cook)
    }

    public enum StopState: Equatable, Sendable {
        case idle
        case stopping
        /// 503 DEVICE_TWIN_UPDATE_FAILED: the cook is completed, the device
        /// was not told. Stopping again is safe and retries it.
        case twinFailed(APIProblem)
        case failed(APIProblem)
    }

    public nonisolated static let notFoundMessage = "This cook was not found"
    public nonisolated static let stopTwinFailedMessage =
        "The cook was stopped, but the device was not told. Retry to tell the device."

    /// The stop confirmation: "Stop <name>?", then what stopping does.
    public nonisolated static func stopConfirmTitle(name: String) -> String { "Stop \(name)?" }
    public nonisolated static let stopConfirmMessage = "The cook is marked completed and the device is told to stop."
    public nonisolated static let stopNoAnswerMessage =
        "Stopping the cook got no answer. It may have stopped: tap Stop cook again to check, which is safe either way."

    /// #761: `stopNoAnswerMessage`, then the step each attempt was stuck in
    /// (`Resend.noAnswerMessage(_:waitedFor:)`).
    public nonisolated static func stopNoAnswerMessage(waitedFor waits: [RequestWait?]) -> String {
        Resend.noAnswerMessage(stopNoAnswerMessage, waitedFor: waits)
    }

    public let cookID: String
    public private(set) var state: State = .loading
    public private(set) var stopState: StopState = .idle
    /// The Milestones whose Acknowledge is under way.
    public private(set) var acknowledging: Set<String> = []
    /// The Alarms whose Acknowledge is under way (#296).
    public private(set) var acknowledgingAlarms: Set<String> = []
    /// Why the last Milestone Acknowledge failed; nil after one that worked.
    public private(set) var acknowledgeProblem: APIProblem?
    /// Why the last Alarm Acknowledge failed (#296), shown with the Alarms;
    /// nil after one that worked.
    public private(set) var acknowledgeAlarmProblem: APIProblem?
    /// The live temperatures, while the cook is active and the app has live
    /// services (`CooksModel.live`). A `cook_stopped` for this cook ends it
    /// and shows the cook as it stopped.
    public private(set) var live: LivePanelModel?
    /// The cook's chart, once the cook has loaded: shown for active and
    /// ended cooks, reloaded when the cook's status changes and on every
    /// connect of the live panel (#873), with the live panel's pushed
    /// readings appended.
    public private(set) var chart: CookChartModel?

    @ObservationIgnored private let cooks: CooksModel
    /// What `Resend.attemptTimeout` is measured with, for Stop.
    @ObservationIgnored private let sleep: LiveSleep
    @ObservationIgnored private let firstLoad = FirstLoad()
    /// Whether the screen is showing, and the scene phase: passed on to the live
    /// panel, including one made after the cook loads.
    @ObservationIgnored private var visible = false
    @ObservationIgnored private var scenePhase = AppScenePhase.active
    /// A re-read after a pushed reading is under way.
    @ObservationIgnored public private(set) var isReReading = false
    /// A reading arrived during the re-read: read once more after it.
    @ObservationIgnored private var reReadAgain = false
    /// Counts `show(_:)`, so a re-read answered after a newer cook was shown
    /// (a stop, a reload, `cook_stopped`) is dropped.
    @ObservationIgnored private var shown = 0

    public init(cookID: String, cooks: CooksModel, sleep: @escaping LiveSleep = LiveServices.realSleep) {
        self.cookID = cookID
        self.cooks = cooks
        self.sleep = sleep
    }

    /// The first time the screen shows: `GET /cooks/{cookId}`. Later calls
    /// wait for it and read nothing more; `reload()` reads it again. A caller
    /// that goes away does not stop it (`FirstLoad`).
    public func start() async {
        await firstLoad.run { [self] in await read() }
    }

    /// `GET /cooks/{cookId}`. A re-read keeps the cook on screen until it
    /// answers; a cancelled one changes nothing (#492).
    public func reload() async {
        await read()
    }

    /// Returns false when the request was cancelled.
    @discardableResult
    private func read() async -> Bool {
        let id = cookID
        do {
            let output = try await cooks.session.perform { api in try await api.getCook(path: .init(cookId: id)) }
            switch output {
            case .ok(let ok):
                show(try ok.body.json)
            case .notFound:
                state = .notFound
            case .unauthorized:
                cooks.session.endSession()
            case .badRequest(let response):
                state = .failed(APIProblem(status: 400, body: try? response.body.json))
            case .internalServerError(let response):
                state = .failed(APIProblem(status: 500, body: try? response.body.json))
            case .undocumented(let status, let payload):
                state = .failed(APIProblem(status: status, undocumented: payload))
            }
        } catch SessionError.sessionEnded {
            // Signed out; the root screen says why.
        } catch is CancellationError {
            return false
        } catch {
            state = .failed(APIProblem(error: error))
        }
        return true
    }

    /// `POST /cooks/{cookId}/stop`, after the screen has asked. The stopped
    /// cook replaces the shown one, and the lists have it.
    ///
    /// #761: an attempt that has not answered by its deadline is given up
    /// and the same stop sent again (`Resend`), which is safe: stopping a
    /// stopped cook answers 200 with it. When no attempt answers, the stop
    /// fails with `stopNoAnswerMessage(waitedFor:)`, and Stop cook can be
    /// tapped again.
    public func stop() async {
        guard case .loaded(let cook) = state, stopState != .stopping else { return }
        stopState = .stopping
        let id = cook.id
        let session = cooks.session
        let output: Operations.StopCook.Output
        do {
            switch try await Resend.run(sleep: sleep, {
                try await session.perform { api in try await api.stopCook(path: .init(cookId: id)) }
            }) {
            case .answered(let answered):
                output = answered
            case .noAnswer(let waits):
                stopState = .failed(APIProblem(message: Self.stopNoAnswerMessage(waitedFor: waits)))
                return
            }
        } catch SessionError.sessionEnded {
            stopState = .idle
            return
        } catch is CancellationError {
            // Whoever ran Stop went away: no resend, nothing to show. A
            // request URLSession cancelled while Stop's caller is still here
            // is no answer, and the cook may have stopped: say so.
            stopState = Task.isCancelled ? .idle : .failed(APIProblem(message: SessionModel.interruptedMessage))
            return
        } catch {
            stopState = .failed(APIProblem(error: error))
            return
        }
        switch output {
        case .ok(let ok):
            guard let stopped = try? ok.body.json else {
                stopState = .failed(APIProblem(message: "The cook was stopped, but the answer could not be read."))
                return
            }
            show(stopped)
            stopState = .idle
            cooks.apply(stopped)
        case .unauthorized:
            stopState = .idle
            cooks.session.endSession()
        case .serviceUnavailable(let response):
            let body = try? response.body.json
            stopState = body?.error == .deviceTwinUpdateFailed
                ? .twinFailed(APIProblem(status: 503, body: body))
                : .failed(APIProblem(status: 503, body: body))
        case .badRequest(let response):
            stopState = .failed(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response):
            stopState = .failed(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response):
            stopState = .failed(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response):
            stopState = .failed(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, let payload):
            stopState = .failed(APIProblem(status: status, undocumented: payload))
        }
    }

    /// Target editing for a running cook (its Smoker Target, Cuts and
    /// Smoker Range, in its device's unit); nil for an ended one, which
    /// offers none. A save shows the saved cook here, on the live panel and
    /// in the lists. A save refused because the cook ended reads it again.
    public func editTargets() -> EditTargetsModel? {
        guard let cook, cook.status == .active else { return nil }
        return EditTargetsModel(
            cook: cook,
            unit: unit(of: cook),
            session: cooks.session,
            onSaved: { [weak self] saved in self?.targetsSaved(saved) },
            onNotActive: { [weak self] in await self?.reload() }
        )
    }

    /// Acknowledge on the cook screen (#357):
    /// `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge`. The
    /// answered cook (the Milestone acknowledged, its Smoker Target applied)
    /// shows here and in the lists. Refused because the cook ended: read again.
    public func acknowledge(milestoneID: String) async {
        guard isActive, !acknowledging.contains(milestoneID) else { return }
        acknowledging.insert(milestoneID)
        defer { acknowledging.remove(milestoneID) }
        switch await MilestoneAcknowledgement.send(session: cooks.session, cookID: cookID, milestoneID: milestoneID) {
        case .acknowledged(let cook):
            acknowledgeProblem = nil
            show(cook)
            cooks.apply(cook)
        case .notActive(let problem):
            acknowledgeProblem = problem
            await reload()
        case .failed(let problem):
            acknowledgeProblem = problem
        case .sessionEnded:
            break
        }
    }

    /// The cook's open Alarms (#296), shown at the top of the screen while it runs.
    public func openAlarms(of cook: Cook) -> [Components.Schemas.Alarm] {
        guard cook.status == .active else { return [] }
        return (cook.alarms ?? []).filter { $0.clearedAt == nil }
    }

    /// Acknowledge on an open Alarm (#296), as `acknowledge(milestoneID:)`.
    public func acknowledge(alarmID: String) async {
        guard isActive, !acknowledgingAlarms.contains(alarmID) else { return }
        acknowledgingAlarms.insert(alarmID)
        defer { acknowledgingAlarms.remove(alarmID) }
        switch await AlarmAcknowledgement.send(session: cooks.session, cookID: cookID, alarmID: alarmID) {
        case .acknowledged(let cook):
            acknowledgeAlarmProblem = nil
            show(cook)
            cooks.apply(cook)
        case .notActive(let problem):
            acknowledgeAlarmProblem = problem
            await reload()
        case .failed(let problem):
            acknowledgeAlarmProblem = problem
        case .sessionEnded:
            break
        }
    }

    private func targetsSaved(_ cook: Cook) {
        show(cook)
        cooks.apply(cook)
    }

    /// The screen is showing: the live panel connects.
    public func appear() {
        visible = true
        live?.appear()
    }

    /// The screen went away: the live panel disconnects.
    public func disappear() {
        visible = false
        live?.disappear()
    }

    /// The scene phase: the live panel disconnects in the background and
    /// connects again in the foreground (#434: inactive is foreground).
    public func setScenePhase(_ phase: AppScenePhase) {
        scenePhase = phase
        live?.setScenePhase(phase)
    }

    /// Shows `cook`, and keeps the live panel in step: one for an active
    /// cook, given the cook's targets and reached state each time it is
    /// read, and none once it has ended. An active cook is the moment to ask
    /// for notification permission (`NotificationsModel.runningCookShown()`).
    private func show(_ cook: Cook) {
        shown += 1
        state = .loaded(cook)
        if chart == nil {
            let devices = cooks.devices
            let deviceID = cook.deviceId
            chart = CookChartModel(cookID: cook.id, session: cooks.session) {
                devices.device(id: deviceID)?.configuration?.temperatureUnit ?? .fahrenheit
            }
        }
        chart?.cookSmoker(cook)
        chart?.cookStatus(cook.status)
        if cook.status == .active {
            // The first time a running cook shows (also right after starting
            // one, which opens its screen): ask for alerts.
            cooks.notifications?.runningCookShown()
            // Its lock-screen activity takes the targets and reached probes
            // as read (#272).
            cooks.activities?.cookRead(cook)
            if let live {
                live.cookChanged(cook)
                return
            }
            guard let services = cooks.live else { return }
            let devices = cooks.devices
            let deviceID = cook.deviceId
            live = LivePanelModel(
                cook: cook,
                session: cooks.session,
                device: { devices.device(id: deviceID) },
                services: services,
                now: cooks.now,
                rereadDevice: { await devices.rereadForLiveness() },
                onCookStopped: { [weak self] stopped in self?.cookStopped(stopped) },
                onCookChanged: { [weak self] in self?.reReadAfterPush() },
                onReading: { [weak self] message in
                    self?.chart?.append(message)
                    self?.reReadAfterPush()
                },
                onConnected: { [weak self] in self?.catchUp() }
            )
            live?.setScenePhase(scenePhase)
            if visible { live?.appear() }
        } else if let live {
            live.end(with: cook)
            self.live = nil
        }
    }

    /// #873: the live panel's connection came up (the first start, an
    /// automatic reconnect, or a return from the background). The chart and
    /// the cook are read again, so what was stored while the screen was
    /// away shows: the chart's newer load wins over an older one, and the
    /// cook's re-read follows `reReadAfterPush()`'s rules (a failure keeps
    /// the cook on screen; one answered after a newer cook was shown is
    /// dropped).
    private func catchUp() {
        catchUps += 1
        chart?.reload()
        reReadAfterPush()
    }

    /// Catch-ups started, for tests.
    @ObservationIgnored public private(set) var catchUps = 0

    /// A pushed reading or a `cook_changed` for this cook (#737: a Milestone
    /// reached or acknowledged on the server) arrived: `GET /cooks/{cookId}`
    /// again, so the screen's Milestones and the live panel's Smoker Target
    /// follow the server's state without a reload. One re-read at a time;
    /// pushes that arrive during one cost one more after it. A failed re-read
    /// changes nothing on screen (unlike `reload()`, which shows the failure):
    /// the next push tries again.
    private func reReadAfterPush() {
        guard !isReReading else {
            reReadAgain = true
            return
        }
        isReReading = true
        Task {
            repeat {
                reReadAgain = false
                await reRead()
            } while reReadAgain && live != nil
            isReReading = false
        }
    }

    private func reRead() async {
        let id = cookID
        let before = shown
        guard let output = try? await cooks.session.perform({ api in try await api.getCook(path: .init(cookId: id)) })
        else { return }
        switch output {
        case .ok(let ok):
            guard let cook = try? ok.body.json, shown == before, live != nil else { return }
            show(cook)
            if cook.status != .active { cooks.apply(cook) }
        case .unauthorized:
            cooks.session.endSession()
        default:
            break
        }
    }

    /// `cook_stopped` for this cook arrived: it is ended here and in the lists.
    private func cookStopped(_ cook: Cook) {
        show(cook)
        cooks.apply(cook)
    }

    // MARK: What the screen shows

    public var cook: Cook? {
        if case .loaded(let cook) = state { return cook }
        return nil
    }

    public var isActive: Bool { cook?.status == .active }

    /// The cook's Cuts in Food Port order.
    public func cuts(of cook: Cook) -> [Components.Schemas.Cut] {
        (cook.cuts ?? []).sorted { $0.foodPort.rawValue < $1.foodPort.rawValue }
    }

    /// A Milestone can be acknowledged once reached, while the cook runs.
    public func canAcknowledge(_ milestone: Components.Schemas.Milestone) -> Bool {
        isActive && milestone.state == .reached
    }

    /// Notification permission was declined: a running cook's screen says
    /// alerts are off and links to Settings.
    public var alertsOff: Bool { cooks.notifications?.alertsOff ?? false }

    public func deviceName(for cook: Cook) -> String {
        cooks.deviceName(for: cook.deviceId)
    }

    /// The cook's Smoker Target in its device's unit, "225 °F" or "107.2 °C"
    /// (as its Smoker Range and Smoker Ready); nil when it has none.
    public func smokerTarget(of cook: Cook) -> String? {
        SmokerText.target(cook, unit: unit(of: cook))
    }

    /// The unit of the cook's device, for its Smoker Target, Smoker Range
    /// and Smoker Ready; °F when the device is not one of the caller's.
    public func unit(of cook: Cook) -> TemperatureUnit {
        cooks.devices.device(id: cook.deviceId)?.configuration?.temperatureUnit ?? .fahrenheit
    }

    /// An active cook's elapsed time on the injected clock, `H:MM:SS`.
    public func elapsedText(for cook: Cook) -> String {
        CookText.elapsed(cooks.now().timeIntervalSince(cook.startTime))
    }
}

/// Acknowledging a reached Milestone (#357), from the cook screen or the
/// alert's Acknowledge action: `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge`.
public enum MilestoneAcknowledgement {
    public enum Outcome: Equatable, Sendable {
        /// The cook as the server answered it.
        case acknowledged(Cook)
        /// 409 COOK_NOT_ACTIVE: the cook has ended.
        case notActive(APIProblem)
        case failed(APIProblem)
        /// Signed out, or a 401 that signed the session out.
        case sessionEnded
    }

    public nonisolated static let notActiveMessage = "This cook has ended, so its Milestones can no longer be acknowledged."

    @MainActor
    public static func send(session: SessionModel, cookID: String, milestoneID: String) async -> Outcome {
        let output: Operations.AcknowledgeMilestone.Output
        do {
            output = try await session.perform { api in
                try await api.acknowledgeMilestone(path: .init(cookId: cookID, milestoneId: milestoneID))
            }
        } catch SessionError.sessionEnded, SessionError.notSignedIn {
            return .sessionEnded
        } catch {
            return .failed(APIProblem(error: error))
        }
        switch output {
        case .ok(let ok):
            guard let cook = try? ok.body.json else {
                return .failed(APIProblem(message: "The Milestone was acknowledged, but the answer could not be read."))
            }
            return .acknowledged(cook)
        case .unauthorized:
            session.endSession()
            return .sessionEnded
        case .conflict(let response):
            let body = try? response.body.json
            return .notActive(APIProblem(status: 409, code: body?.error.rawValue, message: notActiveMessage, requestID: body?.requestId))
        case .badRequest(let response):
            return .failed(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response):
            return .failed(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response):
            return .failed(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response):
            return .failed(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, let payload):
            return .failed(APIProblem(status: status, undocumented: payload))
        }
    }
}

/// Acknowledging an open Alarm (#296), from the cook screen or the
/// Notification's Acknowledge action:
/// `POST /cooks/{cookId}/alarms/{alarmId}/acknowledge`. Stops the
/// Notification repeating; the Alarm stays open until it clears.
public enum AlarmAcknowledgement {
    public nonisolated static let notActiveMessage = "This cook has ended, so its Alarms are cleared."

    @MainActor
    public static func send(session: SessionModel, cookID: String, alarmID: String) async -> MilestoneAcknowledgement.Outcome {
        let output: Operations.AcknowledgeAlarm.Output
        do {
            output = try await session.perform { api in
                try await api.acknowledgeAlarm(path: .init(cookId: cookID, alarmId: alarmID))
            }
        } catch SessionError.sessionEnded, SessionError.notSignedIn {
            return .sessionEnded
        } catch {
            return .failed(APIProblem(error: error))
        }
        switch output {
        case .ok(let ok):
            guard let cook = try? ok.body.json else {
                return .failed(APIProblem(message: "The Alarm was acknowledged, but the answer could not be read."))
            }
            return .acknowledged(cook)
        case .unauthorized:
            session.endSession()
            return .sessionEnded
        case .conflict(let response):
            let body = try? response.body.json
            return .notActive(APIProblem(status: 409, code: body?.error.rawValue, message: notActiveMessage, requestID: body?.requestId))
        case .badRequest(let response):
            return .failed(APIProblem(status: 400, body: try? response.body.json))
        case .forbidden(let response):
            return .failed(APIProblem(status: 403, body: try? response.body.json))
        case .notFound(let response):
            return .failed(APIProblem(status: 404, body: try? response.body.json))
        case .internalServerError(let response):
            return .failed(APIProblem(status: 500, body: try? response.body.json))
        case .undocumented(let status, let payload):
            return .failed(APIProblem(status: status, undocumented: payload))
        }
    }
}

/// An open Alarm's text on the cook screen (#296, #297, #298), in the device's unit.
public enum AlarmText {
    /// "Smoker out of Range at 300 °F (target 225 °F)"; "Food Probe Lost:
    /// Brisket on Food Port 2", or "Food Probe Lost on Food Port 2" once that
    /// Cut is no longer on the cook; "Device Silent: not Live for 2
    /// minutes" (#297: its last Reading came a Live window before that).
    public static func title(_ alarm: Components.Schemas.Alarm, cook: Cook, unit: TemperatureUnit) -> String {
        switch alarm.kind {
        case .smokerOutOfRange:
            let target = cook.smokerTarget.map { " (target \(LiveText.temperature($0, unit: unit)))" } ?? ""
            return "Smoker out of Range at \(LiveText.temperature(alarm.temperature, unit: unit))\(target)"
        case .foodProbeLost:
            let port = alarm.foodPort.map { " on Food Port \($0.rawValue)" } ?? ""
            guard let cutID = alarm.cutId, let cut = cook.cuts?.first(where: { $0.id == cutID }) else {
                return "Food Probe Lost\(port)"
            }
            return "Food Probe Lost: \(cut.name)\(port)"
        case .deviceSilent:
            return "Device Silent: not Live for 2 minutes"
        }
    }
}
