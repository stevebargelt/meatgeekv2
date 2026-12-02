import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// Starting a Cook from the Cooks tab (#572): which Devices the start sheet's
/// picker offers, the preselection, why "Start a cook" is greyed out, and the
/// picker form posting on the chosen Device. On `StubAPI` and a fixed clock.
@Suite("Start a cook from the Cooks tab")
@MainActor
struct StartFromCooksTests {
    typealias F = CookFixtures
    typealias D = DeviceFixtures

    /// A cooks model whose devices have been read: `devices` listed, `active`
    /// running.
    static func cooks(devices: [Device] = [D.box, D.kettle], active: [Cook] = []) async -> CooksModel {
        var api = F.api(active: active)
        api.getDevicesHandler = { _ in .ok(.init(body: .json(.init(devices: devices)))) }
        return await F.models(api).2
    }

    @Test("every Device free: both offered, none preselected; the button is on with no note")
    func allFree() async throws {
        let cooks = await Self.cooks()
        #expect(cooks.startChoice == .devices([D.box, D.kettle]))
        #expect(cooks.startChoice.canStart)
        #expect(cooks.startChoice.note == nil)

        let form = try #require(cooks.startCook())
        #expect(form.picksDevice)
        #expect(form.choices == [D.box, D.kettle])
        #expect(form.deviceID == nil)
        #expect(form.deviceName == nil)
    }

    @Test("a Device with an Active Cook is left out; the one free Device is preselected")
    func oneFree() async throws {
        let cooks = await Self.cooks(active: [F.cook("running", device: "box", status: .active)])
        #expect(cooks.startChoice == .devices([D.kettle]))

        let form = try #require(cooks.startCook())
        #expect(form.choices == [D.kettle])
        #expect(form.deviceID == "kettle")
        #expect(form.deviceName == "Kettle")
    }

    @Test("an Offline Device is listed and marked Offline; a connected or unknown one is not marked")
    func offlineMarked() {
        #expect(StartCookModel.choiceLabel(D.kettle) == "Kettle · Offline")
        #expect(StartCookModel.choiceLabel(D.box) == "Brisket Box")
        #expect(StartCookModel.choiceLabel(D.device("odd", "Odd", connection: .init(state: .unknown))) == "Odd")
        #expect(StartCookModel.choiceLabel(D.device("none", "None", connection: nil)) == "None")
    }

    @Test("no Devices: greyed out, \"Claim a Device to start a Cook\"")
    func noDevices() async {
        let cooks = await Self.cooks(devices: [])
        #expect(cooks.startChoice == .noDevices)
        #expect(!cooks.startChoice.canStart)
        #expect(cooks.startChoice.note == "Claim a Device to start a Cook")
        #expect(cooks.startCook() == nil)
    }

    @Test("no Devices and no Cooks: the empty list does not point at the greyed-out Start a cook")
    func noDevicesEmptyText() async {
        var api = F.api { _ in F.page([]) }
        api.getDevicesHandler = { _ in .ok(.init(body: .json(.init(devices: [])))) }
        let cooks = await F.models(api).2
        await cooks.start()
        #expect(cooks.emptyText == "You have no cooks yet.")
        #expect(CooksModel.noDevicesEmptyMessage == "You have no cooks yet.")
    }

    @Test("every Device busy: greyed out, \"Every Device has an Active Cook\"")
    func allBusy() async {
        let cooks = await Self.cooks(active: [
            F.cook("a", device: "box", status: .active), F.cook("b", device: "kettle", status: .active),
        ])
        #expect(cooks.startChoice == .allBusy)
        #expect(!cooks.startChoice.canStart)
        #expect(cooks.startChoice.note == "Every Device has an Active Cook")
        #expect(cooks.startCook() == nil)
    }

