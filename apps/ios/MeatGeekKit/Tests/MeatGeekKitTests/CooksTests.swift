import Foundation
import HTTPTypes
import MeatGeekAPI
import OpenAPIRuntime
import Testing
@testable import MeatGeekKit

/// The cooks screens' logic, on `StubAPI` and a fixed clock. Mirrors the web
/// app's specs in apps/web/src/cooks. Every step is awaited; no test reads
/// the wall clock.

// MARK: - Validation and text

@Suite("Start cook validation and request")
struct CookValidationTests {
    nonisolated static let id = "0b6f1d2e-6a51-4c3e-9f6e-8a1d2c3b4a5f"

    @Test("a minimal valid input passes")
    func minimal() {
        #expect(CookValidation.validate(StartCookInput(name: "Ribs")).isEmpty)
    }

    @Test("every message: name required and too long, the Smoker Target's range")
    func messages() {
        #expect(CookValidation.validate(StartCookInput(name: " ", smokerTarget: "-1")) == StartCookFieldErrors(
            name: "Name is required.",
            smokerTarget: "Smoker target must be a number from 0 to 1000."
        ))
        #expect(CookValidation.validate(StartCookInput(name: String(repeating: "x", count: 101))).name
            == "Name must be at most 100 characters.")
    }

    @Test("Smoker Target: 0 to 1000; anything but a finite number is rejected", arguments: [
        ("0", true), ("1000", true), ("225.5", true), ("-0.1", false), ("1001", false),
        ("hot", false), ("1,000", false), ("inf", false), ("nan", false), ("  ", true),
    ])
    func smokerTarget(value: String, valid: Bool) {
        let errors = CookValidation.validate(StartCookInput(name: "a", smokerTarget: value))
        #expect(errors.smokerTarget == (valid ? nil : CookValidation.smokerTargetMessage))
    }

    @Test("the body: trimmed name, parsed Smoker Target, no Cuts")
    func request() {
        let body = CookValidation.request(id: Self.id, deviceID: "meatgeek3", input: StartCookInput(
            name: " Ribs ", smokerTarget: " 225 "
        ))
        #expect(body == Components.Schemas.StartCookRequest(
            id: Self.id, name: "Ribs", deviceId: "meatgeek3", smokerTarget: 225
        ))
    }

    @Test("a blank Smoker Target is left out")
    func blanks() {
        let body = CookValidation.request(id: Self.id, deviceID: "d", input: StartCookInput(name: "a", smokerTarget: " "))
        #expect(body.smokerTarget == nil)
        #expect(body.cuts == nil)
        #expect(body.notes == nil)
    }

    @Test("a cook's Cuts convert back to CutInputs, Milestones' state left out")
    func cutInputs() {
        var cut = CookFixtures.cut(._2, milestones: [(160, .reached, fixedNow), (203, .pending, nil)])
        cut.milestones[1].smokerTarget = 275
        #expect(CookValidation.cutInputs([cut]) == [.init(
            id: "cut-1", name: "Brisket", meatType: "beef", weight: 12, foodPort: ._2,
            milestones: [
                .init(id: "cut-1-m1", temperature: 160, action: "pull"),
                .init(id: "cut-1-m2", temperature: 203, action: "pull", smokerTarget: 275),
            ]
        )])
        #expect(CookValidation.cutInputs(nil) == [])
    }
}

@Suite("Cook text")
struct CookTextTests {
    @Test("elapsed is H:MM:SS and never negative", arguments: [
        (0.0, "0:00:00"), (3_723.999, "1:02:03"), (30.0 * 3600, "30:00:00"), (-5.0, "0:00:00"), (59.9, "0:00:59"),
    ])
    func elapsed(seconds: Double, text: String) {
        #expect(CookText.elapsed(seconds) == text)
    }

    @Test("status and temperature")
    func words() {
        #expect(CookText.status(.active) == "Active")
        #expect(CookText.status(.completed) == "Completed")
        #expect(CookText.temperature(225) == "225 °F")
        #expect(CookText.temperature(202.5) == "202.5 °F")
    }

    @Test("a date and time in the given locale and time zone")
    func dateTime() {
        let text = CookText.dateTime(fixedNow, locale: Locale(identifier: "en_US"), timeZone: TimeZone(identifier: "UTC")!)
        #expect(text.contains("Nov 22, 2026"))
        #expect(text.contains("6:00"))
    }
}

// MARK: - Fixtures

/// Records values from any task.
final class Recorder<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Value] = []
    func record(_ value: Value) { lock.withLock { values.append(value) } }
    var all: [Value] { lock.withLock { values } }
}

/// Holds a value a test changes between calls.
final class Box<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value
    init(_ value: Value) { stored = value }
    var value: Value {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
        // Holds the lock for the whole read-modify-write, so `box.value += 1`
        // from handlers running at once loses no update.
        _modify {
            lock.lock()
            defer { lock.unlock() }
            yield &stored
        }
    }
}

enum CookFixtures {
    typealias Query = Operations.ListCooks.Input.Query

    static func cook(
        _ id: String, device: String = "box", status: Components.Schemas.CookStatus = .completed,
        name: String? = nil, started: Date = before(7200)
    ) -> Cook {
        Cook(
            id: id, userId: "tid:oid", deviceId: device, name: name ?? "Cook \(id)", status: status,
            startTime: started, endTime: status == .active ? nil : started.addingTimeInterval(3600)
        )
    }

    /// A Cut on `port` with one Milestone per `(temperature, state, reachedAt)`.
    static func cut(
        _ port: Components.Schemas.FoodPort = ._1, id: String = "cut-1",
        milestones: [(Double, Components.Schemas.MilestoneState, Date?)] = [(203, .pending, nil)]
    ) -> Components.Schemas.Cut {
        .init(
            id: id, name: "Brisket", meatType: "beef", weight: 12, foodPort: port,
            milestones: milestones.enumerated().map { index, m in
                .init(id: "\(id)-m\(index + 1)", temperature: m.0, action: "pull", state: m.1, reachedAt: m.2)
            }
        )
    }

    static func page(_ cooks: [Cook], token: String? = nil) -> Operations.ListCooks.Output {
        .ok(.init(body: .json(.init(cooks: cooks, limit: 20, hasMore: token != nil, continuationToken: token))))
    }

    static func error(_ code: Components.Schemas.ErrorCode, _ message: String, _ requestID: String = "req-1")
        -> Components.Schemas.ErrorResponse {
        .init(error: code, message: message, requestId: requestID)
    }

    /// A stub whose devices are box and kettle, whose active-cook lookup
    /// (`status=active&limit=100`) answers `active`, and whose cook list
    /// answers `list(query)`, recording the list's queries.
    static func api(
        queries: Recorder<Query> = Recorder(),
        active: [Cook] = [],
        list: @escaping @Sendable (Query) async -> Operations.ListCooks.Output = { _ in page([]) }
    ) -> StubAPI {
        var api = StubAPI()
        api.getDevicesHandler = { _ in .ok(.init(body: .json(.init(devices: [DeviceFixtures.box, DeviceFixtures.kettle])))) }
        api.listCooksHandler = { input in
            if input.query.status == .active && input.query.limit == 100 {
                return .ok(.init(body: .json(.init(cooks: active, limit: 100, hasMore: false))))
            }
            queries.record(input.query)
            return await list(input.query)
        }
        return api
    }

    /// A signed-in session over `api` with its devices read, and a cooks
    /// model on `fixedNow` that has not started.
    @MainActor
    static func models(_ api: StubAPI) async -> (SessionModel, DevicesModel, CooksModel) {
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { fixedNow })
        await devices.start()
        return (session, devices, CooksModel(devices: devices, now: { fixedNow }))
    }
}

/// Lets a test hold a stub call until it says so, and know it has started.
final class Gate: @unchecked Sendable {
    private let entered: AsyncStream<Void>
    private let enteredContinuation: AsyncStream<Void>.Continuation
    private let released: AsyncStream<Void>
    private let releasedContinuation: AsyncStream<Void>.Continuation

    init() {
        (entered, enteredContinuation) = AsyncStream.makeStream()
        (released, releasedContinuation) = AsyncStream.makeStream()
    }

