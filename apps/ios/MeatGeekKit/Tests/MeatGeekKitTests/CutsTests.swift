import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// Cuts and Milestones on iOS (#357): the forms' drafts and checks, the
/// requests they send, Acknowledge from the cook screen and from an alert,
/// and UI test mode's server.

@Suite("Cut drafts: checks, requests and editing")
struct CutDraftTests {
    typealias F = CookFixtures

    static func ids() -> () -> String {
        var next = 0
        return {
            next += 1
            return "id-\(next)"
        }
    }

    static let brisket = CutDraft(
        id: "cut-a", name: " Brisket ", meatType: " beef ", weight: " 12.5 ", foodPort: ._2,
        milestones: [
            MilestoneDraft(id: "m-1", temperature: "165", action: " Wrap ", smokerTarget: "275"),
            MilestoneDraft(id: "m-2", temperature: "203", action: "Pull"),
        ]
    )

    @Test("a valid Cut has no messages and becomes a trimmed CutInput, blank numbers left out")
    func inputs() {
        #expect(CutValidation.validate([Self.brisket]).isEmpty)
        #expect(CutValidation.inputs([Self.brisket]) == [.init(
            id: "cut-a", name: "Brisket", meatType: "beef", weight: 12.5, foodPort: ._2,
            milestones: [
                .init(id: "m-1", temperature: 165, action: "Wrap", smokerTarget: 275),
                .init(id: "m-2", temperature: 203, action: "Pull"),
            ]
        )])
    }

    @Test("every message: name and meat required, weight's range, a shared Food Port, a Milestone's fields")
    func messages() {
        let bad = CutDraft(
            id: "bad", name: " ", meatType: "", weight: "0", foodPort: ._2,
            milestones: [MilestoneDraft(id: "m-x", temperature: "hot", action: " ", smokerTarget: "1001")]
        )
        let errors = CutValidation.validate([Self.brisket, bad])
        #expect(errors["cut-a"] == CutFieldErrors(foodPort: CutValidation.foodPortMessage))
        #expect(errors["bad"] == CutFieldErrors(
            name: "Name is required.",
            meatType: "Meat is required.",
            weight: CutValidation.weightMessage,
            foodPort: CutValidation.foodPortMessage,
            milestones: ["m-x": MilestoneFieldErrors(
                temperature: CutValidation.temperatureMessage,
                action: CutValidation.actionMessage,
                smokerTarget: CookValidation.smokerTargetMessage
            )]
        ))
    }

    @Test("weight: blank, or more than 0 and at most 1000", arguments: [
        ("", true), ("0.1", true), ("1000", true), ("0", false), ("-1", false), ("1000.5", false), ("heavy", false),
    ])
    func weight(value: String, valid: Bool) {
        #expect(CutValidation.weightError(value) == (valid ? nil : CutValidation.weightMessage))
    }

    @Test("a cook's Cuts as drafts, in Food Port order, and back to the same CutInputs")
    func drafts() {
        var second = F.cut(._1, id: "cut-2", milestones: [(160, .reached, fixedNow)])
        second.milestones[0].smokerTarget = 250
        second.weight = nil
        let cuts = [F.cut(._3), second]
        let drafts = CutValidation.drafts(cuts)
        #expect(drafts.map(\.id) == ["cut-2", "cut-1"])
        #expect(drafts[0] == CutDraft(
            id: "cut-2", name: "Brisket", meatType: "beef", weight: "", foodPort: ._1,
            milestones: [MilestoneDraft(id: "cut-2-m1", temperature: "160", action: "pull", smokerTarget: "250")]
        ))
        #expect(CutValidation.inputs(drafts) == CookValidation.cutInputs([second, F.cut(._3)]))
        #expect(CutValidation.drafts(nil) == [])
    }

    @Test("add a Cut on the first free Food Port with one Milestone; none once all four are used; remove")
    func editing() {
        let makeID = Self.ids()
        var cuts: [CutDraft] = [CutDraft(id: "x", foodPort: ._1)]
        cuts.addCut(makeID: makeID)
        #expect(cuts.last == CutDraft(id: "id-1", foodPort: ._2, milestones: [MilestoneDraft(id: "id-2")]))
        cuts.addMilestone(to: "id-1", makeID: makeID)
        #expect(cuts.last?.milestones.map(\.id) == ["id-2", "id-3"])
        cuts.removeMilestone("id-2", from: "id-1")
        #expect(cuts.last?.milestones.map(\.id) == ["id-3"])
        cuts.addCut(makeID: makeID)
        cuts.addCut(makeID: makeID)
        #expect(cuts.map(\.foodPort) == [._1, ._2, ._3, ._4])
        #expect(!cuts.canAddCut)
        cuts.addCut(makeID: makeID)
        #expect(cuts.count == 4)
        cuts.removeCut("id-1")
        #expect(cuts.freePorts == [._2])
        #expect(cuts.canAddCut)
    }

    @Test("the start form checks its Cuts, and sends them with the cook")
    func startRequest() {
        let input = StartCookInput(name: "Sunday", cuts: [Self.brisket])
        #expect(CookValidation.validate(input).isEmpty)
        let body = CookValidation.request(id: CookValidationTests.id, deviceID: "d", input: input)
        #expect(body.cuts == CutValidation.inputs([Self.brisket]))

        var bad = input
        bad.cuts[0].milestones[0].action = ""
        #expect(CookValidation.validate(bad).cuts["cut-a"]?.milestones["m-1"]?.action == CutValidation.actionMessage)
    }

    @Test("how a Cut and a Milestone read")
    func text() {
        var milestone = F.cut().milestones[0]
        #expect(CutText.milestone(milestone) == "203 °F · pull")
        milestone.smokerTarget = 275
        #expect(CutText.milestone(milestone) == "203 °F · pull · smoker 275 °F")
        #expect(CutText.cut(F.cut()) == "Brisket · beef · 12 lb")
        #expect(CutText.port(._3) == "Food Port 3")
        #expect(CutText.state(.acknowledged) == "Acknowledged")
    }
}

