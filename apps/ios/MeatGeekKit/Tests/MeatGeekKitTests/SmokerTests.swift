import Foundation
import MeatGeekAPI
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

@Suite("Smoker text and validation")
struct SmokerTextTests {
    static let readyAt = Date(timeIntervalSince1970: 1_700_000_000)

    @Test("the Smoker Target with its range, and Smoker Ready")
    func text() {
        var cook = CookDetailModelTests.active
        cook.smokerRange = 25
        cook.smokerReady = .init(state: .pending)
        #expect(SmokerText.target(cook, unit: .fahrenheit) == "225 °F")
        #expect(SmokerText.range(cook, unit: .fahrenheit) == "± 25 °F")
        #expect(SmokerText.ready(cook, unit: .fahrenheit) == "Not yet")

        cook.smokerReady = .init(state: .ready, readyAt: Self.readyAt, temperature: 226.5)
        #expect(SmokerText.ready(cook, unit: .fahrenheit) == "Ready at 226.5 °F")

        cook.smokerTarget = nil
        #expect(SmokerText.target(cook, unit: .fahrenheit) == nil)
        #expect(SmokerText.ready(cook, unit: .fahrenheit) == nil)

        cook.smokerTarget = 250
        cook.smokerRange = nil
        #expect(SmokerText.target(cook, unit: .fahrenheit) == "250 °F")
        #expect(SmokerText.range(cook, unit: .fahrenheit) == nil)
    }

    @Test("on a celsius device: the target and reading converted, the range as a difference")
    func celsius() {
        var cook = CookDetailModelTests.active
        cook.smokerTarget = 212
        cook.smokerRange = 25
        cook.smokerReady = .init(state: .ready, readyAt: Self.readyAt, temperature: 230)
        #expect(SmokerText.target(cook, unit: .celsius) == "100 °C")
        #expect(SmokerText.range(cook, unit: .celsius) == "± 13.9 °C")
        #expect(SmokerText.ready(cook, unit: .celsius) == "Ready at 110 °C")
    }

    @Test(
        "a running cook's Smoker Target in °F: blank clears it, else from 0 to 1000, as the start form checks it",
        arguments: [("", true), ("0", true), ("225", true), ("1000", true), ("1000.1", false), ("-1", false), ("hot", false)]
    )
    func target(value: String, valid: Bool) {
        switch SmokerValidation.target(value, unit: .fahrenheit) {
        case .success(let fahrenheit):
            #expect(valid)
            #expect(fahrenheit == CookValidation.smokerTarget(value))
        case .failure(let message):
            #expect(!valid)
            #expect(message.text == CookValidation.smokerTargetMessage)
            #expect(CookValidation.validateSmokerTarget(value) == CookValidation.smokerTargetMessage)
        }
    }

    @Test(
        "a running cook's Smoker Target in °C: the bounds as shown, sent in °F within 0 to 1000",
        arguments: [("-17.8", 0.0), ("100", 212.0), ("537.8", 1000.0)]
    )
    func celsiusTarget(value: String, fahrenheit: Double) {
        #expect(SmokerValidation.target(value, unit: .celsius) == .success(fahrenheit))
        #expect(SmokerValidation.target("537.9", unit: .celsius) == .failure(.init(text: SmokerValidation.targetMessage(in: .celsius))))
        #expect(SmokerValidation.target("-17.9", unit: .celsius) == .failure(.init(text: SmokerValidation.targetMessage(in: .celsius))))
    }

    @Test(
        "the Smoker Range is above 0 and at most 200; blank is wrong",
        arguments: [("", false), ("0", false), ("1", true), ("200", true), ("200.5", false), ("wide", false)]
    )
    func range(value: String, valid: Bool) {
        switch SmokerValidation.range(value) {
        case .success: #expect(valid)
        case .failure(let message):
            #expect(!valid)
            #expect(message.text == SmokerValidation.rangeMessage)
        }
    }
}