    /// In the stub: say the call started, then wait for `open()`.
    func pass() async {
        enteredContinuation.yield()
        for await _ in released { return }
    }

    /// In the test: wait until the stub call has started.
    func waitUntilEntered() async {
        for await _ in entered { return }
    }

    func open() { releasedContinuation.yield() }
}

// MARK: - CooksModel

@Suite("CooksModel")
@MainActor
struct CooksModelTests {
    typealias F = CookFixtures

    @Test("page one: GET /cooks?limit=20 with no filters or token; newest first as the API sends them")
    func firstPage() async {
        let queries = Recorder<F.Query>()
        let cooks = [F.cook("c2"), F.cook("c1", device: "kettle")]
        let (_, _, model) = await F.models(F.api(queries: queries) { _ in F.page(cooks) })
        await model.start()

        #expect(queries.all == [.init(limit: 20)])
        #expect(model.list == .loaded(cooks: cooks, continuationToken: nil, hasMore: false))
        #expect(model.deviceName(for: "box") == "Brisket Box")
        #expect(model.deviceName(for: "kettle") == "Kettle")
        #expect(model.deviceName(for: "gone") == "gone")
        await model.start()
        #expect(queries.all.count == 1)
    }

    @Test("Load more sends the previous page's token and appends; hasMore false ends it")
    func loadMore() async {
        let queries = Recorder<F.Query>()
        let first = (1...20).map { F.cook("p1-\($0)") }
        let second = [F.cook("p2-1"), F.cook("p2-2")]
        let (_, _, model) = await F.models(F.api(queries: queries) { query in
            query.continuationToken == "t1" ? F.page(second) : F.page(first, token: "t1")
        })
        await model.start()
        #expect(model.hasMore)

        await model.loadMore()

        #expect(queries.all == [.init(limit: 20), .init(limit: 20, continuationToken: "t1")])
        #expect(model.cooks.map(\.id) == first.map(\.id) + second.map(\.id))
        #expect(!model.hasMore)
        #expect(!model.loadingMore)
        await model.loadMore()
        #expect(queries.all.count == 2)
    }

    @Test("a failed Load more keeps the list and says why apart from it; trying again appends")
    func loadMoreFails() async {
        let fail = Box(true)
        let first = [F.cook("a")]
        let (_, _, model) = await F.models(F.api { query in
            guard query.continuationToken != nil else { return F.page(first, token: "t1") }
            if fail.value {
                return .internalServerError(.init(body: .json(F.error(.internalServerError, "Boom", "req-500"))))
            }
            return F.page([F.cook("b")])
        })
        await model.start()

        await model.loadMore()
        #expect(model.list == .loaded(cooks: first, continuationToken: "t1", hasMore: true))
        #expect(model.moreProblem == APIProblem(status: 500, code: "INTERNAL_SERVER_ERROR", message: "Boom", requestID: "req-500"))

        fail.value = false
        await model.loadMore()
        #expect(model.moreProblem == nil)
        #expect(model.cooks.map(\.id) == ["a", "b"])
    }

    @Test("the device and status filters go to the API as query parameters, from page one")
    func filters() async {
        let queries = Recorder<F.Query>()
        let (_, _, model) = await F.models(F.api(queries: queries) { _ in F.page([F.cook("x")], token: "t1") })
        await model.start()
        await model.loadMore()

        await model.setDeviceFilter("kettle")
        await model.setStatusFilter(.active)
        await model.setStatusFilter(.active)
        await model.clearFilters()

        #expect(queries.all == [
            .init(limit: 20),
            .init(limit: 20, continuationToken: "t1"),
            .init(deviceId: "kettle", limit: 20),
            .init(deviceId: "kettle", status: .active, limit: 20),
            .init(limit: 20),
        ])
        #expect(!model.isFiltered)
    }

    @Test("empty: the no-cooks message; filtered and empty: the filters message")
    func empty() async {
        let (_, _, model) = await F.models(F.api { _ in F.page([]) })
        await model.start()
        #expect(model.list == .loaded(cooks: [], continuationToken: nil, hasMore: false))
        #expect(model.emptyText == "You have no cooks yet. Start one with Start a cook (+).")
        await model.setStatusFilter(.completed)
        #expect(model.emptyText == "No cooks match these filters.")
    }

    @Test("a failed list shows the API's message and request id")
    func listFails() async {
        let (_, _, model) = await F.models(F.api { _ in
            .badRequest(.init(body: .json(F.error(.validationError, "status is invalid", "req-400"))))
        })
        await model.start()
        #expect(model.list == .failed(APIProblem(
            status: 400, code: "VALIDATION_ERROR", message: "status is invalid", requestID: "req-400"
        )))
    }

    @Test("pull to refresh starts again at page one")
    func refresh() async {
        let queries = Recorder<F.Query>()
        let (_, _, model) = await F.models(F.api(queries: queries) { query in
            query.continuationToken == nil ? F.page([F.cook("a")], token: "t1") : F.page([F.cook("b")])
        })
        await model.start()
        await model.loadMore()
        await model.refresh()
        #expect(queries.all.last == .init(limit: 20))
        #expect(model.cooks.map(\.id) == ["a"])
        #expect(model.hasMore)
    }

    @Test("a page for an old filter is dropped, not shown")
    func stalePage() async {
        let gate = Gate()
        let (_, _, model) = await F.models(F.api { query in
            if query.deviceId == nil {
                await gate.pass()
                return F.page([F.cook("all")])
            }
            return F.page([F.cook("kettle-only", device: "kettle")])
        })
        let first = Task { await model.start() }
        await gate.waitUntilEntered()

        await model.setDeviceFilter("kettle")
        gate.open()
        await first.value

        #expect(model.cooks.map(\.id) == ["kettle-only"])
    }

    @Test("a refresh cancelled mid-request shows no error and keeps the list; the next refresh shows page one (#492)")
    func refreshCancelled() async {
        let gate = Gate()
        let calls = Calls()
        var api = F.api { _ in
            calls.record("list")
            return F.page([F.cook("c\(calls.count("list"))")])
        }
        let plain = api.listCooksHandler
        api.listCooksHandler = { input in
            if input.query.limit == CooksModel.pageSize, calls.count("list") == 1, calls.count("held") == 0 {
                calls.record("held")
                await gate.pass()
                if Task.isCancelled { throw URLError(.cancelled) }
            }
            return try await plain(input)
        }
        let (_, _, model) = await F.models(api)
        await model.start()

        let pull = Task { await model.refresh() }
        await gate.waitUntilEntered()
        pull.cancel()
        await pull.value
        #expect(model.list == .loaded(cooks: [F.cook("c1")], continuationToken: nil, hasMore: false))

        await model.refresh()
        #expect(model.cooks.map(\.id) == ["c2"])
    }

    @Test("a first page whose caller went away still loads for the next caller, read once (#492)")
    func startCallerCancelled() async {
        let gate = Gate()
        let queries = Recorder<F.Query>()
        var api = F.api(queries: queries) { _ in F.page([F.cook("c1")]) }
        let plain = api.listCooksHandler
        api.listCooksHandler = { input in
            if input.query.limit == CooksModel.pageSize {
                await gate.pass()
                // As URLSession answers a request whose task was cancelled.
                if Task.isCancelled { throw URLError(.cancelled) }
            }
            return try await plain(input)
        }
        let (_, _, model) = await F.models(api)

        let gone = Task { await model.start() }
        await gate.waitUntilEntered()
        gone.cancel()
        let shown = Task { await model.start() }
        gate.open()
        await gone.value
        await shown.value

        #expect(model.cooks.map(\.id) == ["c1"])
        #expect(queries.all.count == 1)
    }

    @Test("a filter change whose read is cancelled shows no other filter's list: it says it was interrupted, and Try again reads it (#492)")
    func filterCancelled() async {
        let queries = Recorder<F.Query>()
        let calls = Calls()
        var api = F.api(queries: queries) { query in
            F.page([F.cook(query.deviceId == "kettle" ? "kettle-only" : "c1")])
        }
        let plain = api.listCooksHandler
        api.listCooksHandler = { input in
            if input.query.deviceId == "kettle" {
                calls.record("kettle")
                if calls.count("kettle") == 1 { throw URLError(.cancelled) }
            }
            return try await plain(input)
        }
        let (_, _, model) = await F.models(api)
        await model.start()
        #expect(model.cooks.map(\.id) == ["c1"])

        await model.setDeviceFilter("kettle")
        #expect(model.list == .failed(APIProblem(message: SessionModel.interruptedMessage)))

        await model.refresh()
        #expect(model.cooks.map(\.id) == ["kettle-only"])
    }

    @Test("a cook started or stopped while Load more waits stays when the page arrives, and is not listed twice")
    func applyDuringLoadMore() async {
        let gate = Gate()
        let running = F.cook("running", status: .active)
        let started = F.cook("new", device: "kettle", status: .active, name: "Pork butt", started: fixedNow)
        let (_, devices, model) = await F.models(F.api(active: [running]) { query in
            guard query.continuationToken == "t1" else { return F.page([running, F.cook("p1")], token: "t1") }
            await gate.pass()
            // The new cook shifted the server's pages, so page two repeats p1.
            return F.page([F.cook("p1"), F.cook("p2")])
        })
        await model.start()
        let more = Task { await model.loadMore() }
        await gate.waitUntilEntered()

        var stopped = running
        stopped.status = .completed
        stopped.endTime = fixedNow
        model.apply(stopped)
        model.apply(started)
        gate.open()
        await more.value

        #expect(model.cooks.map(\.id) == ["new", "running", "p1", "p2"])
        #expect(model.cooks.first == started)
        #expect(model.cooks[1] == stopped)
        #expect(!model.hasMore)
        #expect(!model.loadingMore)
        #expect(devices.activeCook(for: DeviceFixtures.box) == nil)
        #expect(devices.activeCook(for: DeviceFixtures.kettle) == started)
    }

    @Test("the device filter's choices: the devices, plus a filtered one that is not among them")
    func deviceOptions() async {
        let (_, _, model) = await F.models(F.api())
        #expect(model.deviceOptions.map(\.id) == ["box", "kettle"])
        await model.setDeviceFilter("released")
        #expect(model.deviceOptions == [
            .init(id: "box", name: "Brisket Box"), .init(id: "kettle", name: "Kettle"),
            .init(id: "released", name: "released"),
        ])
    }

    @Test("a started cook goes on top, a stopped one replaces it, and the devices' active cooks follow")
    func apply() async throws {
        let (_, devices, model) = await F.models(F.api { _ in F.page([F.cook("old")]) })
        await model.start()

        let started = F.cook("new", device: "kettle", status: .active, name: "Pork butt", started: fixedNow)
        model.apply(started)
        #expect(model.cooks.map(\.id) == ["new", "old"])
        #expect(devices.cookingText(for: DeviceFixtures.kettle) == "Cooking: Pork butt")
        #expect(devices.activeCook(for: DeviceFixtures.kettle) == started)

        var stopped = started
        stopped.status = .completed
        stopped.endTime = fixedNow
        model.apply(stopped)
        #expect(model.cooks.map(\.id) == ["new", "old"])
        #expect(model.cooks.first?.status == .completed)
        #expect(devices.activeCook(for: DeviceFixtures.kettle) == nil)
    }

    @Test("a changed cook that no longer matches the filters leaves the list; one that never did stays out")
    func applyFiltered() async {
        let active = F.cook("a", status: .active)
        let (_, _, model) = await F.models(F.api { _ in F.page([active]) })
        await model.setStatusFilter(.active)

        model.apply(F.cook("other", device: "kettle", status: .completed))
        #expect(model.cooks.map(\.id) == ["a"])
        model.apply(F.cook("a", status: .completed))
        #expect(model.cooks.isEmpty)
    }

    @Test("a 401 on the list signs the session out")
    func unauthorized() async {
        let (session, _, model) = await F.models(F.api { _ in .unauthorized(DeviceFixtures.unauthorized) })
        await model.start()
        #expect(session.state == DeviceFixtures.ended)
        #expect(model.list == .loading)
    }

    @Test("a 401 on Load more signs the session out and shows no problem")
    func loadMoreUnauthorized() async {
        let (session, _, model) = await F.models(F.api { query in
            query.continuationToken == nil ? F.page([F.cook("a")], token: "t1") : .unauthorized(DeviceFixtures.unauthorized)
        })
        await model.start()
        await model.loadMore()
        #expect(session.state == DeviceFixtures.ended)
        #expect(model.moreProblem == nil)
    }
}