@Suite("Editing a running cook's Cuts and Milestones")
@MainActor
struct EditCutsTests {
    typealias F = CookFixtures
    typealias Body = Components.Schemas.UpdateCookTargetsRequest

    static func api(bodies: Recorder<Body>) -> StubAPI {
        var api = CookDetailModelTests.api()
        api.updateCookTargetsHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            var cook = CookDetailModelTests.active
            cook.smokerTarget = body.smokerTarget
            cook.cuts = body.cuts.map { cut in
                .init(
                    id: cut.id, name: cut.name, meatType: cut.meatType, weight: cut.weight, foodPort: cut.foodPort,
                    milestones: cut.milestones.map { .init(id: $0.id, temperature: $0.temperature, action: $0.action, state: .pending) }
                )
            }
            return .ok(.init(body: .json(cook)))
        }
        return api
    }

    @Test("the form is filled with the cook's Cuts; a reassigned port, an edited Milestone and a new Cut are all sent")
    func save() async throws {
        let bodies = Recorder<Body>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies))
        let edit = try #require(model.editTargets())
        #expect(edit.cuts == CutValidation.drafts(CookDetailModelTests.active.cuts))

        edit.cuts[0].foodPort = ._4
        edit.cuts[0].milestones[0].temperature = "195"
        edit.cuts.addCut(makeID: CutDraftTests.ids())
        edit.cuts[1].name = "Ribs"
        edit.cuts[1].meatType = "pork"
        edit.cuts[1].milestones[0].temperature = "190"
        edit.cuts[1].milestones[0].action = "Sauce"

        let saved = try #require(await edit.save())

        let sent = try #require(bodies.all.first)
        #expect(sent.cuts.map(\.foodPort) == [._4, ._1])
        #expect(sent.cuts[0].milestones[0] == .init(id: "cut-1-m1", temperature: 195, action: "pull"))
        #expect(sent.cuts[1] == .init(
            id: "id-1", name: "Ribs", meatType: "pork", foodPort: ._1,
            milestones: [.init(id: "id-2", temperature: 190, action: "Sauce")]
        ))
        #expect(model.cook == saved)
        #expect(model.cuts(of: saved).map(\.foodPort) == [._1, ._4])
    }

    @Test("a wrong Cut is not sent: its messages show under its id")
    func invalid() async throws {
        let bodies = Recorder<Body>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies))
        let edit = try #require(model.editTargets())
        edit.cuts[0].milestones[0].temperature = ""

        #expect(await edit.save() == nil)

        #expect(edit.cutErrors["cut-1"]?.milestones["cut-1-m1"]?.temperature == CutValidation.temperatureMessage)
        #expect(bodies.all.isEmpty)
    }
}