@Suite("EditTargetsModel's Smoker Range")
@MainActor
struct EditTargetsRangeTests {
    typealias F = CookFixtures
    typealias TargetsBody = Components.Schemas.UpdateCookTargetsRequest
    typealias RangeBody = Components.Schemas.UpdateSmokerRangeRequest

    nonisolated static let active = {
        var cook = CookDetailModelTests.active
        cook.smokerRange = 25
        cook.smokerReady = .init(state: .pending)
        return cook
    }()

    static func api(
        targets: Recorder<TargetsBody> = Recorder(),
        ranges: Recorder<RangeBody> = Recorder(),
        get: @escaping @Sendable (String) -> Operations.GetCook.Output = { _ in .ok(.init(body: .json(active))) },
        update: @escaping @Sendable (TargetsBody) -> Operations.UpdateCookTargets.Output = { body in
            var saved = active
            saved.smokerTarget = body.smokerTarget
            return .ok(.init(body: .json(saved)))
        },
        range: @escaping @Sendable (RangeBody) -> Operations.UpdateSmokerRange.Output = { body in
            var saved = active
            saved.smokerRange = body.smokerRange
            return .ok(.init(body: .json(saved)))
        }
    ) -> StubAPI {
        var api = CookDetailModelTests.api(get: get)
        api.updateCookTargetsHandler = { input in
            guard case .json(let body) = input.body, input.path.cookId == "c1" else { return .undocumented(statusCode: 415, .init()) }
            targets.record(body)
            return update(body)
        }
        api.updateSmokerRangeHandler = { input in
            guard case .json(let body) = input.body, input.path.cookId == "c1" else { return .undocumented(statusCode: 415, .init()) }
            ranges.record(body)
            return range(body)
        }
        return api
    }

    static func targets(_ smokerTarget: Double?) -> TargetsBody {
        TargetsBody(smokerTarget: smokerTarget, cuts: CookValidation.cutInputs(active.cuts))
    }

    @Test("filled with the cook's range; a cook with no range yet is filled with 25")
    func filled() async throws {
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api())
        let edit = try #require(model.editTargets())
        #expect(edit.smokerTarget == "225")
        #expect(edit.smokerRange == "25")
        #expect(edit.unit == .fahrenheit)

        let bare = { var cook = Self.active; cook.smokerRange = 10; return cook }()
        let (_, _, _, other) = await CookDetailModelTests.detail(Self.api(get: { _ in .ok(.init(body: .json(bare))) }))
        #expect(try #require(other.editTargets()).smokerRange == "10")