// MARK: - StartCookModel

@Suite("StartCookModel")
@MainActor
struct StartCookModelTests {
    typealias F = CookFixtures
    nonisolated static let id = "0b6f1d2e-6a51-4c3e-9f6e-8a1d2c3b4a5f"

    static func api(
        bodies: Recorder<Components.Schemas.StartCookRequest>,
        answer: @escaping @Sendable (Components.Schemas.StartCookRequest) -> Operations.StartCook.Output
    ) -> StubAPI {
        var api = F.api { _ in F.page([F.cook("old")]) }
        api.startCookHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            return answer(body)
        }
        return api
    }

    nonisolated static func created(_ body: Components.Schemas.StartCookRequest) -> Cook {
        Cook(
            id: body.id, userId: "tid:oid", deviceId: body.deviceId, name: body.name, status: .active,
            startTime: fixedNow, smokerTarget: body.smokerTarget
        )
    }

    static func form(_ api: StubAPI, device: Device = DeviceFixtures.box) async -> (SessionModel, DevicesModel, CooksModel, StartCookModel) {
        let (session, devices, cooks) = await F.models(api)
        await cooks.start()
        return (session, devices, cooks, StartCookModel(device: device, cooks: cooks) { Self.id })
    }

    @Test("checks the fields before posting")
    func validation() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let (_, _, _, form) = await Self.form(Self.api(bodies: bodies) { .created(.init(body: .json(Self.created($0)))) })
        form.input = StartCookInput(name: " ", smokerTarget: "1001")
        #expect(await form.submit() == nil)
        #expect(form.fieldErrors == StartCookFieldErrors(
            name: "Name is required.", smokerTarget: "Smoker target must be a number from 0 to 1000."
        ))
        #expect(bodies.all.isEmpty)
    }

    @Test("201: posts the form with the intent's id and no Cuts; the lists have the cook", arguments: [201, 200])
    func starts(status: Int) async throws {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let (_, devices, cooks, form) = await Self.form(Self.api(bodies: bodies) { body in
            status == 201 ? .created(.init(body: .json(Self.created(body)))) : .ok(.init(body: .json(Self.created(body))))
        })
        form.input = StartCookInput(name: " Brisket ", smokerTarget: "225")

        let cook = try #require(await form.submit())

        #expect(bodies.all == [.init(id: Self.id, name: "Brisket", deviceId: "box", smokerTarget: 225)])
        #expect(cook.id == Self.id)
        #expect(form.outcome == nil)
        #expect(cooks.cooks.map(\.id) == [Self.id, "old"])
        #expect(devices.cookingText(for: DeviceFixtures.box) == "Cooking: Brisket")
    }

    @Test("the same form sends the same id every time; a new form a new one")
    func idempotencyKey() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let (_, _, cooks, _) = await Self.form(Self.api(bodies: bodies) { _ in
            .internalServerError(.init(body: .json(F.error(.internalServerError, "Boom"))))
        })
        let ids = Recorder<String>()
        let form = StartCookModel(device: DeviceFixtures.box, cooks: cooks) {
            ids.record("made")
            return "id-\(ids.all.count)"
        }
        form.input = StartCookInput(name: "a")
        _ = await form.submit()
        _ = await form.submit()
        let again = StartCookModel(device: DeviceFixtures.box, cooks: cooks) { "id-new" }
        again.input = form.input
        _ = await again.submit()
        #expect(bodies.all.map(\.id) == ["id-1", "id-1", "id-new"])
        #expect(UUID(uuidString: StartCookModel(device: DeviceFixtures.box, cooks: cooks).cookID) != nil)
    }

    @Test("409 COOK_ALREADY_ACTIVE: says so and names the active cook to open")
    func alreadyActive() async {
        let (_, _, _, form) = await Self.form(Self.api(bodies: Recorder()) { _ in
            .conflict(.init(body: .json(.init(
                error: .cookAlreadyActive, message: "Device already has an active cook", requestId: "req-409",
                activeCookId: "active-1"
            ))))
        })
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        #expect(form.outcome == .alreadyActive(activeCookID: "active-1", problem: APIProblem(
            status: 409, code: "COOK_ALREADY_ACTIVE", message: "Device already has an active cook", requestID: "req-409"
        )))
        #expect(StartCookModel.alreadyActiveMessage == "This device already has an active cook.")
    }

    @Test("503 DEVICE_TWIN_UPDATE_FAILED: the cook was saved; Retry resends the same id and body")
    func twinFailed() async throws {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let fail = Box(true)
        let (_, _, cooks, form) = await Self.form(Self.api(bodies: bodies) { body in
            fail.value
                ? .serviceUnavailable(.init(body: .json(.init(
                    error: .deviceTwinUpdateFailed, message: "Twin update failed", cookId: body.id,
                    reason: "iothub_patch_twin_status_412", requestId: "req-503"
                ))))
                : .ok(.init(body: .json(Self.created(body))))
        })
        form.input = StartCookInput(name: "a", smokerTarget: "225")
        #expect(await form.submit() == nil)
        #expect(form.outcome == .twinFailed(cookID: Self.id, problem: APIProblem(
            status: 503, code: "DEVICE_TWIN_UPDATE_FAILED", message: "Twin update failed", requestID: "req-503"
        )))
        #expect(StartCookModel.twinFailedMessage
            == "The cook was saved, but the device was not told about it. Retry to tell the device.")

        fail.value = false
        form.input.name = "changed after the 503"
        let cook = try #require(await form.retry())
        #expect(bodies.all.count == 2)
        #expect(bodies.all[0] == bodies.all[1])
        #expect(cook.name == "a")
        #expect(form.outcome == nil)
        #expect(cooks.cooks.first?.id == Self.id)
    }

    @Test("Retry does nothing unless the last answer was a 503")
    func retryOnlyAfterTwinFailure() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let (_, _, _, form) = await Self.form(Self.api(bodies: bodies) { _ in
            .forbidden(.init(body: .json(F.error(.deviceNotOwned, "Device not owned"))))
        })
        form.input = StartCookInput(name: "a")
        #expect(await form.retry() == nil)
        _ = await form.submit()
        #expect(await form.retry() == nil)
        #expect(bodies.all.count == 1)
    }

    @Test("400, 403, 422 and 500 keep the API's message and request id", arguments: [
        (400, Operations.StartCook.Output.badRequest(.init(body: .json(CookFixtures.error(.validationError, "name is too long"))))),
        (403, .forbidden(.init(body: .json(CookFixtures.error(.deviceNotOwned, "Device not owned"))))),
        (422, .unprocessableContent(.init(body: .json(CookFixtures.error(.cookIdReused, "Cook id reused"))))),
        (500, .internalServerError(.init(body: .json(CookFixtures.error(.internalServerError, "Internal server error"))))),
    ])
    func refused(status: Int, answer: Operations.StartCook.Output) async throws {
        let (_, _, _, form) = await Self.form(Self.api(bodies: Recorder()) { _ in answer })
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        guard case .problem(let problem) = try #require(form.outcome) else {
            Issue.record("expected a problem, got \(String(describing: form.outcome))")
            return
        }
        #expect(problem.status == status)
        #expect(problem.requestID == "req-1")
        #expect(!problem.message.isEmpty)
    }

    @Test("a start that could not be sent says why")
    func offline() async {
        var api = Self.api(bodies: Recorder()) { _ in .undocumented(statusCode: 418, .init()) }
        api.startCookHandler = { _ in throw URLError(.notConnectedToInternet) }
        let (_, _, _, form) = await Self.form(api)
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        guard case .problem(let problem) = form.outcome else {
            Issue.record("expected a problem")
            return
        }
        #expect(problem.status == nil)
    }

    @Test("a start whose request URLSession cancelled, with its caller still waiting, says it was interrupted (#492)")
    func startRequestCancelled() async {
        var api = Self.api(bodies: Recorder()) { _ in .undocumented(statusCode: 418, .init()) }
        api.startCookHandler = { _ in throw URLError(.cancelled) }
        let (_, _, _, form) = await Self.form(api)
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        #expect(form.outcome == .problem(APIProblem(message: SessionModel.interruptedMessage)))
    }

    @Test("a 401 signs the session out")
    func unauthorized() async {
        let (session, _, _, form) = await Self.form(Self.api(bodies: Recorder()) { _ in
            .unauthorized(DeviceFixtures.unauthorized)
        })
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        #expect(session.state == DeviceFixtures.ended)
        #expect(form.outcome == nil)
    }

    // #480: Start sat at "Starting…" with no request at the API.

    /// A form on `clock` over `api`, its first submit running in a task.
    static func hangingForm(
        _ api: StubAPI, clock: VirtualClock
    ) async -> (CooksModel, StartCookModel, Task<Cook?, Never>) {
        let (_, _, cooks) = await F.models(api)
        await cooks.start()
        let form = StartCookModel(device: DeviceFixtures.box, cooks: cooks, makeID: { Self.id }, sleep: clock.sleep)
        form.input = StartCookInput(name: "a", smokerTarget: "225")
        return (cooks, form, Task { await form.submit() })
    }

    @Test("a start that never answers is sent once more with the same id, then says so, within the bound")
    func neverAnswers() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let hang = Hang()
        defer { hang.release() }
        var api = F.api { _ in F.page([F.cook("old")]) }
        api.startCookHandler = { input in
            if case .json(let body) = input.body { bodies.record(body) }
            await hang.forever()
            return .internalServerError(.init(body: .json(F.error(.internalServerError, "late"))))
        }
        let clock = VirtualClock()
        let (_, form, submit) = await Self.hangingForm(api, clock: clock)

        await until("the first attempt's deadline") { clock.pending == [StartCookModel.attemptTimeout] }
        #expect(form.sending)
        clock.advance(by: StartCookModel.attemptTimeout)
        await until("the second attempt's deadline") {
            bodies.all.count == 2 && clock.pending == [StartCookModel.attemptTimeout]
        }
        #expect(form.sending)
        #expect(form.outcome == nil)
        clock.advance(by: StartCookModel.attemptTimeout)

        #expect(await submit.value == nil)
        #expect(!form.sending)
        #expect(form.outcome == .problem(APIProblem(message: StartCookModel.noAnswerMessage)))
        #expect(bodies.all.map(\.id) == [Self.id, Self.id])
        #expect(bodies.all[0] == bodies.all[1])
        #expect(StartCookModel.attemptTimeout * StartCookModel.attempts == .seconds(20))
    }

    @Test("cancelling a start that hangs ends it at once: no resend, nothing shown")
    func cancelledWhileHanging() async {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let hang = Hang()
        defer { hang.release() }
        var api = F.api { _ in F.page([F.cook("old")]) }
        api.startCookHandler = { input in
            if case .json(let body) = input.body { bodies.record(body) }
            await hang.forever()
            return .internalServerError(.init(body: .json(F.error(.internalServerError, "late"))))
        }
        let clock = VirtualClock()
        let (_, form, submit) = await Self.hangingForm(api, clock: clock)

        await until("the first attempt's deadline") {
            hang.waiting == 1 && clock.pending == [StartCookModel.attemptTimeout]
        }
        submit.cancel()

        // The clock never moves: only the cancellation can end the start.
        await until("the cancelled start ends") { !form.sending }
        guard !form.sending else { return }
        #expect(await submit.value == nil)
        #expect(!form.sending)
        #expect(form.outcome == nil)
        #expect(bodies.all.count == 1)
        #expect(clock.pending.isEmpty)
    }

    @Test("a resend that answers starts the cook; the given-up attempt's late answer is ignored")
    func resendAnswers() async throws {
        let bodies = Recorder<Components.Schemas.StartCookRequest>()
        let hang = Hang()
        defer { hang.release() }
        let calls = Box(0)
        var api = F.api { _ in F.page([F.cook("old")]) }
        api.startCookHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            calls.value += 1
            if calls.value == 1 {
                await hang.forever()
                return .internalServerError(.init(body: .json(F.error(.internalServerError, "late"))))
            }
            return .ok(.init(body: .json(Self.created(body))))
        }
        let clock = VirtualClock()
        let (cooks, form, submit) = await Self.hangingForm(api, clock: clock)

        await until("the first attempt's deadline") { clock.pending == [StartCookModel.attemptTimeout] }
        clock.advance(by: StartCookModel.attemptTimeout)

        let cook = try #require(await submit.value)
        #expect(cook.id == Self.id)
        #expect(form.outcome == nil)
        #expect(clock.pending.isEmpty)
        hang.release()
        await until("the late answer") { hang.returned == 1 }
        #expect(form.outcome == nil)
        #expect(cooks.cooks.first?.id == Self.id)
    }

    @Test("a token that never comes (MSAL's silent token): nothing is sent, and Start ends in a problem")
    func tokenNeverAnswers() async {
        let hang = Hang()
        defer { hang.release() }
        let transport = FakeTransport(response: .init(status: .created, body: nil))
        let client = APIClientFactory.makeClient(
            baseURL: URL(string: "https://api.example/api")!,
            accessToken: {
                await hang.forever()
                throw TokenUnavailable()
            },
            transport: transport
        )
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: client)
        await session.restore()
        let cooks = CooksModel(devices: DevicesModel(session: session, now: { fixedNow }), now: { fixedNow })
        let clock = VirtualClock()
        let form = StartCookModel(device: DeviceFixtures.box, cooks: cooks, makeID: { Self.id }, sleep: clock.sleep)
        form.input = StartCookInput(name: "a")
        let submit = Task { await form.submit() }

        for attempt in 1...StartCookModel.attempts {
            await until("attempt \(attempt)'s deadline") {
                hang.waiting == attempt && clock.pending == [StartCookModel.attemptTimeout]
            }
            clock.advance(by: StartCookModel.attemptTimeout)
        }

        #expect(await submit.value == nil)
        // #656: the problem says which step each attempt was stuck in.
        #expect(form.outcome == .problem(APIProblem(message: StartCookModel.noAnswerMessage + " (Attempt 1: no access token. Attempt 2: no access token.)")))
        #expect(await transport.requests.isEmpty)
    }

    @Test("#656: a POST that never comes back after its token says so, attempt by attempt")
    func requestNeverAnswers() async {
        let hang = Hang()
        defer { hang.release() }
        let client = APIClientFactory.makeClient(
            baseURL: URL(string: "https://api.example/api")!,
            accessToken: { "token" },
            transport: HangingTransport(hang: hang)
        )
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: client)
        await session.restore()
        let cooks = CooksModel(devices: DevicesModel(session: session, now: { fixedNow }), now: { fixedNow })
        let clock = VirtualClock()
        let form = StartCookModel(device: DeviceFixtures.box, cooks: cooks, makeID: { Self.id }, sleep: clock.sleep)
        form.input = StartCookInput(name: "a")
        let submit = Task { await form.submit() }

        for attempt in 1...StartCookModel.attempts {
            await until("attempt \(attempt)'s deadline") {
                hang.waiting == attempt && clock.pending == [StartCookModel.attemptTimeout]
            }
            clock.advance(by: StartCookModel.attemptTimeout)
        }

        #expect(await submit.value == nil)
        #expect(form.outcome == .problem(APIProblem(message: StartCookModel.noAnswerMessage + " (Attempt 1: no answer from the API. Attempt 2: no answer from the API.)")))
    }

    @Test("#656: the no-answer message names each attempt's step, and stays plain when none is known")
    func noAnswerSteps() {
        #expect(StartCookModel.noAnswerMessage(waitedFor: [nil, nil]) == StartCookModel.noAnswerMessage)
        #expect(StartCookModel.noAnswerMessage(waitedFor: []) == StartCookModel.noAnswerMessage)
        #expect(
            StartCookModel.noAnswerMessage(waitedFor: [.token, .api])
                == StartCookModel.noAnswerMessage + " (Attempt 1: no access token. Attempt 2: no answer from the API.)"
        )
        #expect(
            StartCookModel.noAnswerMessage(waitedFor: [nil, .api])
                == StartCookModel.noAnswerMessage + " (Attempt 1: no answer. Attempt 2: no answer from the API.)"
        )
    }
}