@Suite("Acknowledge")
@MainActor
struct AcknowledgeTests {
    typealias F = CookFixtures

    nonisolated static let reached: Cook = {
        var cook = CookDetailModelTests.active
        var cut = F.cut(._2, milestones: [(165, .reached, fixedNow)])
        cut.milestones[0].smokerTarget = 275
        cook.cuts = [cut]
        return cook
    }()

    nonisolated static func acknowledged(_ cook: Cook) -> Cook {
        var cook = cook
        cook.cuts?[0].milestones[0].state = .acknowledged
        cook.cuts?[0].milestones[0].acknowledgedAt = fixedNow
        cook.smokerTarget = cook.cuts?[0].milestones[0].smokerTarget
        return cook
    }

    static func api(
        acknowledged ids: Recorder<String> = Recorder(),
        answer: @escaping @Sendable () -> Operations.AcknowledgeMilestone.Output = { .ok(.init(body: .json(acknowledged(reached)))) }
    ) -> StubAPI {
        var api = CookDetailModelTests.api(get: { _ in .ok(.init(body: .json(reached))) })
        api.acknowledgeMilestoneHandler = { input in
            ids.record("\(input.path.cookId)/\(input.path.milestoneId)")
            return answer()
        }
        return api
    }

    @Test("the cook screen offers Acknowledge on a reached Milestone only; it shows the answer, Smoker Target applied")
    func fromScreen() async throws {
        let ids = Recorder<String>()
        let (_, _, cooks, model) = await CookDetailModelTests.detail(Self.api(acknowledged: ids))
        let cook = try #require(model.cook)
        let milestone = try #require(cook.cuts?.first?.milestones.first)
        #expect(model.canAcknowledge(milestone))
        #expect(!model.canAcknowledge(F.cut().milestones[0]))

        await model.acknowledge(milestoneID: milestone.id)

        #expect(ids.all == ["c1/cut-1-m1"])
        #expect(model.cook == Self.acknowledged(Self.reached))
        #expect(model.cook?.smokerTarget == 275)
        #expect(model.cook?.cuts?.first?.milestones.first.map(model.canAcknowledge) == false)
        #expect(model.acknowledgeProblem == nil)
        #expect(model.acknowledging.isEmpty)
        #expect(cooks.cooks.first { $0.id == "c1" } == Self.acknowledged(Self.reached))
    }