        let none = { var cook = Self.active; cook.smokerRange = nil; return cook }()
        let (_, _, _, unset) = await CookDetailModelTests.detail(Self.api(get: { _ in .ok(.init(body: .json(none))) }))
        #expect(try #require(unset.editTargets()).smokerRange == "25")
    }

    @Test("a changed range alone goes to PUT smoker-range only; the screen and the lists show the saved cook")
    func rangeOnly() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, cooks, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let edit = try #require(model.editTargets())
        edit.smokerRange = " 15 "

        let saved = try #require(await edit.save())

        #expect(targets.all.isEmpty)
        #expect(ranges.all == [RangeBody(smokerRange: 15)])
        #expect(saved.smokerRange == 15)
        #expect(model.cook == saved)
        #expect(cooks.cooks.first { $0.id == "c1" } == saved)
        #expect(edit.problem == nil)
        #expect(!edit.saving)
    }

    @Test("changed targets alone go to PUT targets only")
    func targetsOnly() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"

        let saved = try #require(await edit.save())

        #expect(targets.all == [Self.targets(275)])
        #expect(ranges.all.isEmpty)
        #expect(saved.smokerTarget == 275)
        #expect(model.cook == saved)
    }

    @Test("both changed: the targets, then the range; the screen shows both")
    func both() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(
            targets: targets, ranges: ranges,
            range: { body in
                var saved = Self.active
                saved.smokerTarget = 275
                saved.smokerRange = body.smokerRange
                return .ok(.init(body: .json(saved)))
            }
        ))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"
        edit.smokerRange = "15"

        let saved = try #require(await edit.save())

        #expect(targets.all == [Self.targets(275)])
        #expect(ranges.all == [RangeBody(smokerRange: 15)])
        #expect(saved.smokerTarget == 275)
        #expect(saved.smokerRange == 15)
        #expect(model.cook == saved)
    }

    @Test("cleared, then set again to what it was: the clear is sent, then the earlier target is sent again, not skipped")
    func clearThenSet() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = ""

        let cleared = try #require(await edit.save())
        #expect(cleared.smokerTarget == nil)
        #expect(model.cook?.smokerTarget == nil)

        edit.smokerTarget = "225"
        let restored = try #require(await edit.save())

        #expect(targets.all == [Self.targets(nil), Self.targets(225)])
        #expect(ranges.all.isEmpty)
        #expect(restored.smokerTarget == 225)
        #expect(model.cook == restored)
        #expect(await edit.save() == restored)
        #expect(targets.all.count == 2)
    }

    @Test("nothing changed: nothing is sent and the cook comes back; a cook with no range is not given the 25 it shows")
    func unchanged() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let edit = try #require(model.editTargets())
        #expect(await edit.save() == Self.active)

        let none = { var cook = Self.active; cook.smokerRange = nil; return cook }()
        let (_, _, _, unset) = await CookDetailModelTests.detail(Self.api(
            targets: targets, ranges: ranges, get: { _ in .ok(.init(body: .json(none))) }
        ))
        #expect(await try #require(unset.editTargets()).save() == none)

        #expect(targets.all.isEmpty)
        #expect(ranges.all.isEmpty)
    }

    @Test("an invalid range blocks Save: its message, nothing sent, the changed target included", arguments: ["", "0", "-5", "201", "wide"])
    func invalid(value: String) async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"
        edit.smokerRange = value

        #expect(await edit.save() == nil)

        #expect(edit.rangeError == SmokerValidation.rangeMessage)
        #expect(edit.fieldError == nil)
        #expect(targets.all.isEmpty)
        #expect(ranges.all.isEmpty)

        edit.smokerRange = "20"
        _ = try #require(await edit.save())
        #expect(edit.rangeError == nil)
        #expect(ranges.all == [RangeBody(smokerRange: 20)])
    }

    @Test("409 COOK_NOT_ACTIVE on the range: says the cook has ended, and the screen reads the cook again")
    func notActive() async throws {
        let ended = Box(false)
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(
            get: { _ in
                var cook = Self.active
                if ended.value { cook.status = .completed }
                return .ok(.init(body: .json(cook)))
            },
            range: { _ in .conflict(.init(body: .json(F.error(.cookNotActive, "not running", "req-409")))) }
        ))
        let edit = try #require(model.editTargets())
        ended.value = true
        edit.smokerRange = "15"

        #expect(await edit.save() == nil)

        #expect(edit.problem == APIProblem(
            status: 409, code: "COOK_NOT_ACTIVE", message: EditTargetsModel.notActiveMessage, requestID: "req-409"
        ))
        #expect(model.cook?.status == .completed)
        #expect(model.editTargets() == nil)
    }

    @Test("the targets saved, the range refused: the saved target shows, the form stays; a retry sends only the range")
    func rangeRefused() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let refuse = Box(true)
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(
            targets: targets, ranges: ranges,
            range: { body in
                if refuse.value { return .badRequest(.init(body: .json(F.error(.validationError, "smokerRange is too wide", "req-400")))) }
                var saved = Self.active
                saved.smokerTarget = 275
                saved.smokerRange = body.smokerRange
                return .ok(.init(body: .json(saved)))
            }
        ))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"
        edit.smokerRange = "30"

        #expect(await edit.save() == nil)
        #expect(model.cook?.smokerTarget == 275)
        #expect(edit.problem?.status == 400)
        #expect(edit.problem?.requestID == "req-400")

        refuse.value = false
        let saved = try #require(await edit.save())

        #expect(targets.all == [Self.targets(275)])
        #expect(ranges.all == [RangeBody(smokerRange: 30), RangeBody(smokerRange: 30)])
        #expect(saved.smokerRange == 30)
        #expect(model.cook == saved)
        #expect(edit.problem == nil)
    }

    @Test("the targets refused: the range is not sent; a retry sends both, in order")
    func targetsRefused() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let refuse = Box(true)
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(
            targets: targets, ranges: ranges,
            update: { body in
                if refuse.value { return .internalServerError(.init(body: .json(F.error(.internalServerError, "boom")))) }
                var saved = Self.active
                saved.smokerTarget = body.smokerTarget
                return .ok(.init(body: .json(saved)))
            }
        ))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"
        edit.smokerRange = "30"

        #expect(await edit.save() == nil)
        #expect(edit.problem?.status == 500)
        #expect(targets.all == [Self.targets(275)])
        #expect(ranges.all.isEmpty)
        #expect(model.cook?.smokerTarget == 225)

        refuse.value = false
        let saved = try #require(await edit.save())

        #expect(targets.all == [Self.targets(275), Self.targets(275)])
        #expect(ranges.all == [RangeBody(smokerRange: 30)])
        #expect(saved.smokerRange == 30)
        #expect(model.cook == saved)
        #expect(edit.problem == nil)
    }

    @Test("a thrown send: the problem shows, nothing after it is sent")
    func thrown() async throws {
        let ranges = Recorder<RangeBody>()
        var api = Self.api(ranges: ranges)
        api.updateCookTargetsHandler = { _ in throw URLError(.notConnectedToInternet) }
        let (_, _, _, model) = await CookDetailModelTests.detail(api)
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "275"
        edit.smokerRange = "30"

        #expect(await edit.save() == nil)

        #expect(edit.problem != nil)
        #expect(ranges.all.isEmpty)
        #expect(!edit.saving)
    }

    @Test("on a celsius device: the target and range filled, checked and labelled in °C, sent in °F; unchanged as shown sends nothing")
    func celsius() async throws {
        let targets = Recorder<TargetsBody>()
        let ranges = Recorder<RangeBody>()
        let (session, _, _, model) = await CookDetailModelTests.detail(Self.api(targets: targets, ranges: ranges))
        let cook = try #require(model.cook)
        let edit = EditTargetsModel(cook: cook, unit: .celsius, session: session, onSaved: { _ in }, onNotActive: {})
        #expect(edit.smokerTarget == "107.2")
        #expect(edit.smokerRange == "13.9")

        #expect(await edit.save() == cook)
        #expect(targets.all.isEmpty)
        #expect(ranges.all.isEmpty)

        edit.smokerTarget = "540"
        #expect(await edit.save() == nil)
        #expect(edit.fieldError == "Smoker target must be a number from -17.8 °C to 537.8 °C.")
        #expect(targets.all.isEmpty)

        edit.smokerTarget = "100"
        _ = await edit.save()
        #expect(edit.fieldError == nil)
        #expect(targets.all == [Self.targets(212)])
        #expect(ranges.all.isEmpty)

        edit.smokerRange = "112"
        #expect(await edit.save() == nil)
        #expect(edit.rangeError == "Smoker range must be a number above 0 °C and at most 111.1 °C.")

        edit.smokerRange = "10"
        _ = await edit.save()
        #expect(ranges.all == [RangeBody(smokerRange: 18)])
    }

    @Test("401 on the range ends the session")
    func unauthorized() async throws {
        let (session, _, _, model) = await CookDetailModelTests.detail(Self.api(
            range: { _ in .unauthorized(DeviceFixtures.unauthorized) }
        ))
        let edit = try #require(model.editTargets())
        edit.smokerRange = "15"

        #expect(await edit.save() == nil)

        #expect(session.state == DeviceFixtures.ended)
    }
}