/// A transport whose every request hangs on `hang`, as a request on a
/// connection that answers nothing does.
struct HangingTransport: ClientTransport {
    let hang: Hang

    func send(
        _ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String
    ) async throws -> (HTTPResponse, HTTPBody?) {
        await hang.forever()
        return (HTTPResponse(status: .internalServerError), nil)
    }
}

/// A step that never answers, and ignores cancellation, as a callback that
/// is never called back does (MSAL's `acquireTokenSilent`, a lost
/// connection's request): `forever()` returns only on `release()`, which a
/// test calls at its end so no continuation leaks.
final class Hang: @unchecked Sendable {
    private let lock = NSLock()
    private var held: [CheckedContinuation<Void, Never>] = []
    private var entered = 0
    private var finished = 0

    /// How many calls have entered `forever()`.
    var waiting: Int { lock.withLock { entered } }
    /// How many calls have come back out of it.
    var returned: Int { lock.withLock { finished } }

    func forever() async {
        await withCheckedContinuation { continuation in
            lock.withLock {
                entered += 1
                held.append(continuation)
            }
        }
        lock.withLock { finished += 1 }
    }

    func release() {
        let all = lock.withLock {
            let all = held
            held = []
            return all
        }
        for continuation in all { continuation.resume() }
    }
}