    @Test("409: says the cook has ended; 404 keeps the API's message")
    func refused() async throws {
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(answer: {
            .conflict(.init(body: .json(F.error(.cookNotActive, "not running", "req-409"))))
        }))
        await model.acknowledge(milestoneID: "cut-1-m1")
        #expect(model.acknowledgeProblem == APIProblem(
            status: 409, code: "COOK_NOT_ACTIVE", message: MilestoneAcknowledgement.notActiveMessage, requestID: "req-409"
        ))

        let (_, _, _, other) = await CookDetailModelTests.detail(Self.api(answer: {
            .notFound(.init(body: .json(F.error(.notFound, "No such Milestone", "req-404"))))
        }))
        await other.acknowledge(milestoneID: "cut-1-m1")
        #expect(other.acknowledgeProblem == APIProblem(status: 404, code: "NOT_FOUND", message: "No such Milestone", requestID: "req-404"))
        #expect(other.cook == Self.reached)
    }

    @Test("a 401 signs the session out")
    func unauthorized() async throws {
        let (session, _, _, model) = await CookDetailModelTests.detail(Self.api(answer: { .unauthorized(DeviceFixtures.unauthorized) }))
        await model.acknowledge(milestoneID: "cut-1-m1")
        #expect(session.state == DeviceFixtures.ended)
        #expect(model.acknowledgeProblem == nil)
    }

    @Test("a Milestone alert's payload names its cook and Milestone; any other has none")
    func payload() {
        #expect(AlertPayload.milestone(in: ["cookId": "c1", "milestoneId": "m1"]) == MilestoneAlert(cookID: "c1", milestoneID: "m1"))
        #expect(AlertPayload.milestone(in: ["cookId": "c1"]) == nil)
        #expect(AlertPayload.milestone(in: ["cookId": "c1", "milestoneId": ""]) == nil)
        #expect(AlertPayload.milestoneCategory == "MILESTONE_REACHED")
    }

    @Test("an alert's Acknowledge action acknowledges at the API, and the lists show the answered cook")
    func fromAlert() async throws {
        let ids = Recorder<String>()
        let api = Self.api(acknowledged: ids)
        let port = FakeNotifications(.granted)
        let (session, _, notifications) = await NotificationFixtures.model(api, port: port)
        let devices = DevicesModel(session: session, now: { fixedNow })
        let cooks = CooksModel(devices: devices, now: { fixedNow }, notifications: notifications)
        await cooks.start()

        await port.chooseAcknowledge(MilestoneAlert(cookID: "c1", milestoneID: "cut-1-m1"))

        #expect(ids.all == ["c1/cut-1-m1"])
        #expect(notifications.lastAcknowledgement == .acknowledged(Self.acknowledged(Self.reached)))
        #expect(cooks.cooks.first { $0.id == "c1" } == Self.acknowledged(Self.reached))
        #expect(port.acknowledgeFailures.isEmpty)
    }

    @Test("an alert's Acknowledge on a background launch, before any screen restored the session, restores it first")
    func fromAlertBeforeRestore() async {
        let ids = Recorder<String>()
        let port = FakeNotifications(.granted)
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: Self.api(acknowledged: ids))
        let notifications = NotificationsModel(port: port, session: session, defaults: nil)

        await port.chooseAcknowledge(MilestoneAlert(cookID: "c1", milestoneID: "cut-1-m1"))

        #expect(ids.all == ["c1/cut-1-m1"])
        #expect(notifications.lastAcknowledgement == .acknowledged(Self.acknowledged(Self.reached)))
    }

    @Test("an alert's Acknowledge that is refused, or has no session, tells the User why")
    func fromAlertRefused() async {
        let port = FakeNotifications(.granted)
        let (_, _, refused) = await NotificationFixtures.model(
            Self.api(answer: { .conflict(.init(body: .json(F.error(.cookNotActive, "ended", "req-409")))) }),
            port: port
        )
        let alert = MilestoneAlert(cookID: "c1", milestoneID: "cut-1-m1")
        await port.chooseAcknowledge(alert)
        #expect(port.acknowledgeFailures.map(\.alert) == [alert])
        #expect(port.acknowledgeFailures.map(\.message) == [MilestoneAcknowledgement.notActiveMessage])
        #expect(refused.lastAcknowledgement != nil)

        let signedOut = FakeNotifications(.granted)
        let (_, _, noSession) = await NotificationFixtures.model(Self.api(), port: signedOut, signedIn: false)
        await signedOut.chooseAcknowledge(alert)
        #expect(noSession.lastAcknowledgement == .sessionEnded)
        #expect(signedOut.acknowledgeFailures.map(\.message) == [NotificationsModel.acknowledgeSignedOutMessage])
    }
}

@Suite("Acknowledge an Alarm")
@MainActor
struct AlarmAcknowledgeTests {
    typealias F = CookFixtures

    nonisolated static let alarmID = "smokerOutOfRange:2026-01-01T00:00:00Z"

    nonisolated static let open: Cook = {
        var cook = CookDetailModelTests.active
        cook.smokerTarget = 225
        cook.alarms = [.init(id: alarmID, kind: .smokerOutOfRange, raisedAt: fixedNow, temperature: 300)]
        return cook
    }()

    nonisolated static func acknowledged(_ cook: Cook) -> Cook {
        var cook = cook
        cook.alarms?[0].acknowledgedAt = fixedNow
        return cook
    }

