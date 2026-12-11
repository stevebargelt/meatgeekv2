import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// #873: the cook screen catches up every time its live connection comes up
/// (the first start, an automatic reconnect, and a return from the
/// background): it reads the chart and the cook again. The stub API answers
/// in process, the fake hub connects, drops and reconnects when told, and
/// every wait is for a model's own counters: nothing waits in real time.

/// One active cook's screen over a stub server whose stored chart and cook
/// the test changes between connects.
@MainActor
final class CatchUpHarness {
    typealias F = ChartFixtures

    /// One-minute buckets of the smoker from `t0`, one per minute.
    static func minutes(_ count: Int) -> CookChart {
        F.chart(
            (0..<count).map { i in .init(t: F.t0.addingTimeInterval(Double(i) * 60), smoker: F.line(220, 230, 225)) },
            bucket: ._60
        )
    }

    let active: Cook
    let hubs = FakeHubs()
    /// The chart and the cook as the server stores them now.
    let chart: Box<CookChart>
    let cook: Box<Cook>
    /// `GET /cooks/{cookId}` answers 500 while this is true.
    let cookFails = Box(false)
    /// `GET /cooks/{cookId}/chart` answers 500 while this is true.
    let chartFails = Box(false)
    let chartCalls = Box(0)
    let cookReads = Box(0)
    /// Held: the chart call with this number waits on `chartGate`.
    let heldChartCall = Box(0)
    let chartGate = Gate()
    /// What the held chart call answers.
    let heldChart = Box(CatchUpHarness.minutes(1))
    private(set) var detail: CookDetailModel!

    init(chart: CookChart) {
        var active = CookFixtures.cook("c1", device: "box", status: .active, name: "Brisket")
        active.smokerTarget = 225
        self.active = active
        self.chart = Box(chart)
        self.cook = Box(active)
    }

    func open() async {
        let clock = VirtualClock()
        var api = CookFixtures.api(active: [active]) { [active] _ in CookFixtures.page([active]) }
        let (served, fails, reads) = (cook, cookFails, cookReads)
        api.getCookHandler = { _ in
            reads.value += 1
            if fails.value {
                return .internalServerError(.init(body: .json(CookFixtures.error(.internalServerError, "boom"))))
            }
            return .ok(.init(body: .json(served.value)))
        }
        let (stored, calls, held, gate, heldChart) = (chart, chartCalls, heldChartCall, chartGate, heldChart)
        let chartFailing = chartFails
        api.getCookChartHandler = { _ in
            calls.value += 1
            if chartFailing.value {
                return .internalServerError(.init(body: .json(CookFixtures.error(.internalServerError, "boom"))))
            }
            if calls.value == held.value {
                await gate.pass()
                return .ok(.init(body: .json(heldChart.value)))
            }
            return .ok(.init(body: .json(stored.value)))
        }
        api.negotiateHandler = { _ in .ok(.init(body: .json(LiveFixtures.info(1)))) }
        api.getCurrentTemperaturesHandler = { _ in .notFound(.init(body: .json(CookFixtures.error(.noReadings, "none")))) }
        let session = SessionModel(tokenProvider: FakeTokenProvider(account: DeviceFixtures.account), api: api)
        await session.restore()
        let devices = DevicesModel(session: session, now: { fixedNow })
        await devices.start()
        let cooks = CooksModel(
            devices: devices, now: { fixedNow },
            live: LiveServices(createHub: hubs.factory, sleep: clock.sleep, metrics: NoAppMetrics())
        )
        await cooks.start()
        detail = CookDetailModel(cookID: active.id, cooks: cooks)
        detail.appear()
        await detail.start()
        await caughtUp(1)
    }

    var live: LivePanelModel { detail.live! }
    var chartModel: CookChartModel { detail.chart! }

    /// Waits until the screen has caught up `count` times and every read it
    /// started has answered.
    func caughtUp(_ count: Int, sourceLocation: SourceLocation = #_sourceLocation) async {
        await until("caught up \(count) times", sourceLocation: sourceLocation) {
            detail.live?.status == .connected && detail.catchUps >= count && !detail.isReReading
                && detail.chart.map { $0.loadsAnswered == $0.loadsStarted } == true
        }
        #expect(detail.catchUps == count, sourceLocation: sourceLocation)
    }
}

@Suite("Cook screen: catching up on every connect (#873)")
@MainActor
struct CookScreenCatchUpTests {
    typealias F = ChartFixtures
    typealias H = CatchUpHarness