@Suite("Smoker Target step line")
struct SmokerTargetStepsTests {
    static let start = Date(timeIntervalSince1970: 1_700_000_000)

    static func at(_ minutes: Double) -> Date { start.addingTimeInterval(minutes * 60) }

    static let series = ChartSeries(rows: [ChartRow(t: at(0)), ChartRow(t: at(30)), ChartRow(t: at(90))], lines: [])

    static let changes: [Components.Schemas.SmokerTargetChange] = [
        .init(temperature: 275, setAt: at(45)),
        .init(temperature: 225, setAt: at(0))
    ]

    @Test("one step per change, oldest first, held to the chart's last row")
    func steps() {
        #expect(Self.series.smokerTargetSteps(Self.changes, current: 275, unit: .fahrenheit) == [
            SmokerTargetStep(t: Self.at(0), value: 225),
            SmokerTargetStep(t: Self.at(45), value: 275),
            SmokerTargetStep(t: Self.at(90), value: 275)
        ])
    }

    @Test("in the device's unit")
    func celsius() {
        let steps = Self.series.smokerTargetSteps([.init(temperature: 212, setAt: Self.at(0))], current: 212, unit: .celsius)
        #expect(steps.map(\.value) == [100, 100])
    }

    @Test("a cleared Smoker Target ends the line at its last change; none set, no line")
    func cleared() {
        #expect(Self.series.smokerTargetSteps(Self.changes, current: nil, unit: .fahrenheit).map(\.t) == [Self.at(0), Self.at(45)])
        #expect(Self.series.smokerTargetSteps([], current: nil, unit: .fahrenheit).isEmpty)
    }

    @Test("a change after the last row is not held back to it")
    func lateChange() {
        let steps = Self.series.smokerTargetSteps([.init(temperature: 250, setAt: Self.at(120))], current: 250, unit: .fahrenheit)
        #expect(steps == [SmokerTargetStep(t: Self.at(120), value: 250)])
    }
}