// MARK: - CookDetailModel

@Suite("CookDetailModel")
@MainActor
struct CookDetailModelTests {
    typealias F = CookFixtures

    nonisolated static let active = Cook(
        id: "c1", userId: "tid:oid", deviceId: "box", name: "Brisket", status: .active,
        startTime: before(3_723), smokerTarget: 225, cuts: [F.cut(._2)]
    )

    static func api(
        get: @escaping @Sendable (String) -> Operations.GetCook.Output = { _ in .ok(.init(body: .json(active))) },
        stop: @escaping @Sendable (String) -> Operations.StopCook.Output = { _ in
            var stopped = active
            stopped.status = .completed
            stopped.endTime = fixedNow
            return .ok(.init(body: .json(stopped)))
        }
    ) -> StubAPI {
        var api = F.api(active: [active]) { _ in F.page([active, F.cook("old")]) }
        api.getCookHandler = { input in get(input.path.cookId) }
        api.stopCookHandler = { input in stop(input.path.cookId) }
        return api
    }

    static func detail(_ api: StubAPI, id: String = "c1") async -> (SessionModel, DevicesModel, CooksModel, CookDetailModel) {
        let (session, devices, cooks) = await F.models(api)
        await cooks.start()
        let model = CookDetailModel(cookID: id, cooks: cooks)
        await model.start()
        return (session, devices, cooks, model)
    }

    @Test("shows the cook: device name, Smoker Target, elapsed on the clock")
    func fields() async throws {
        let (_, _, _, model) = await Self.detail(Self.api())
        let cook = try #require(model.cook)
        #expect(model.state == .loaded(Self.active))
        #expect(model.isActive)
        #expect(model.deviceName(for: cook) == "Brisket Box")
        #expect(model.smokerTarget(of: cook) == "225 °F")
        #expect(model.smokerTarget(of: F.cook("old")) == nil)
        #expect(model.elapsedText(for: cook) == "1:02:03")
    }

    @Test("a first read whose caller went away still shows the cook; a cancelled reload keeps it (#492)")
    func startCallerCancelled() async {
        let gate = Gate()
        let calls = Calls()
        var api = Self.api()
        api.getCookHandler = { _ in
            calls.record("getCook")
            if calls.count("getCook") == 1 {
                await gate.pass()
                // As URLSession answers a request whose task was cancelled.
                if Task.isCancelled { throw URLError(.cancelled) }
            }
            if calls.count("getCook") == 2 { throw URLError(.cancelled) }
            return .ok(.init(body: .json(Self.active)))
        }
        let (_, _, cooks) = await F.models(api)
        let model = CookDetailModel(cookID: "c1", cooks: cooks)

        let gone = Task { await model.start() }
        await gate.waitUntilEntered()
        gone.cancel()
        let shown = Task { await model.start() }
        gate.open()
        await gone.value
        await shown.value
        #expect(model.state == .loaded(Self.active))

        await model.reload()
        #expect(model.state == .loaded(Self.active))
        #expect(calls.count("getCook") == 2)
    }