    @Test("while the Devices or their Active Cooks load: greyed out with no note")
    func loading() async {
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: D.account), api: F.api())
        await session.restore()
        let cooks = CooksModel(devices: DevicesModel(session: session, now: { fixedNow }))
        #expect(cooks.startChoice == .loading)
        #expect(!cooks.startChoice.canStart)
        #expect(cooks.startChoice.note == nil)
        #expect(cooks.startCook() == nil)

        // The list answered, the Active Cooks lookup not yet.
        await cooks.devices.loadList()
        #expect(cooks.startChoice == .loading)
    }

    @Test("the Devices could not be read: greyed out with no note (the Devices tab says why)")
    func devicesFailed() async {
        var api = F.api()
        api.getDevicesHandler = { _ in .internalServerError(.init(body: .json(D.error(.internalServerError, "Boom")))) }
        let cooks = await F.models(api).2
        #expect(cooks.startChoice == .loading)
        #expect(cooks.startChoice.note == nil)
    }

    @Test("the Active Cooks lookup failed: every Device is offered, as the Devices tab offers Start cook on each")
    func activeLookupFailed() async {
        var api = F.api()
        api.listCooksHandler = { _ in .internalServerError(.init(body: .json(F.error(.internalServerError, "Boom")))) }
        let cooks = await F.models(api).2
        #expect(cooks.startChoice == .devices([D.box, D.kettle]))
    }

    @Test("a started or stopped Cook moves the Device in and out of the choice")
    func followsApply() async {
        let cooks = await Self.cooks()
        cooks.apply(F.cook("new", device: "box", status: .active))
        #expect(cooks.startChoice == .devices([D.kettle]))
        cooks.apply(F.cook("other", device: "kettle", status: .active))
        #expect(cooks.startChoice == .allBusy)
        cooks.apply(F.cook("new", device: "box", status: .completed))
        #expect(cooks.startChoice == .devices([D.box]))
    }

    @Test("Start with no Device chosen says so and posts nothing")
    func mustChoose() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let cooks = await F.models(StartCookModelTests.api(bodies: bodies) { _ in
            .internalServerError(.init(body: .json(F.error(.internalServerError, "Boom"))))
        }).2
        let form = StartCookModel(choosingFrom: [D.box, D.kettle], cooks: cooks)
        form.input = StartCookInput(name: "Brisket")
        #expect(await form.submit() == nil)
        #expect(form.fieldErrors == StartCookFieldErrors(device: StartCookModel.chooseDeviceMessage))
        #expect(StartCookModel.chooseDeviceMessage == "Choose a device.")
        #expect(bodies.all.isEmpty)

        form.choose(deviceID: "kettle")
        #expect(form.fieldErrors.device == nil)
    }

    @Test("starts on the chosen Device; the lists have the Cook and the choice no longer offers it")
    func startsOnChosen() async throws {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let (_, devices, cooks) = await F.models(StartCookModelTests.api(bodies: bodies) { body in
            .created(.init(body: .json(StartCookModelTests.created(body))))
        })
        await cooks.start()
        let form = try #require(cooks.startCook())
        form.choose(deviceID: "kettle")
        form.input = StartCookInput(name: "Ribs", smokerTarget: "250")

        let cook = try #require(await form.submit())

        #expect(bodies.all == [.init(id: form.cookID, name: "Ribs", deviceId: "kettle", smokerTarget: 250)])
        #expect(cook.deviceId == "kettle")
        #expect(cooks.cooks.first?.id == cook.id)
        #expect(devices.cookingText(for: D.kettle) == "Cooking: Ribs")
        #expect(cooks.startChoice == .devices([D.box]))
    }

    @Test("choosing another Device after a send makes a new start intent; before one, the id stays")
    func newIntentOnNewDevice() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let cooks = await F.models(StartCookModelTests.api(bodies: bodies) { _ in
            .conflict(.init(body: .json(.init(
                error: .cookAlreadyActive, message: "Device already has an active cook", requestId: "req-409",
                activeCookId: "active-1"
            ))))
        }).2
        let ids = Recorder<String>()
        let form = StartCookModel(choosingFrom: [D.box, D.kettle], cooks: cooks) {
            ids.record("made")
            return "id-\(ids.all.count)"
        }
        form.choose(deviceID: "box")
        form.choose(deviceID: "kettle")
        #expect(form.cookID == "id-1")
        form.choose(deviceID: "box")
        form.input = StartCookInput(name: "a")
        _ = await form.submit()
        #expect(form.outcome != nil)

        form.choose(deviceID: "box")
        #expect(form.cookID == "id-1")
        #expect(form.outcome != nil)

        form.choose(deviceID: "kettle")
        #expect(form.cookID == "id-2")
        #expect(form.outcome == nil)
        _ = await form.submit()
        #expect(bodies.all.map(\.id) == ["id-1", "id-2"])
        #expect(bodies.all.map(\.deviceId) == ["box", "kettle"])
    }

    /// An answer after which the Cook may exist on the chosen Device.
    enum MayExist: String, CaseIterable, Sendable {
        case twinFailed, serverError, transportError
    }

    @Test("after an answer that may mean the Cook exists, the Device stays: Start again replays it", arguments: MayExist.allCases)
    func deviceStaysWhenCookMayExist(answer: MayExist) async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        var api = StartCookModelTests.api(bodies: bodies) { _ in .ok(.init(body: .json(F.cook("x")))) }
        api.startCookHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            switch answer {
            case .twinFailed:
                return .serviceUnavailable(.init(body: .json(.init(
                    error: .deviceTwinUpdateFailed, message: "Twin update failed", cookId: body.id,
                    reason: "iothub_failure", requestId: "req-503"
                ))))
            case .serverError:
                return .internalServerError(.init(body: .json(F.error(.internalServerError, "Boom"))))
            case .transportError:
                throw URLError(.networkConnectionLost)
            }
        }
        let cooks = await F.models(api).2
        let form = StartCookModel(choosingFrom: [D.box, D.kettle], cooks: cooks) { "id-1" }
        form.choose(deviceID: "box")
        #expect(form.canChooseDevice)
        form.input = StartCookInput(name: "a")
        _ = await form.submit()
        #expect(form.outcome != nil)

        #expect(!form.canChooseDevice)
        form.choose(deviceID: "kettle")
        #expect(form.deviceID == "box")
        #expect(form.cookID == "id-1")
        #expect(form.outcome != nil)
    }

    @Test("after the API refused the start (4xx), another Device can be chosen")
    func deviceChangesAfterRefusal() async {
        let cooks = await F.models(StartCookModelTests.api(bodies: Recorder()) { _ in
            .unprocessableContent(.init(body: .json(F.error(.cookIdReused, "Cook id reused"))))
        }).2
        let ids = Recorder<String>()
        let form = StartCookModel(choosingFrom: [D.box, D.kettle], cooks: cooks) {
            ids.record("made")
            return "id-\(ids.all.count)"
        }
        form.choose(deviceID: "box")
        form.input = StartCookInput(name: "a")
        _ = await form.submit()
        #expect(form.outcome != nil)

        #expect(form.canChooseDevice)
        form.choose(deviceID: "kettle")
        #expect(form.deviceID == "kettle")
        #expect(form.cookID == "id-2")
    }

    @Test("a Device row's form has its Device fixed, with no picker")
    func fixedDevice() async {
        let cooks = await Self.cooks()
        let form = StartCookModel(device: D.kettle, cooks: cooks)
        #expect(!form.picksDevice)
        #expect(form.deviceID == "kettle")
        #expect(form.deviceName == "Kettle")
        #expect(!form.canChooseDevice)
        form.choose(deviceID: "box")
        #expect(form.deviceID == "kettle")
    }

    @Test("on the stub API: the Offline Device is offered and a Cook starts on it")
    func stub() async throws {
        let (_, devices, cooks) = await StubCooksTests.signedIn()
        let form = try #require(cooks.startCook())
        #expect(form.choices.map(\.id) == [StubDevices.connectedID, StubDevices.neverHeardID])
        let offline = try #require(devices.device(id: StubDevices.neverHeardID))
        #expect(StartCookModel.choiceLabel(offline) == "\(offline.name) · Offline")

        form.choose(deviceID: StubDevices.neverHeardID)
        form.input = StartCookInput(name: "Kettle ribs")
        let cook = try #require(await form.submit())
        #expect(cook.deviceId == StubDevices.neverHeardID)
        #expect(cook.status == .active)
        #expect(cooks.startChoice == .devices([try #require(devices.device(id: StubDevices.connectedID))]))
    }
}