@Suite("DefaultSmokerRangeModel")
@MainActor
struct DefaultSmokerRangeModelTests {
    typealias Body = Components.Schemas.PutUserProfileRequest

    static func profile(
        bodies: Recorder<Body> = Recorder(),
        stored: Double? = nil,
        put: @escaping @Sendable (Body) throws -> Operations.PutUserProfile.Output = { body in
            var user = try StubAPI.user(name: body.name)
            user.preferences.defaultSmokerRange = body.preferences?.additionalProperties.value["defaultSmokerRange"] as? Double
            return .ok(.init(body: .json(user)))
        }
    ) async -> (SessionModel, ProfileModel) {
        var api = StubAPI()
        api.getUserProfileHandler = { _ in
            var user = try StubAPI.user(name: "Pat")
            user.preferences.defaultSmokerRange = stored
            return .ok(.init(body: .json(user)))
        }
        api.putUserProfileHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            return try put(body)
        }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let profile = ProfileModel(session: session)
        await profile.load()
        return (session, profile)
    }

    @Test("25 until the Owner sets one; the stored one once read")
    func shown() async throws {
        let (_, unset) = await Self.profile()
        #expect(unset.defaultSmokerRange == 25)
        #expect(try #require(unset.editDefaultSmokerRange()).smokerRange == "25")

        let (_, set) = await Self.profile(stored: 15)
        #expect(set.defaultSmokerRange == 15)
        #expect(try #require(set.editDefaultSmokerRange()).smokerRange == "15")
    }

    @Test("save sends the name, the email and only defaultSmokerRange; the profile shows the saved value")
    func save() async throws {
        let bodies = Recorder<Body>()
        let (_, profile) = await Self.profile(bodies: bodies)
        let edit = try #require(profile.editDefaultSmokerRange())
        edit.smokerRange = " 12.5 "

        let saved = try #require(await edit.save())

        let body = try #require(bodies.all.first)
        #expect(bodies.all.count == 1)
        #expect(body.name == "Pat")
        #expect(body.email == "pat@example.test")
        #expect(body.preferences?.additionalProperties.value.keys.sorted() == ["defaultSmokerRange"])
        #expect(saved.preferences.defaultSmokerRange == 12.5)
        #expect(profile.defaultSmokerRange == 12.5)
        #expect(profile.state == .loaded(displayName: "Pat"))
        #expect(edit.problem == nil)
    }

    @Test("a wrong range says so and sends nothing")
    func validation() async throws {
        let bodies = Recorder<Body>()
        let (_, profile) = await Self.profile(bodies: bodies)
        let edit = try #require(profile.editDefaultSmokerRange())
        edit.smokerRange = "250"

        #expect(await edit.save() == nil)

        #expect(edit.rangeError == SmokerValidation.rangeMessage)
        #expect(bodies.all.isEmpty)
    }

    @Test("a refused save keeps the form with the API's problem; 401 ends the session")
    func refused() async throws {
        let (_, profile) = await Self.profile(put: { _ in
            .badRequest(.init(body: .json(CookFixtures.error(.validationError, "defaultSmokerRange is invalid", "req-400"))))
        })
        let edit = try #require(profile.editDefaultSmokerRange())
        #expect(await edit.save() == nil)
        #expect(edit.problem?.status == 400)
        #expect(edit.problem?.requestID == "req-400")
        #expect(profile.defaultSmokerRange == 25)

        let (session, signedOut) = await Self.profile(put: { _ in .unauthorized(DeviceFixtures.unauthorized) })
        let ended = try #require(signedOut.editDefaultSmokerRange())
        #expect(await ended.save() == nil)
        #expect(session.state == DeviceFixtures.ended)
    }

    @Test("a stored profile can be edited; while loading or after a failed load there is nothing to edit")
    func editable() async throws {
        let (_, loaded) = await Self.profile()
        #expect(loaded.canEditDefaultSmokerRange)

        var api = StubAPI()
        api.getUserProfileHandler = { _ in throw URLError(.notConnectedToInternet) }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let failed = ProfileModel(session: session)
        #expect(!failed.canEditDefaultSmokerRange) // still loading
        #expect(failed.editDefaultSmokerRange() == nil)
        await failed.load()
        #expect(!failed.canEditDefaultSmokerRange)
        #expect(failed.editDefaultSmokerRange() == nil)
    }

    static let owner = SignedInAccount(displayName: "Owner Name", email: "owner@example.test")

    /// The Owner signed in as `owner`, with no MeatGeek profile (GET
    /// /users/me 404); PUT /users/me answers `put`.
    static func noProfile(
        bodies: Recorder<Body> = Recorder(),
        account: SignedInAccount = owner,
        put: @escaping @Sendable (Body) throws -> Operations.PutUserProfile.Output = { body in
            var user = try StubAPI.user(name: body.name)
            user.email = body.email
            user.preferences.defaultSmokerRange = body.preferences?.additionalProperties.value["defaultSmokerRange"] as? Double
            return .created(.init(body: .json(user)))
        }
    ) async -> (SessionModel, ProfileModel) {
        var api = StubAPI()
        api.getUserProfileHandler = { _ in .notFound(.init(body: .json(CookFixtures.error(.userNotFound, "User not found")))) }
        api.putUserProfileHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            return try put(body)
        }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: account), api: api)
        await session.restore()
        let profile = ProfileModel(session: session)
        await profile.load()
        return (session, profile)
    }

    @Test("no profile (404): ± 25 °F is offered; saving 15 creates the profile with the account's name and email (#546)")
    func noProfileCreates() async throws {
        let bodies = Recorder<Body>()
        let (_, profile) = await Self.noProfile(bodies: bodies)
        #expect(profile.state == .noProfile(displayName: "Owner Name"))
        #expect(profile.canEditDefaultSmokerRange)
        #expect(profile.defaultSmokerRange == 25)
        let edit = try #require(profile.editDefaultSmokerRange())
        #expect(edit.smokerRange == "25")
        edit.smokerRange = "15"

        let saved = try #require(await edit.save())

        let body = try #require(bodies.all.first)
        #expect(bodies.all.count == 1)
        #expect(body.name == "Owner Name")
        #expect(body.email == "owner@example.test")
        #expect(body.preferences?.additionalProperties.value.keys.sorted() == ["defaultSmokerRange"])
        #expect(body.preferences?.additionalProperties.value["defaultSmokerRange"] as? Double == 15)
        #expect(saved.preferences.defaultSmokerRange == 15)
        #expect(profile.user == saved)
        #expect(profile.defaultSmokerRange == 15)
        #expect(profile.state == .loaded(displayName: "Owner Name"))
        #expect(edit.problem == nil)
    }

    @Test("no profile (404): a refused create shows its reason and leaves the menu as it was")
    func noProfileRefused() async throws {
        let (_, profile) = await Self.noProfile(put: { _ in
            .badRequest(.init(body: .json(CookFixtures.error(.validationError, "email: Must be a valid email address", "req-400"))))
        })
        let edit = try #require(profile.editDefaultSmokerRange())
        edit.smokerRange = "15"

        #expect(await edit.save() == nil)

        #expect(edit.problem?.status == 400)
        #expect(edit.problem?.requestID == "req-400")
        #expect(edit.problem?.text.contains("email: Must be a valid email address") == true)
        #expect(profile.user == nil)
        #expect(profile.state == .noProfile(displayName: "Owner Name"))
        #expect(profile.defaultSmokerRange == 25)
        #expect(profile.canEditDefaultSmokerRange)
    }

    @Test("no profile (404) and an account with no email: the save is sent with a blank email, so the API's 400 says why")
    func noProfileNoEmail() async throws {
        let bodies = Recorder<Body>()
        let (_, profile) = await Self.noProfile(
            bodies: bodies,
            account: SignedInAccount(displayName: "Owner Name"),
            put: { _ in .badRequest(.init(body: .json(CookFixtures.error(.validationError, "email: Must be a valid email address", "req-400")))) }
        )
        let edit = try #require(profile.editDefaultSmokerRange())

        #expect(await edit.save() == nil)

        #expect(try #require(bodies.all.first).email == "")
        #expect(edit.problem?.status == 400)
        #expect(profile.state == .noProfile(displayName: "Owner Name"))
    }
}