    @Test("404: not found")
    func notFound() async {
        let (_, _, _, model) = await Self.detail(Self.api(get: { _ in
            .notFound(.init(body: .json(F.error(.notFound, "Cook not found"))))
        }), id: "nope")
        #expect(model.state == .notFound)
        #expect(CookDetailModel.notFoundMessage == "This cook was not found")
    }

    @Test("500: the API's message")
    func fails() async {
        let (_, _, _, model) = await Self.detail(Self.api(get: { _ in
            .internalServerError(.init(body: .json(F.error(.internalServerError, "Internal server error", "req-500"))))
        }))
        #expect(model.state == .failed(APIProblem(
            status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error", requestID: "req-500"
        )))
    }

    @Test("stop: the stopped cook replaces the shown one, the list and the device")
    func stop() async throws {
        let stops = Recorder<String>()
        let (_, devices, cooks, model) = await Self.detail(Self.api(stop: { id in
            stops.record(id)
            var stopped = Self.active
            stopped.status = .completed
            stopped.endTime = fixedNow
            return .ok(.init(body: .json(stopped)))
        }))
        #expect(devices.cookingText(for: DeviceFixtures.box) == "Cooking: Brisket")

        await model.stop()

        #expect(stops.all == ["c1"])
        #expect(model.cook?.status == .completed)
        #expect(model.cook?.endTime == fixedNow)
        #expect(!model.isActive)
        #expect(model.stopState == .idle)
        #expect(cooks.cooks.first?.status == .completed)
        #expect(devices.cookingText(for: DeviceFixtures.box) == nil)
        await model.stop()
        #expect(stops.all.count == 2)
    }

    @Test("stop 503 DEVICE_TWIN_UPDATE_FAILED says so; stopping again retries")
    func stopTwinFailed() async {
        let fail = Box(true)
        let (_, _, _, model) = await Self.detail(Self.api(stop: { id in
            if fail.value {
                return .serviceUnavailable(.init(body: .json(.init(
                    error: .deviceTwinUpdateFailed, message: "Twin update failed", cookId: id,
                    reason: "iothub_failure", requestId: "req-503"
                ))))
            }
            var stopped = Self.active
            stopped.status = .completed
            return .ok(.init(body: .json(stopped)))
        }))
        await model.stop()
        #expect(model.stopState == .twinFailed(APIProblem(
            status: 503, code: "DEVICE_TWIN_UPDATE_FAILED", message: "Twin update failed", requestID: "req-503"
        )))
        #expect(model.isActive)
        #expect(CookDetailModel.stopTwinFailedMessage
            == "The cook was stopped, but the device was not told. Retry to tell the device.")
        fail.value = false
        await model.stop()
        #expect(model.stopState == .idle)
        #expect(model.cook?.status == .completed)
    }

    @Test("stop 404 or 403 keeps the cook and says why")
    func stopRefused() async {
        let (_, _, _, model) = await Self.detail(Self.api(stop: { _ in
            .forbidden(.init(body: .json(F.error(.deviceNotOwned, "Device not owned", "req-403"))))
        }))
        await model.stop()
        #expect(model.stopState == .failed(APIProblem(
            status: 403, code: "DEVICE_NOT_OWNED", message: "Device not owned", requestID: "req-403"
        )))
        #expect(model.cook == Self.active)
    }

    @Test("the stop confirmation's words are the web's")
    func confirmation() {
        #expect(CookDetailModel.stopConfirmTitle(name: "Brisket") == "Stop Brisket?")
        #expect(CookDetailModel.stopConfirmMessage == "The cook is marked completed and the device is told to stop.")
    }

    @Test("a 401 on the read or the stop signs the session out")
    func unauthorized() async {
        let (readSession, _, _, read) = await Self.detail(Self.api(get: { _ in .unauthorized(DeviceFixtures.unauthorized) }))
        #expect(readSession.state == DeviceFixtures.ended)
        #expect(read.state == .loading)

        let (stopSession, _, _, stop) = await Self.detail(Self.api(stop: { _ in .unauthorized(DeviceFixtures.unauthorized) }))
        await stop.stop()
        #expect(stopSession.state == DeviceFixtures.ended)
        #expect(stop.stopState == .idle)
        #expect(stop.cook == Self.active)
    }

    // #761: Stop sat at "Stopping…" with no POST /cooks/{id}/stop at the API.

    nonisolated static let stopped: Cook = {
        var stopped = active
        stopped.status = .completed
        stopped.endTime = fixedNow
        return stopped
    }()

    /// The active cook's screen over `api`, loaded, its Stop timed on `clock`.
    static func stopping(_ api: StubAPI, clock: VirtualClock) async -> (DevicesModel, CooksModel, CookDetailModel) {
        let (_, devices, cooks) = await F.models(api)
        await cooks.start()
        let model = CookDetailModel(cookID: "c1", cooks: cooks, sleep: clock.sleep)
        await model.start()
        return (devices, cooks, model)
    }

    /// `api()` whose stop goes through the real client (`accessToken`, the
    /// middlewares, then `transport`), so `RequestProgress` sees each step.
    static func clientStop(accessToken: @escaping AccessTokenProvider, transport: any ClientTransport) -> StubAPI {
        let client = APIClientFactory.makeClient(
            baseURL: URL(string: "https://api.example/api")!, accessToken: accessToken, transport: transport
        )
        var api = Self.api()
        api.stopCookHandler = { input in try await client.stopCook(input) }
        return api
    }

    /// Moves `clock` past each attempt's deadline once `hang` holds that
    /// attempt, then waits for Stop to give up.
    static func giveUpEachAttempt(_ model: CookDetailModel, hang: Hang, clock: VirtualClock) async {
        for attempt in 1...Resend.attempts {
            await until("attempt \(attempt)'s deadline") {
                hang.waiting == attempt && clock.pending == [Resend.attemptTimeout]
            }
            #expect(model.stopState == .stopping)
            clock.advance(by: Resend.attemptTimeout)
        }
        await until("the stop gives up") { model.stopState != .stopping }
    }

    @Test("#761: a stop whose token never comes (MSAL's silent token) sends nothing, and says the token hung twice")
    func stopTokenNeverAnswers() async {
        let hang = Hang()
        defer { hang.release() }
        let transport = FakeTransport(response: .init(status: .ok, body: nil))
        let api = Self.clientStop(
            accessToken: {
                await hang.forever()
                throw TokenUnavailable()
            },
            transport: transport
        )
        let clock = VirtualClock()
        let (_, _, model) = await Self.stopping(api, clock: clock)
        let stop = Task { await model.stop() }

        await Self.giveUpEachAttempt(model, hang: hang, clock: clock)
        hang.release()
        await stop.value

        #expect(model.stopState == .failed(APIProblem(
            message: CookDetailModel.stopNoAnswerMessage + " (Attempt 1: no access token. Attempt 2: no access token.)"
        )))
        #expect(await transport.requests.isEmpty)
        #expect(model.cook == Self.active)
    }

    @Test("#761: a stop whose request never comes back after its token says so, attempt by attempt")
    func stopRequestNeverAnswers() async {
        let hang = Hang()
        defer { hang.release() }
        let api = Self.clientStop(accessToken: { "token" }, transport: HangingTransport(hang: hang))
        let clock = VirtualClock()
        let (_, _, model) = await Self.stopping(api, clock: clock)
        let stop = Task { await model.stop() }

        await Self.giveUpEachAttempt(model, hang: hang, clock: clock)
        hang.release()
        await stop.value

        #expect(model.stopState == .failed(APIProblem(
            message: CookDetailModel.stopNoAnswerMessage
                + " (Attempt 1: no answer from the API. Attempt 2: no answer from the API.)"
        )))
    }

    @Test("#761: a stop whose first attempt hangs is sent again, and the resend's 200 shows the stopped cook")
    func stopResendAnswers() async {
        let hang = Hang()
        defer { hang.release() }
        let stops = Recorder<String>()
        var api = Self.api()
        api.stopCookHandler = { input in
            stops.record(input.path.cookId)
            if stops.all.count == 1 {
                await hang.forever()
                return .internalServerError(.init(body: .json(F.error(.internalServerError, "late"))))
            }
            return .ok(.init(body: .json(Self.stopped)))
        }
        let clock = VirtualClock()
        let (devices, cooks, model) = await Self.stopping(api, clock: clock)
        let stop = Task { await model.stop() }

        await until("the first attempt's deadline") { hang.waiting == 1 && clock.pending == [Resend.attemptTimeout] }
        clock.advance(by: Resend.attemptTimeout)
        await until("the stop ends") { model.stopState != .stopping }

        #expect(model.stopState == .idle)
        #expect(model.cook == Self.stopped)
        #expect(cooks.cooks.first?.status == .completed)
        #expect(devices.cookingText(for: DeviceFixtures.box) == nil)
        #expect(stops.all == ["c1", "c1"])
        #expect(clock.pending.isEmpty)
        hang.release()
        await stop.value
    }

    @Test("#761: a given-up stop's late answers change nothing, and Stop can be tapped again")
    func stopLateAnswersDropped() async throws {
        let hang = Hang()
        defer { hang.release() }
        let calls = Box(0)
        var api = Self.api()
        api.stopCookHandler = { _ in
            calls.value += 1
            if calls.value <= Resend.attempts {
                await hang.forever()
                return .forbidden(.init(body: .json(F.error(.deviceNotOwned, "late"))))
            }
            return .ok(.init(body: .json(Self.stopped)))
        }
        let clock = VirtualClock()
        let (_, cooks, model) = await Self.stopping(api, clock: clock)
        let stop = Task { await model.stop() }

        await Self.giveUpEachAttempt(model, hang: hang, clock: clock)
        // Stubs mark no step (no middleware): the plain message.
        let noAnswer = CookDetailModel.StopState.failed(APIProblem(message: CookDetailModel.stopNoAnswerMessage))
        try #require(model.stopState == noAnswer)
        await stop.value

        hang.release()
        await until("the late answers") { hang.returned == Resend.attempts }
        #expect(model.stopState == noAnswer)
        #expect(model.cook == Self.active)

        await model.stop()
        #expect(model.stopState == .idle)
        #expect(model.cook == Self.stopped)
        #expect(cooks.cooks.first?.status == .completed)
        #expect(calls.value == Resend.attempts + 1)
    }

    @Test("#761: cancelling a stop that hangs ends it at once: no resend, nothing shown")
    func stopCancelledWhileHanging() async {
        let hang = Hang()
        defer { hang.release() }
        var api = Self.api()
        api.stopCookHandler = { _ in
            await hang.forever()
            return .ok(.init(body: .json(Self.stopped)))
        }
        let clock = VirtualClock()
        let (_, _, model) = await Self.stopping(api, clock: clock)
        let stop = Task { await model.stop() }

        await until("the first attempt's deadline") { hang.waiting == 1 && clock.pending == [Resend.attemptTimeout] }
        stop.cancel()

        // The clock never moves: only the cancellation can end the stop.
        await until("the cancelled stop ends") { model.stopState != .stopping }
        guard model.stopState != .stopping else { return }
        await stop.value
        #expect(model.stopState == .idle)
        #expect(model.cook == Self.active)
        #expect(hang.waiting == 1)
        #expect(clock.pending.isEmpty)
    }

    @Test("a stop whose request URLSession cancelled, with its caller still waiting, says it was interrupted")
    func stopRequestCancelled() async {
        var api = Self.api()
        api.stopCookHandler = { _ in throw URLError(.cancelled) }
        let (_, _, model) = await Self.stopping(api, clock: VirtualClock())
        await model.stop()
        #expect(model.stopState == .failed(APIProblem(message: SessionModel.interruptedMessage)))
    }

    @Test("#761: Stop's no-answer message says it may have stopped, that Stop is safe again, and each attempt's step")
    func stopNoAnswerSteps() {
        #expect(CookDetailModel.stopNoAnswerMessage
            == "Stopping the cook got no answer. It may have stopped: tap Stop cook again to check, which is safe either way.")
        #expect(CookDetailModel.stopNoAnswerMessage(waitedFor: [nil, nil]) == CookDetailModel.stopNoAnswerMessage)
        #expect(
            CookDetailModel.stopNoAnswerMessage(waitedFor: [.token, .api])
                == CookDetailModel.stopNoAnswerMessage + " (Attempt 1: no access token. Attempt 2: no answer from the API.)"
        )
    }
}