    static func api(
        acknowledged ids: Recorder<String> = Recorder(),
        answer: @escaping @Sendable () -> Operations.AcknowledgeAlarm.Output = { .ok(.init(body: .json(acknowledged(open)))) }
    ) -> StubAPI {
        var api = CookDetailModelTests.api(get: { _ in .ok(.init(body: .json(open))) })
        api.acknowledgeAlarmHandler = { input in
            ids.record("\(input.path.cookId)/\(input.path.alarmId)")
            return answer()
        }
        return api
    }

    @Test("the cook screen shows an open Alarm in the device's unit, and Acknowledge shows the answer; a cleared one is not shown")
    func fromScreen() async throws {
        let ids = Recorder<String>()
        let (_, _, cooks, model) = await CookDetailModelTests.detail(Self.api(acknowledged: ids))
        let cook = try #require(model.cook)
        let alarm = try #require(model.openAlarms(of: cook).first)
        #expect(AlarmText.title(alarm, cook: cook, unit: .fahrenheit) == "Smoker out of Range at 300 °F (target 225 °F)")

        await model.acknowledge(alarmID: alarm.id)

        #expect(ids.all == ["c1/\(Self.alarmID)"])
        #expect(model.cook == Self.acknowledged(Self.open))
        #expect(model.acknowledgeAlarmProblem == nil)
        #expect(model.acknowledgingAlarms.isEmpty)
        #expect(cooks.cooks.first { $0.id == "c1" } == Self.acknowledged(Self.open))

        var cleared = Self.open
        cleared.alarms?[0].clearedAt = fixedNow
        #expect(model.openAlarms(of: cleared).isEmpty)
    }

    @Test("#298: a Food Probe Lost Alarm parses without a temperature, with its Food Port and Cut")
    func foodProbeLostParses() throws {
        let json = Data(#"""
        {"id":"foodProbeLost:2:2026-01-01T00:00:00Z","kind":"foodProbeLost","raisedAt":"2026-01-01T00:00:00Z","foodPort":2,"cutId":"cut-1"}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let alarm = try decoder.decode(Components.Schemas.Alarm.self, from: json)
        #expect(alarm.kind == .foodProbeLost)
        #expect(alarm.foodPort == ._2)
        #expect(alarm.cutId == "cut-1")
        #expect(alarm.temperature == nil)
    }

    @Test("#298: a Food Probe Lost Alarm names its Cut and Food Port; without that Cut on the cook, only the Food Port")
    func foodProbeLostText() {
        var cook = Self.open
        cook.cuts = [F.cut(._2, id: "cut-1"), F.cut(._3, id: "cut-2")]
        let lost = Components.Schemas.Alarm(
            id: "foodProbeLost:2", kind: .foodProbeLost, raisedAt: fixedNow, foodPort: ._2, cutId: "cut-1"
        )
        #expect(AlarmText.title(lost, cook: cook, unit: .fahrenheit) == "Food Probe Lost: Brisket on Food Port 2")
        #expect(AlarmText.title(lost, cook: cook, unit: .celsius) == "Food Probe Lost: Brisket on Food Port 2")

        cook.cuts = [F.cut(._2, id: "cut-other")]
        #expect(AlarmText.title(lost, cook: cook, unit: .fahrenheit) == "Food Probe Lost on Food Port 2")
        cook.cuts = nil
        #expect(AlarmText.title(lost, cook: cook, unit: .fahrenheit) == "Food Probe Lost on Food Port 2")
    }

    @Test("#297: a Device Silent Alarm parses without a temperature and says no Reading came for 2 minutes")
    func deviceSilentText() throws {
        let json = Data(#"""
        {"id":"deviceSilent:2026-01-01T00:00:00Z","kind":"deviceSilent","raisedAt":"2026-01-01T00:00:00Z"}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let alarm = try decoder.decode(Components.Schemas.Alarm.self, from: json)
        #expect(alarm.kind == .deviceSilent)
        #expect(alarm.temperature == nil)
        #expect(AlarmText.title(alarm, cook: Self.open, unit: .fahrenheit) == "Device Silent: no Reading for 2 minutes")
    }

    @Test("#298: the cook screen shows an open Food Probe Lost Alarm, and Acknowledge sends it as any Alarm")
    func foodProbeLostFromScreen() async throws {
        let lostID = "foodProbeLost:2:2026-01-01T00:00:00Z"
        let open: Cook = {
            var cook = CookDetailModelTests.active
            cook.cuts = [F.cut(._2, id: "cut-1")]
            cook.alarms = [.init(id: lostID, kind: .foodProbeLost, raisedAt: fixedNow, foodPort: ._2, cutId: "cut-1")]
            return cook
        }()
        let answered = Self.acknowledged(open)
        let ids = Recorder<String>()
        var api = CookDetailModelTests.api(get: { _ in .ok(.init(body: .json(open))) })
        api.acknowledgeAlarmHandler = { input in
            ids.record("\(input.path.cookId)/\(input.path.alarmId)")
            return .ok(.init(body: .json(answered)))
        }
        let (_, _, _, model) = await CookDetailModelTests.detail(api)
        let cook = try #require(model.cook)
        let alarm = try #require(model.openAlarms(of: cook).first)
        #expect(AlarmText.title(alarm, cook: cook, unit: .fahrenheit) == "Food Probe Lost: Brisket on Food Port 2")

        await model.acknowledge(alarmID: alarm.id)

        #expect(ids.all == ["c1/\(lostID)"])
        #expect(model.cook == answered)
        #expect(model.acknowledgeAlarmProblem == nil)
    }

    @Test("409: says the cook has ended, with the Alarm, and reads the cook again")
    func refused() async {
        let gets = Recorder<String>()
        var api = Self.api(answer: {
            .conflict(.init(body: .json(F.error(.cookNotActive, "not running", "req-409"))))
        })
        api.getCookHandler = { input in
            gets.record(input.path.cookId)
            return .ok(.init(body: .json(Self.open)))
        }
        let (_, _, _, model) = await CookDetailModelTests.detail(api)
        let before = gets.all.count
        await model.acknowledge(alarmID: Self.alarmID)
        #expect(model.acknowledgeAlarmProblem == APIProblem(
            status: 409, code: "COOK_NOT_ACTIVE", message: AlarmAcknowledgement.notActiveMessage, requestID: "req-409"
        ))
        #expect(model.acknowledgeProblem == nil)
        #expect(gets.all.count == before + 1)
    }