    @Test("the first connect reads the chart and the cook again, beside the reads that opened the screen")
    func firstConnect() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        // One read each to open the screen, one more each on the first connect.
        #expect(h.chartCalls.value == 2)
        #expect(h.cookReads.value == 2)
        #expect(h.chartModel.state == .loaded(H.minutes(3)))
        h.detail.disappear()
    }

    @Test("after an automatic reconnect the chart has the Readings stored meanwhile, the cook is the one read again, and a pushed Reading inside the new chart's last minute is drawn once")
    func reconnect() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        let hub = try #require(h.hubs.latest)
        // A Reading pushed just before the drop, 10 s into the fourth minute:
        // drawn after the three stored minutes.
        let pushedAt = F.t0.addingTimeInterval(3 * 60 + 10)
        hub.emit(F.reading(at: pushedAt))
        await until("the push's re-read") { !h.detail.isReReading }
        #expect(try #require(h.chartModel.series).rows.count == 4)

        hub.reconnecting()
        #expect(h.live.status == .reconnecting)
        // Meanwhile the server stored five more minutes, and a Milestone of
        // the cook moved its Smoker Target.
        var changed = h.active
        changed.smokerTarget = 250
        h.chart.value = H.minutes(8)
        h.cook.value = changed
        hub.reconnected()
        await h.caughtUp(2)

        let series = try #require(h.chartModel.series)
        // The eight stored minutes, and nothing else: the pushed Reading is
        // inside them, so it is not drawn a second time.
        #expect(series.rows.count == 8)
        #expect(series.rows.map(\.t) == H.minutes(8).points.map(\.t))
        #expect(!series.rows.contains { $0.t == pushedAt })
        #expect(h.detail.cook == changed)
        #expect(h.live.smokerTarget == 250)
        // The same connection, caught up: no second hub.
        #expect(h.hubs.hubs.count == 1)
        h.detail.disappear()
    }

    @Test("after a return from the background the chart has the Readings stored meanwhile and the cook is the one read again")
    func returnFromBackground() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        h.detail.setScenePhase(.background)
        #expect(try #require(h.hubs.latest).stops == 1)
        #expect(!h.live.isConnected)

        var changed = h.active
        changed.smokerTarget = 275
        h.chart.value = H.minutes(20)
        h.cook.value = changed
        h.detail.setScenePhase(.active)
        await h.caughtUp(2)

        #expect(h.hubs.hubs.count == 2)
        #expect(h.chartModel.state == .loaded(H.minutes(20)))
        #expect(try #require(h.chartModel.series).rows.count == 20)
        #expect(h.detail.cook == changed)
        #expect(h.live.smokerTarget == 275)
        h.detail.disappear()
    }

    @Test("a catch-up chart read overtaken by a newer one changes nothing")
    func overtakenChartRead() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        #expect(h.chartCalls.value == 2)
        let hub = try #require(h.hubs.latest)

        // The first reconnect's chart read is held, and answers late with
        // the chart as it was before the second reconnect.
        h.heldChartCall.value = 3
        h.heldChart.value = H.minutes(5)
        hub.reconnecting()
        hub.reconnected()
        await h.chartGate.waitUntilEntered()

        h.chart.value = H.minutes(9)
        hub.reconnecting()
        hub.reconnected()
        await until("the second reconnect's chart") { h.chartModel.state == .loaded(H.minutes(9)) }

        h.chartGate.open()
        await h.caughtUp(3)
        #expect(h.chartCalls.value == 4)
        #expect(h.chartModel.state == .loaded(H.minutes(9)))
        h.detail.disappear()
    }

    @Test("a catch-up cook read that fails keeps the cook on screen; the next connect corrects it")
    func failedCookRead() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        let hub = try #require(h.hubs.latest)

        h.cookFails.value = true
        hub.reconnecting()
        hub.reconnected()
        await h.caughtUp(2)
        #expect(h.cookReads.value == 3)
        #expect(h.detail.state == .loaded(h.active))
        #expect(h.detail.live === h.live)

        var changed = h.active
        changed.smokerTarget = 240
        h.cook.value = changed
        h.cookFails.value = false
        hub.reconnecting()
        hub.reconnected()
        await h.caughtUp(3)
        #expect(h.detail.cook == changed)
        h.detail.disappear()
    }

    @Test("a catch-up chart read that fails keeps the chart on screen; the next connect corrects it")
    func failedChartRead() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        let hub = try #require(h.hubs.latest)

        h.chartFails.value = true
        hub.reconnecting()
        hub.reconnected()
        await h.caughtUp(2)
        #expect(h.chartCalls.value == 3)
        #expect(h.chartModel.state == .loaded(H.minutes(3)))

        h.chart.value = H.minutes(6)
        h.chartFails.value = false
        hub.reconnecting()
        hub.reconnected()
        await h.caughtUp(3)
        #expect(h.chartModel.state == .loaded(H.minutes(6)))
        h.detail.disappear()
    }

    @Test("a failed chart Retry still shows the problem")
    func failedRetryShowsProblem() async throws {
        let h = H(chart: H.minutes(3))
        await h.open()
        h.chartFails.value = true
        h.chartModel.retry()
        await h.chartModel.waitForLoad()
        guard case .failed(let problem) = h.chartModel.state else {
            Issue.record("expected the problem, got \(h.chartModel.state)")
            return
        }
        #expect(problem.status == 500)
        h.detail.disappear()
    }
}