@Suite("Smoker Ready Notification")
struct SmokerReadyNotificationTests {
    /// `payloadOf` in apps/api/src/functions/cooks/notifications/wording.ts
    /// for Smoker Ready: a title, the cook, no category and no Milestone.
    nonisolated(unsafe) static let payload: [AnyHashable: Any] = [
        "aps": [
            "alert": ["title": "Sunday brisket: Smoker ready at 228 °F"],
            "sound": "default",
            "interruption-level": "time-sensitive",
            "thread-id": "c1"
        ] as [String: Any],
        "cookId": "c1"
    ]

    @Test("tapping it opens its cook; it offers no Acknowledge, since it has no Milestone")
    func opensItsCook() {
        #expect(AlertPayload.cookID(in: Self.payload) == "c1")
        #expect(AlertPayload.milestone(in: Self.payload) == nil)
    }
}

@Suite("UI test mode's Smoker Target, Smoker Range and default range")
@MainActor
struct StubSmokerTests {
    static func started(_ cooks: StubCooks, id: String = CookValidationTests.id, target: Double? = 225) async throws -> Cook {
        let request = Components.Schemas.StartCookRequest(id: id, name: "UI", deviceId: StubDevices.connectedID, smokerTarget: target)
        guard case .created(let created) = await cooks.start(.init(body: .json(request))) else {
            throw StubSmokerError.notStarted
        }
        return try created.body.json
    }