    @Test("404 and 500 keep the API's message, with the Alarm; the cook is unchanged")
    func failed() async {
        let (_, _, _, missing) = await CookDetailModelTests.detail(Self.api(answer: {
            .notFound(.init(body: .json(F.error(.notFound, "Alarm not found", "req-404"))))
        }))
        await missing.acknowledge(alarmID: Self.alarmID)
        #expect(missing.acknowledgeAlarmProblem == APIProblem(status: 404, code: "NOT_FOUND", message: "Alarm not found", requestID: "req-404"))
        #expect(missing.acknowledgeProblem == nil)
        #expect(missing.cook == Self.open)
        #expect(missing.acknowledgingAlarms.isEmpty)

        let (_, _, _, broken) = await CookDetailModelTests.detail(Self.api(answer: {
            .internalServerError(.init(body: .json(F.error(.internalServerError, "Failed to acknowledge the Alarm", "req-500"))))
        }))
        await broken.acknowledge(alarmID: Self.alarmID)
        #expect(broken.acknowledgeAlarmProblem == APIProblem(
            status: 500, code: "INTERNAL_SERVER_ERROR", message: "Failed to acknowledge the Alarm", requestID: "req-500"
        ))
    }

    @Test("a 401 signs the session out")
    func unauthorized() async {
        let (session, _, _, model) = await CookDetailModelTests.detail(Self.api(answer: { .unauthorized(DeviceFixtures.unauthorized) }))
        await model.acknowledge(alarmID: Self.alarmID)
        #expect(session.state == DeviceFixtures.ended)
        #expect(model.acknowledgeAlarmProblem == nil)
    }

    @Test("an Alarm Notification's payload names its cook and Alarm; any other has none")
    func payload() {
        #expect(AlertPayload.alarm(in: ["cookId": "c1", "alarmId": "a1"]) == AlarmNotification(cookID: "c1", alarmID: "a1"))
        #expect(AlertPayload.alarm(in: ["cookId": "c1", "milestoneId": "m1"]) == nil)
        #expect(AlertPayload.alarm(in: ["cookId": "c1", "alarmId": ""]) == nil)
        #expect(AlertPayload.alarmCategory == "ALARM_RAISED")
    }

    @Test("a Notification's Acknowledge action acknowledges the Alarm at the API, and the lists show the answered cook")
    func fromNotification() async throws {
        let ids = Recorder<String>()
        let port = FakeNotifications(.granted)
        let (session, _, notifications) = await NotificationFixtures.model(Self.api(acknowledged: ids), port: port)
        let devices = DevicesModel(session: session, now: { fixedNow })
        let cooks = CooksModel(devices: devices, now: { fixedNow }, notifications: notifications)
        await cooks.start()

        await port.chooseAlarmAcknowledge(AlarmNotification(cookID: "c1", alarmID: Self.alarmID))

        #expect(ids.all == ["c1/\(Self.alarmID)"])
        #expect(notifications.lastAlarmAcknowledgement == .acknowledged(Self.acknowledged(Self.open)))
        #expect(cooks.cooks.first { $0.id == "c1" } == Self.acknowledged(Self.open))
        #expect(port.alarmAcknowledgeFailures.isEmpty)
    }

    @Test("a Notification's Acknowledge that is refused, or has no session, tells the User why")
    func fromNotificationRefused() async {
        let port = FakeNotifications(.granted)
        let (_, _, refused) = await NotificationFixtures.model(
            Self.api(answer: { .conflict(.init(body: .json(F.error(.cookNotActive, "ended", "req-409")))) }),
            port: port
        )
        let alarm = AlarmNotification(cookID: "c1", alarmID: Self.alarmID)
        await port.chooseAlarmAcknowledge(alarm)
        #expect(port.alarmAcknowledgeFailures.map(\.message) == [AlarmAcknowledgement.notActiveMessage])
        #expect(refused.lastAlarmAcknowledgement != nil)

        let signedOut = FakeNotifications(.granted)
        let (_, _, noSession) = await NotificationFixtures.model(Self.api(), port: signedOut, signedIn: false)
        await signedOut.chooseAlarmAcknowledge(alarm)
        #expect(noSession.lastAlarmAcknowledgement == .sessionEnded)
        #expect(signedOut.alarmAcknowledgeFailures.map(\.message) == [NotificationsModel.alarmAcknowledgeSignedOutMessage])
    }
}

