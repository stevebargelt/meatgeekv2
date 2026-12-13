import Foundation
public import MeatGeekAPI

/// The cooks UI test mode serves, held in memory for one launch of the app.
/// Behaves like the API's cook routes for the cases the UI tests drive
/// (apps/api/src/functions/cooks):
///
/// - a seeded history of `seededCount` completed cooks across both seeded
///   devices, one a day going back from `now`, so the list has more than one
///   page;
/// - `GET /cooks` newest first, paged by an opaque continuation token, with
///   the `deviceId` and `status` filters;
/// - `POST /cooks` makes an active cook on a device the user owns, which the
///   devices' active-cook lookup then returns; a second start on the same
///   device is 409 COOK_ALREADY_ACTIVE naming it; the same id and body again
///   is a 200 replay;
/// - `POST /cooks/{id}/stop` completes it; `GET /cooks/{id}` for an unknown
///   id is 404.
/// - `GET /cooks/{id}/chart`: a seeded cook's 6 h in 1-minute buckets (smoker,
///   Food Port 1, and Food Port 2 with gaps: unplugged for its first 10 minutes and
///   from 2:00 to 2:45); `noChartCookID` is 404; `failsOnceCookID` answers
///   500 the first time, so Retry can be seen. A started cook's chart is
///   empty while it is active (the live readings append on screen) and, once
///   stopped, buckets the readings `StubLive` pushed for its device.
///
/// Every timestamp comes from `now`.
public actor StubCooks {
    public static let seededCount = 24
    /// The newest seeded cook, on `StubDevices.connectedID`.
    public static let newestSeededName = "Seeded cook 1"
    static let maxLimit = 100
    /// A seeded cook the chart route answers 404 for: "Chart not available".
    public static let noChartCookID = "seeded-cook-2"
    /// A seeded cook whose first chart request answers 500; later ones 200.
    public static let failsOnceCookID = "seeded-cook-3"
    /// A seeded cook's chart buckets.
    public static let seededBucketSeconds = CookChart.BucketSecondsPayload._60

    private let now: @Sendable () -> Date
    private let devices: StubDevices
    /// Newest first.
    private var cooks: [Cook]
    /// Each started cook's request, to tell a replay from a reused id.
    private var requests: [String: Components.Schemas.StartCookRequest] = [:]
    /// The readings pushed for each device, for a stopped cook's chart.
    private var readings: [String: [(at: Date, message: TemperatureMessage)]] = [:]
    /// For each Milestone made pending by a start or an edit, the index in
    /// its device's `readings` of the first reading that counts for it: as
    /// the API's rule, only readings after the start or the edit reach it.
    private var countsFrom: [String: Int] = [:]
    private var chartFailed = false
    /// The Owner's `preferences.defaultSmokerRange` as `StubProfile` last
    /// saved it; nil while none is set.
    private var ownerDefaultSmokerRange: Double?

    /// With `notifiedCook`, the running `UITestNotifications.notifiedCookID`
    /// comes first, before the seeded history (#884).
    public init(now: @escaping @Sendable () -> Date, devices: StubDevices, notifiedCook: Bool = false) {
        self.now = now
        self.devices = devices
        let at = now()
        let seeded: [Cook] = (1...Self.seededCount).map { n in
            let start = at.addingTimeInterval(-Double(n) * 86_400)
            return Cook(
                id: "seeded-cook-\(n)",
                userId: StubDevices.userID,
                deviceId: n.isMultiple(of: 2) ? StubDevices.neverHeardID : StubDevices.connectedID,
                name: "Seeded cook \(n)",
                status: .completed,
                startTime: start,
                endTime: start.addingTimeInterval(6 * 3600),
                smokerTarget: 225,
                cuts: [.init(
                    id: "seeded-cut-\(n)",
                    name: n.isMultiple(of: 3) ? "Pork shoulder" : "Brisket",
                    meatType: n.isMultiple(of: 3) ? "pork" : "brisket",
                    weight: 10,
                    foodPort: ._1,
                    milestones: [.init(id: "seeded-milestone-\(n)", temperature: 203, action: "pull", state: .pending)]
                )]
            )
        }
        cooks = (notifiedCook ? [UITestNotifications.notifiedCook(now: at)] : []) + seeded
    }

    /// `GET /cooks`. The continuation token is the index of the next cook in
    /// the filtered list; the API's is opaque, and so is this one to the app.
    public func list(_ input: Operations.ListCooks.Input) -> Operations.ListCooks.Output {
        let query = input.query
        let limit = min(Self.maxLimit, max(1, query.limit ?? 20))
        let matching = cooks.filter { cook in
            (query.deviceId == nil || query.deviceId == cook.deviceId)
                && (query.status == nil || query.status == cook.status)
        }
        var offset = 0
        if let token = query.continuationToken {
            guard let parsed = Self.offset(token), parsed <= matching.count else {
                return .internalServerError(.init(body: .json(error(.internalServerError, "Internal server error"))))
            }
            offset = parsed
        }
        let end = min(matching.count, offset + limit)
        let hasMore = end < matching.count
        return .ok(.init(body: .json(.init(
            cooks: Array(matching[offset..<end]),
            limit: limit,
            hasMore: hasMore,
            continuationToken: hasMore ? Self.token(end) : nil
        ))))
    }

    /// `POST /cooks`.
    public func start(_ input: Operations.StartCook.Input) async -> Operations.StartCook.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        if let existing = cooks.first(where: { $0.id == request.id }) {
            return requests[request.id] == request
                ? .ok(.init(body: .json(existing)))
                : .unprocessableContent(.init(body: .json(error(.cookIdReused, "Cook id reused with a different body"))))
        }
        guard await devices.owns(request.deviceId) else {
            return .forbidden(.init(body: .json(error(.deviceNotOwned, "Device not owned"))))
        }
        if let active = cooks.first(where: { $0.deviceId == request.deviceId && $0.status == .active }) {
            return .conflict(.init(body: .json(.init(
                error: .cookAlreadyActive,
                message: "Device already has an active cook",
                requestId: StubDevices.requestID,
                activeCookId: active.id
            ))))
        }
        let cook = Cook(
            id: request.id,
            userId: StubDevices.userID,
            deviceId: request.deviceId,
            name: request.name,
            status: .active,
            startTime: now(),
            smokerTarget: request.smokerTarget,
            smokerTargets: request.smokerTarget.map { [.init(temperature: $0, setAt: now())] } ?? [],
            // start-cook.ts `startSmoker`: the Owner's default, else ± 25 °F.
            smokerRange: ownerDefaultSmokerRange ?? SmokerValidation.defaultRange,
            smokerReady: .init(state: .pending),
            cuts: request.cuts.map { Self.cuts($0, keeping: []) },
            notes: request.notes
        )
        cooks.insert(cook, at: 0)
        requests[request.id] = request
        madePending(cook.cuts ?? [], replacing: [], on: cook.deviceId)
        return .created(.init(body: .json(cook)))
    }

    /// `GET /cooks/{cookId}`.
    public func get(_ input: Operations.GetCook.Input) -> Operations.GetCook.Output {
        guard let cook = cooks.first(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        return .ok(.init(body: .json(cook)))
    }

    /// `POST /cooks/{cookId}/stop`. Stopping a completed cook returns it again.
    public func stop(_ input: Operations.StopCook.Input) -> Operations.StopCook.Output {
        guard let index = cooks.firstIndex(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        if cooks[index].status == .active {
            cooks[index].status = .completed
            cooks[index].endTime = now()
        }
        return .ok(.init(body: .json(cooks[index])))
    }

    /// The Owner's default Smoker Range changed (`PUT /users/me`): cooks
    /// started from now on get it, as start-cook.ts reads it at start.
    public func setOwnerDefaultSmokerRange(_ range: Double?) {
        ownerDefaultSmokerRange = range
    }

    /// `PUT /cooks/{cookId}/targets`: the body's Smoker Target and Cuts
    /// replace the cook's. A Milestone saved with its id and temperature
    /// unchanged keeps its state; any other starts pending, as the API
    /// does. A Smoker Target other than the current one (also after a
    /// clear) joins the history and makes Smoker Ready pending again; a
    /// clear keeps the history (active-cook.ts `smokerTargetChange`). A cook
    /// that is not running is 409 COOK_NOT_ACTIVE.
    public func updateTargets(_ input: Operations.UpdateCookTargets.Input) -> Operations.UpdateCookTargets.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        guard let index = cooks.firstIndex(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        guard cooks[index].status == .active else {
            return .conflict(.init(body: .json(error(.cookNotActive, "Targets can be changed only on a running cook"))))
        }
        if let target = request.smokerTarget, target != cooks[index].smokerTarget {
            cooks[index].smokerTargets = (cooks[index].smokerTargets ?? []) + [.init(temperature: target, setAt: now())]
            cooks[index].smokerReady = .init(state: .pending)
        }
        cooks[index].smokerTarget = request.smokerTarget
        let old = cooks[index].cuts ?? []
        cooks[index].cuts = Self.cuts(request.cuts, keeping: old)
        madePending(cooks[index].cuts ?? [], replacing: old, on: cooks[index].deviceId)
        return .ok(.init(body: .json(cooks[index])))
    }

    /// `PUT /cooks/{cookId}/smoker-target` (update-cook-smoker.ts): above 0
    /// and at most 1000, else 400. A new value joins the history and makes
    /// Smoker Ready pending again; the current value changes nothing. Not
    /// running: 409 COOK_NOT_ACTIVE.
    public func updateSmokerTarget(_ input: Operations.UpdateSmokerTarget.Input) -> Operations.UpdateSmokerTarget.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        guard request.smokerTarget > 0, request.smokerTarget <= SmokerValidation.targetMax else {
            return .badRequest(.init(body: .json(error(.validationError, "smokerTarget: The Smoker Target must be above 0 and at most 1000 °F"))))
        }
        guard let index = cooks.firstIndex(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        guard cooks[index].status == .active else {
            return .conflict(.init(body: .json(error(.cookNotActive, "The Smoker Target can be changed only on a running cook"))))
        }
        if cooks[index].smokerTarget != request.smokerTarget {
            cooks[index].smokerTarget = request.smokerTarget
            cooks[index].smokerTargets = (cooks[index].smokerTargets ?? []) + [.init(temperature: request.smokerTarget, setAt: now())]
            cooks[index].smokerReady = .init(state: .pending)
        }
        return .ok(.init(body: .json(cooks[index])))
    }

    /// `PUT /cooks/{cookId}/smoker-range` (update-cook-smoker.ts): above 0
    /// and at most 200, else 400. Smoker Ready is kept. Not running: 409
    /// COOK_NOT_ACTIVE.
    public func updateSmokerRange(_ input: Operations.UpdateSmokerRange.Input) -> Operations.UpdateSmokerRange.Output {
        guard case .json(let request) = input.body else { return .undocumented(statusCode: 415, .init()) }
        guard request.smokerRange > 0, request.smokerRange <= SmokerValidation.rangeMax else {
            return .badRequest(.init(body: .json(error(.validationError, "smokerRange: The Smoker Range must be above 0 and at most 200 °F"))))
        }
        guard let index = cooks.firstIndex(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        guard cooks[index].status == .active else {
            return .conflict(.init(body: .json(error(.cookNotActive, "The Smoker Range can be changed only on a running cook"))))
        }
        cooks[index].smokerRange = request.smokerRange
        return .ok(.init(body: .json(cooks[index])))
    }

    /// `inputs` as stored Cuts, each Milestone keeping the state of the one
    /// in `old` with the same id and temperature on the same Food Port (the
    /// API's `editCuts`).
    private static func cuts(_ inputs: [Components.Schemas.CutInput], keeping old: [Components.Schemas.Cut]) -> [Components.Schemas.Cut] {
        let previous = keptMilestones(old)
        return inputs.map { cut in
            Components.Schemas.Cut(
                id: cut.id,
                name: cut.name,
                meatType: cut.meatType,
                weight: cut.weight,
                foodPort: cut.foodPort,
                milestones: cut.milestones.map { input in
                    if let found = previous[input.id], found.port == cut.foodPort, found.milestone.temperature == input.temperature {
                        var kept = found.milestone
                        kept.action = input.action
                        kept.smokerTarget = input.smokerTarget
                        return kept
                    }
                    return .init(
                        id: input.id, temperature: input.temperature, action: input.action,
                        smokerTarget: input.smokerTarget, state: .pending
                    )
                }
            )
        }
    }

    private static func keptMilestones(
        _ cuts: [Components.Schemas.Cut]
    ) -> [String: (port: Components.Schemas.FoodPort, milestone: Components.Schemas.Milestone)] {
        Dictionary(
            cuts.flatMap { cut in cut.milestones.map { ($0.id, (port: cut.foodPort, milestone: $0)) } },
            uniquingKeysWith: { first, _ in first }
        )
    }

    /// Each Milestone of `cuts` that `cuts(_:keeping:)` did not keep from
    /// `old` counts readings from the next one on.
    private func madePending(_ cuts: [Components.Schemas.Cut], replacing old: [Components.Schemas.Cut], on deviceID: String) {
        let previous = Self.keptMilestones(old)
        let next = readings[deviceID]?.count ?? 0
        for cut in cuts {
            for milestone in cut.milestones {
                if let kept = previous[milestone.id], kept.port == cut.foodPort,
                   kept.milestone.temperature == milestone.temperature {
                    continue
                }
                countsFrom[milestone.id] = next
            }
        }
    }

    /// `GET /cooks/{cookId}/chart`.
    public func chart(_ input: Operations.GetCookChart.Input) -> Operations.GetCookChart.Output {
        let id = input.path.cookId
        guard let cook = cooks.first(where: { $0.id == id }), id != Self.noChartCookID else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        if id == Self.failsOnceCookID, !chartFailed {
            chartFailed = true
            return .internalServerError(.init(body: .json(error(.internalServerError, "Internal server error"))))
        }
        let points: [Components.Schemas.CookChartPoint]
        if id.hasPrefix("seeded-cook-") {
            points = Self.seededPoints(from: cook.startTime)
        } else if cook.status == .active {
            points = []
        } else {
            points = bucketed(cook)
        }
        return .ok(.init(body: .json(CookChart(
            cookId: cook.id,
            deviceId: cook.deviceId,
            startTime: cook.startTime,
            endTime: cook.endTime,
            bucketSeconds: Self.seededBucketSeconds,
            points: points
        ))))
    }

    /// A reading `StubLive` pushed. It also reaches, on the device's running
    /// cook, each pending Milestone whose Cut's Food Port reads at or above it
    /// on this reading and the one before, both since the start or the edit
    /// that made it pending, as the API's rule does. Returns the cook when
    /// this reading reached one of its Milestones, so `StubLive` sends
    /// `cook_changed` as record-targets-reached.ts does (#734); nil otherwise.
    @discardableResult
    public func record(_ message: TemperatureMessage, at: Date) -> Cook? {
        let previousIndex = (readings[message.deviceId]?.count ?? 0) - 1
        let previous = readings[message.deviceId]?.last?.message
        readings[message.deviceId, default: []].append((at, message))
        guard let previous,
              let index = cooks.firstIndex(where: { $0.deviceId == message.deviceId && $0.status == .active })
        else { return nil }
        let before = cooks[index]
        cooks[index].cuts = cooks[index].cuts?.map { cut in
            var cut = cut
            let now = Self.port(cut.foodPort, in: message)
            let before = Self.port(cut.foodPort, in: previous)
            cut.milestones = cut.milestones.map { milestone in
                var milestone = milestone
                if milestone.state == .pending, let now, let before,
                   previousIndex >= countsFrom[milestone.id, default: 0],
                   now >= milestone.temperature, before >= milestone.temperature {
                    milestone.state = .reached
                    milestone.reachedAt = at
                }
                return milestone
            }
            return cut
        }
        return cooks[index] == before ? nil : cooks[index]
    }

    private static func port(_ port: Components.Schemas.FoodPort, in message: TemperatureMessage) -> Double? {
        switch port {
        case ._1: message.food1Temp
        case ._2: message.food2Temp
        case ._3: message.food3Temp
        case ._4: message.food4Temp
        }
    }

    /// `POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge`: a reached
    /// Milestone becomes acknowledged, and its Smoker Target the cook's; a
    /// pending or acknowledged one is returned unchanged. Not running: 409.
    public func acknowledge(_ input: Operations.AcknowledgeMilestone.Input) -> Operations.AcknowledgeMilestone.Output {
        guard let index = cooks.firstIndex(where: { $0.id == input.path.cookId }) else {
            return .notFound(.init(body: .json(error(.notFound, "Cook not found"))))
        }
        let id = input.path.milestoneId
        guard let cutIndex = cooks[index].cuts?.firstIndex(where: { $0.milestones.contains { $0.id == id } }),
              let milestoneIndex = cooks[index].cuts?[cutIndex].milestones.firstIndex(where: { $0.id == id })
        else {
            return .notFound(.init(body: .json(error(.notFound, "Milestone not found"))))
        }
        guard cooks[index].status == .active else {
            return .conflict(.init(body: .json(error(.cookNotActive, "The cook is not running"))))
        }
        var milestone = cooks[index].cuts![cutIndex].milestones[milestoneIndex]
        if milestone.state == .reached {
            milestone.state = .acknowledged
            milestone.acknowledgedAt = now()
            if let target = milestone.smokerTarget { cooks[index].smokerTarget = target }
            cooks[index].cuts![cutIndex].milestones[milestoneIndex] = milestone
        }
        return .ok(.init(body: .json(cooks[index])))
    }

    /// A seeded cook's 360 one-minute buckets: smoker around 225 °F, Food Port 1
    /// rising towards 200 °F, Food Port 2 rising more slowly with two gaps.
    static func seededPoints(from start: Date) -> [Components.Schemas.CookChartPoint] {
        func line(_ avg: Double, spread: Double) -> Components.Schemas.CookChartProbeLine {
            func round(_ value: Double) -> Double { (value * 10).rounded() / 10 }
            return .init(min: round(avg - spread), max: round(avg + spread), avg: round(avg))
        }
        return (0..<360).map { minute in
            let m = Double(minute)
            let food2Unplugged = minute < 10 || (120..<165).contains(minute)
            return .init(
                t: start.addingTimeInterval(m * 60),
                smoker: line(225 + 10 * sin(m / 20), spread: 4),
                food1: line(40 + 160 * (1 - exp(-m / 120)), spread: 0.5),
                food2: food2Unplugged ? nil : line(38 + 150 * (1 - exp(-m / 150)), spread: 0.5)
            )
        }
    }

    /// The readings pushed for `cook`'s device from its start to the end of
    /// the minute it ended in, in one-minute buckets from the start of the
    /// first minute. (The API stops at `endTime` itself; UI test mode's clock
    /// stands still, so a cook can end in the very instant of its readings.)
    private func bucketed(_ cook: Cook) -> [Components.Schemas.CookChartPoint] {
        let bucket = TimeInterval(Self.seededBucketSeconds.rawValue)
        let first = (cook.startTime.timeIntervalSince1970 / bucket).rounded(.down) * bucket
        let end = cook.endTime.map {
            Date(timeIntervalSince1970: (($0.timeIntervalSince1970 / bucket).rounded(.down) + 1) * bucket)
        } ?? .distantFuture
        var buckets: [Int: [TemperatureMessage]] = [:]
        for (at, message) in readings[cook.deviceId] ?? [] where at >= cook.startTime && at < end {
            buckets[Int(((at.timeIntervalSince1970 - first) / bucket).rounded(.down)), default: []].append(message)
        }
        func line(_ values: [Double]) -> Components.Schemas.CookChartProbeLine? {
            guard let low = values.min(), let high = values.max() else { return nil }
            return .init(min: low, max: high, avg: values.reduce(0, +) / Double(values.count))
        }
        return buckets.keys.sorted().map { k in
            let messages = buckets[k] ?? []
            return .init(
                t: Date(timeIntervalSince1970: first + Double(k) * bucket),
                smoker: line(messages.compactMap(\.smokerTemp)),
                food1: line(messages.compactMap(\.food1Temp)),
                food2: line(messages.compactMap(\.food2Temp)),
                food3: line(messages.compactMap(\.food3Temp)),
                food4: line(messages.compactMap(\.food4Temp))
            )
        }
    }

    /// The devices that have an active cook: where `StubLive` pushes readings.
    public func activeDeviceIDs() -> [String] {
        cooks.filter { $0.status == .active }.map(\.deviceId)
    }

    static func token(_ offset: Int) -> String { "stub-offset-\(offset)" }

    static func offset(_ token: String) -> Int? {
        guard token.hasPrefix("stub-offset-") else { return nil }
        return Int(token.dropFirst("stub-offset-".count))
    }

    private func error(_ code: Components.Schemas.ErrorCode, _ message: String) -> Components.Schemas.ErrorResponse {
        .init(error: code, message: message, requestId: StubDevices.requestID)
    }
}