    enum StubSmokerError: Error { case notStarted }

    @Test("with no profile, GET /users/me is 404 and PUT creates it (201) with the name and email trimmed; then PUT replaces (200) (#546)")
    func createsProfile() async throws {
        let profile = StubProfile(user: nil) { _ in }
        guard case .notFound = await profile.get() else {
            Issue.record("a missing profile was not 404")
            return
        }

        func put(name: String, email: String) async -> Operations.PutUserProfile.Output {
            await profile.put(.init(body: .json(.init(name: name, email: email))))
        }
        for (name, email, message) in [
            ("  ", "pat@example.test", "name must be 1-100 non-blank characters"),
            (String(repeating: "n", count: 101), "pat@example.test", "name must be 1-100 non-blank characters"),
            ("Pat", "", "email must be a valid address of at most 254 characters"),
            ("Pat", "pat@example", "email must be a valid address of at most 254 characters"),
            ("Pat", "p t@example.test", "email must be a valid address of at most 254 characters"),
        ] {
            guard case .badRequest(let refused) = await put(name: name, email: email) else {
                Issue.record("\(name) / \(email) was accepted")
                return
            }
            #expect(try refused.body.json.message == message)
        }
        guard case .notFound = await profile.get() else {
            Issue.record("a refused put created the profile")
            return
        }

        guard case .created(let created) = await put(name: " Pat ", email: " pat@example.test ") else {
            Issue.record("the first put did not create the profile")
            return
        }
        #expect(try created.body.json.name == "Pat")
        #expect(try created.body.json.email == "pat@example.test")
        guard case .ok(let read) = await profile.get() else {
            Issue.record("the created profile was not read back")
            return
        }
        #expect(try read.body.json.name == "Pat")
        guard case .ok = await put(name: "Pat", email: "pat@example.test") else {
            Issue.record("the second put did not replace the profile")
            return
        }
    }