@Suite("UI test mode's Milestones")
@MainActor
struct StubMilestonesTests {
    @Test("two readings at or above reach a Milestone; Acknowledge applies its Smoker Target")
    func reachAndAcknowledge() async throws {
        let devices = StubDevices(now: { fixedNow })
        let cooks = StubCooks(now: { fixedNow }, devices: devices)
        let id = CookValidationTests.id
        let request = Components.Schemas.StartCookRequest(
            id: id, name: "UI", deviceId: StubDevices.connectedID,
            cuts: [.init(id: "c", name: "Brisket", meatType: "beef", foodPort: ._1, milestones: [
                .init(id: "m", temperature: 165, action: "Wrap", smokerTarget: 275),
            ])]
        )
        _ = await cooks.start(.init(body: .json(request)))
        func reading(_ food1: Double) -> TemperatureMessage {
            .init(deviceId: StubDevices.connectedID, timestamp: "2026-01-01T00:00:00Z", food1Temp: food1, enqueuedTimeUtc: fixedNow)
        }
        func state() async throws -> Components.Schemas.MilestoneState? {
            guard case .ok(let ok) = await cooks.get(.init(path: .init(cookId: id))) else { return nil }
            return try ok.body.json.cuts?.first?.milestones.first?.state
        }
        await cooks.record(reading(170), at: fixedNow)
        #expect(try await state() == .pending)
        await cooks.record(reading(171), at: fixedNow)
        #expect(try await state() == .reached)

        guard case .ok(let ok) = await cooks.acknowledge(.init(path: .init(cookId: id, milestoneId: "m"))) else {
            Issue.record("acknowledge failed")
            return
        }
        let cook = try ok.body.json
        #expect(cook.cuts?.first?.milestones.first?.state == .acknowledged)
        #expect(cook.smokerTarget == 275)
    }
}