// MARK: - Changing a running cook's targets

@Suite("EditTargetsModel")
@MainActor
struct EditTargetsModelTests {
    typealias F = CookFixtures
    typealias Body = Components.Schemas.UpdateCookTargetsRequest

    nonisolated static let active = CookDetailModelTests.active

    static func api(
        bodies: Recorder<Body> = Recorder(),
        get: @escaping @Sendable (String) -> Operations.GetCook.Output = { _ in .ok(.init(body: .json(active))) },
        update: @escaping @Sendable (String, Body) -> Operations.UpdateCookTargets.Output = { _, body in
            var saved = active
            saved.smokerTarget = body.smokerTarget
            return .ok(.init(body: .json(saved)))
        }
    ) -> StubAPI {
        var api = CookDetailModelTests.api(get: get)
        api.updateCookTargetsHandler = { input in
            guard case .json(let body) = input.body else { return .undocumented(statusCode: 415, .init()) }
            bodies.record(body)
            return update(input.path.cookId, body)
        }
        return api
    }

    @Test("a running cook offers editing, filled with its Smoker Target; an ended cook offers none")
    func offered() async throws {
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api())
        let edit = try #require(model.editTargets())
        #expect(edit.cookID == "c1")
        #expect(edit.smokerTarget == "225")

        let ended = { var cook = Self.active; cook.status = .completed; return cook }()
        let (_, _, _, endedModel) = await CookDetailModelTests.detail(Self.api(get: { _ in .ok(.init(body: .json(ended))) }))
        #expect(endedModel.cook?.status == .completed)
        #expect(endedModel.editTargets() == nil)
    }

    @Test("the start form's message; nothing is sent while the field is wrong")
    func validation() async throws {
        let bodies = Recorder<Body>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "hot"

        #expect(await edit.save() == nil)

        #expect(edit.fieldError == "Smoker target must be a number from 0 to 1000.")
        #expect(edit.fieldError == CookValidation.validate(StartCookInput(name: "a", smokerTarget: "hot")).smokerTarget)
        #expect(bodies.all.isEmpty)
    }

    @Test("save sends the Smoker Target and the cook's Cuts as they are; the cook screen and the lists show the saved cook")
    func save() async throws {
        let bodies = Recorder<Body>()
        let (_, _, cooks, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = " 250.5 "

        let saved = try #require(await edit.save())

        #expect(bodies.all == [Body(smokerTarget: 250.5, cuts: CookValidation.cutInputs(Self.active.cuts))])
        #expect(bodies.all.first?.cuts.map(\.id) == ["cut-1"])
        #expect(saved.smokerTarget == 250.5)
        #expect(model.cook == saved)
        #expect(model.smokerTarget(of: saved) == "250.5 °F")
        #expect(cooks.cooks.first { $0.id == "c1" } == saved)
        #expect(edit.fieldError == nil)
        #expect(edit.problem == nil)
        #expect(!edit.saving)
    }

    @Test("nothing changed: nothing is sent, and the cook comes back as it is")
    func unchanged() async throws {
        let bodies = Recorder<Body>()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies))
        let edit = try #require(model.editTargets())

        #expect(await edit.save() == Self.active)

        #expect(bodies.all.isEmpty)
    }

    @Test("a blank field clears the Smoker Target; a cook with no Cuts sends none")
    func clear() async throws {
        let bodies = Recorder<Body>()
        let bare = { var cook = Self.active; cook.cuts = nil; return cook }()
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(bodies: bodies, get: { _ in .ok(.init(body: .json(bare))) }))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = " "

        _ = try #require(await edit.save())

        #expect(bodies.all == [Body(cuts: [])])
        #expect(model.cook?.smokerTarget == nil)
    }

    @Test("409 COOK_NOT_ACTIVE: says the cook has ended, and the screen reads the cook again")
    func notActive() async throws {
        let ended = Box(false)
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(
            get: { _ in
                var cook = Self.active
                if ended.value { cook.status = .completed }
                return .ok(.init(body: .json(cook)))
            },
            update: { _, _ in
                .conflict(.init(body: .json(F.error(.cookNotActive, "Targets can be changed only on a running cook", "req-409"))))
            }
        ))
        let edit = try #require(model.editTargets())
        ended.value = true
        edit.smokerTarget = "250"

        #expect(await edit.save() == nil)

        #expect(edit.problem == APIProblem(
            status: 409, code: "COOK_NOT_ACTIVE", message: EditTargetsModel.notActiveMessage, requestID: "req-409"
        ))
        #expect(EditTargetsModel.notActiveMessage == "This cook has ended, so its targets can no longer be changed.")
        #expect(model.cook?.status == .completed)
        #expect(model.editTargets() == nil)
    }

    @Test("400, 403, 404 and 500 keep the API's message and request id, and the cook as shown", arguments: [400, 403, 404, 500])
    func refused(status: Int) async throws {
        let (_, _, _, model) = await CookDetailModelTests.detail(Self.api(update: { _, _ in
            let body = F.error(.validationError, "Refused \(status)", "req-\(status)")
            switch status {
            case 400: return .badRequest(.init(body: .json(body)))
            case 403: return .forbidden(.init(body: .json(body)))
            case 404: return .notFound(.init(body: .json(body)))
            default: return .internalServerError(.init(body: .json(body)))
            }
        }))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "250"

        #expect(await edit.save() == nil)

        #expect(edit.problem == APIProblem(
            status: status, code: "VALIDATION_ERROR", message: "Refused \(status)", requestID: "req-\(status)"
        ))
        #expect(model.cook == Self.active)
    }

    @Test("a 401 signs the session out")
    func unauthorized() async throws {
        let (session, _, _, model) = await CookDetailModelTests.detail(Self.api(update: { _, _ in
            .unauthorized(DeviceFixtures.unauthorized)
        }))
        let edit = try #require(model.editTargets())
        edit.smokerTarget = "250"

        #expect(await edit.save() == nil)

        #expect(session.state == DeviceFixtures.ended)
        #expect(edit.problem == nil)
    }
}