    @Test("a cook starts with the Owner's default range once PUT /users/me sets it, else ± 25 °F; a range out of bounds is 400")
    func defaultRange() async throws {
        let devices = StubDevices(now: { fixedNow })
        let cooks = StubCooks(now: { fixedNow }, devices: devices)
        let profile = StubProfile(user: try StubAPI.user(name: "Pat")) { range in
            await cooks.setOwnerDefaultSmokerRange(range)
        }
        #expect(try await Self.started(cooks).smokerRange == 25)
        _ = await cooks.stop(.init(path: .init(cookId: CookValidationTests.id)))

        func put(_ range: Double) async throws -> Operations.PutUserProfile.Output {
            await profile.put(.init(body: .json(.init(
                name: "Pat", email: "pat@example.test",
                preferences: .init(additionalProperties: try OpenAPIObjectContainer(unvalidatedValue: ["defaultSmokerRange": range]))
            ))))
        }
        guard case .badRequest = try await put(201) else {
            Issue.record("201 was accepted")
            return
        }
        guard case .ok(let ok) = try await put(15) else {
            Issue.record("15 was refused")
            return
        }
        #expect(try ok.body.json.preferences.defaultSmokerRange == 15)
        guard case .ok(let read) = await profile.get() else { return }
        #expect(try read.body.json.preferences.defaultSmokerRange == 15)

        #expect(try await Self.started(cooks, id: "22222222-2222-4222-8222-222222222222").smokerRange == 15)
    }

    @Test("PUT smoker-target and smoker-range: the API's bounds; a new target joins the history and resets Smoker Ready")
    func routes() async throws {
        let devices = StubDevices(now: { fixedNow })
        let cooks = StubCooks(now: { fixedNow }, devices: devices)
        let cook = try await Self.started(cooks)
        let path = Operations.UpdateSmokerTarget.Input.Path(cookId: cook.id)
        guard case .badRequest = await cooks.updateSmokerTarget(.init(path: path, body: .json(.init(smokerTarget: 1000.5)))) else {
            Issue.record("1000.5 was accepted")
            return
        }
        guard case .badRequest = await cooks.updateSmokerRange(.init(path: .init(cookId: cook.id), body: .json(.init(smokerRange: 200.5)))) else {
            Issue.record("200.5 was accepted")
            return
        }
        guard case .ok(let ok) = await cooks.updateSmokerTarget(.init(path: path, body: .json(.init(smokerTarget: 250)))) else {
            Issue.record("250 was refused")
            return
        }
        let saved = try ok.body.json
        #expect(saved.smokerTarget == 250)
        #expect(saved.smokerTargets?.map(\.temperature) == [225, 250])
        #expect(saved.smokerReady?.state == .pending)
        guard case .ok(let ranged) = await cooks.updateSmokerRange(.init(path: .init(cookId: cook.id), body: .json(.init(smokerRange: 15)))) else {
            Issue.record("15 was refused")
            return
        }
        #expect(try ranged.body.json.smokerRange == 15)
    }
}