// MARK: - UI test mode's cooks

@Suite("UI test mode's cooks")
@MainActor
struct StubCooksTests {
    static let environment = ["MEATGEEK_UI_TEST": "1"]

    static func signedIn() async -> (SessionModel, DevicesModel, CooksModel) {
        let session = UITestMode.makeSession(environment: environment)
        await session.restore()
        await session.signIn()
        let now = UITestMode.now(environment: environment)
        let devices = DevicesModel(session: session, now: now)
        await devices.start()
        let cooks = CooksModel(devices: devices, now: now)
        await cooks.start()
        return (session, devices, cooks)
    }

    @Test("more than 20 seeded cooks across both devices: two pages, filters honoured")
    func seeded() async {
        let (_, _, cooks) = await Self.signedIn()
        #expect(StubCooks.seededCount > CooksModel.pageSize)
        #expect(cooks.cooks.count == 20)
        #expect(cooks.cooks.first?.name == StubCooks.newestSeededName)
        #expect(cooks.cooks.map(\.startTime) == cooks.cooks.map(\.startTime).sorted(by: >))
        #expect(cooks.hasMore)

        await cooks.loadMore()
        #expect(cooks.cooks.count == StubCooks.seededCount)
        #expect(Set(cooks.cooks.map(\.id)).count == StubCooks.seededCount)
        #expect(!cooks.hasMore)

        await cooks.setDeviceFilter(StubDevices.neverHeardID)
        #expect(!cooks.cooks.isEmpty)
        #expect(cooks.cooks.allSatisfy { $0.deviceId == StubDevices.neverHeardID })
        await cooks.setStatusFilter(.active)
        #expect(cooks.list == .loaded(cooks: [], continuationToken: nil, hasMore: false))
    }

    @Test("start, then the device is cooking; a second start is 409 naming it; stop ends it; unknown is 404")
    func flow() async throws {
        let (_, devices, cooks) = await Self.signedIn()
        let device = try #require(devices.device(id: StubDevices.connectedID))
        #expect(devices.activeCook(for: device) == nil)

        let form = StartCookModel(device: device, cooks: cooks)
        form.input = StartCookInput(name: "UI Brisket", smokerTarget: "225")
        let cook = try #require(await form.submit())
        #expect(cook.status == .active)
        #expect(cook.startTime == UITestMode.fixedNow)
        #expect(cook.smokerTarget == 225)
        #expect(cook.cuts == nil)
        #expect(cooks.cooks.first?.id == cook.id)

        // A fresh read of the devices' active cooks finds it too.
        await devices.refresh()
        #expect(devices.cookingText(for: device) == "Cooking: UI Brisket")

        // Resending the same intent replays it.
        #expect(await form.submit()?.id == cook.id)

        let second = StartCookModel(device: device, cooks: cooks)
        second.input = StartCookInput(name: "Another")
        #expect(await second.submit() == nil)
        guard case .alreadyActive(let activeID, _) = second.outcome else {
            Issue.record("expected 409, got \(String(describing: second.outcome))")
            return
        }
        #expect(activeID == cook.id)

        let detail = CookDetailModel(cookID: cook.id, cooks: cooks)
        await detail.start()
        #expect(detail.cook == cook)
        await detail.stop()
        #expect(detail.cook?.status == .completed)
        #expect(detail.cook?.endTime == UITestMode.fixedNow)
        await devices.refresh()
        #expect(devices.cookingText(for: device) == nil)

        let missing = CookDetailModel(cookID: "no-such-cook", cooks: cooks)
        await missing.start()
        #expect(missing.state == .notFound)
    }

    @Test("a Smoker Target on a running cook is saved and read back, its Cuts kept; an ended cook is 409")
    func targets() async throws {
        let (_, devices, cooks) = await Self.signedIn()
        let device = try #require(devices.device(id: StubDevices.connectedID))
        let form = StartCookModel(device: device, cooks: cooks)
        form.input = StartCookInput(name: "UI Brisket", smokerTarget: "225")
        let cook = try #require(await form.submit())
        let cut = Components.Schemas.CutInput(
            id: "cut-1", name: "Flat", meatType: "brisket", foodPort: ._1,
            milestones: [.init(id: "m-1", temperature: 203, action: "pull")]
        )
        _ = try await cooks.session.perform { api in
            try await api.updateCookTargets(path: .init(cookId: cook.id), body: .json(.init(smokerTarget: 225, cuts: [cut])))
        }
        let detail = CookDetailModel(cookID: cook.id, cooks: cooks)
        await detail.start()

        let edit = try #require(detail.editTargets())
        #expect(edit.smokerTarget == "225")
        edit.smokerTarget = "250"
        let saved = try #require(await edit.save())
        #expect(saved.smokerTarget == 250)
        #expect(CookValidation.cutInputs(saved.cuts) == [cut])
        #expect(saved.cuts?.first?.milestones.first?.state == .pending)
        await detail.reload()
        #expect(detail.cook?.smokerTarget == 250)

        await detail.stop()
        guard case .conflict = try await cooks.session.perform({ api in
            try await api.updateCookTargets(path: .init(cookId: cook.id), body: .json(.init(cuts: [])))
        }) else {
            Issue.record("expected 409 on an ended cook")
            return
        }
    }

    @Test("a start on a device the user does not own is 403")
    func notOwned() async throws {
        let (_, _, cooks) = await Self.signedIn()
        let stranger = Device(id: "someone-elses", userId: "x", name: "Not mine", model: "M", isActive: true)
        let form = StartCookModel(device: stranger, cooks: cooks)
        form.input = StartCookInput(name: "a")
        #expect(await form.submit() == nil)
        guard case .problem(let problem) = form.outcome else {
            Issue.record("expected a problem")
            return
        }
        #expect(problem.status == 403)
    }
}
