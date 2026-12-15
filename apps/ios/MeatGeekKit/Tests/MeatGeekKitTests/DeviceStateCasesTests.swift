import Foundation
import MeatGeekAPI
import Testing
@testable import MeatGeekKit

/// #957: the shared table of Device state cases (#967,
/// libs/api-specs/device-state/cases.json; its README says how each side
/// loads it). The API, the web and iOS each run it, so the three agree by
/// test. Here every row drives a `LivePanelModel` with the row's reading
/// interval, IoT Hub's word (`GET /devices` saying Online or Offline) and a
/// Reading of the row's age, and the panel's state and badge must be the row's.
///
/// The file is read from the checkout by path: simulator tests run on the Mac
/// and read its files.
enum DeviceStateCases {
    struct Table: Decodable {
        let liveWindowIntervals: Int
        let cases: [Row]
    }

    struct Age: Decodable, Sendable {
        let liveWindows: Int?
        let seconds: Int?
    }

    struct Row: Decodable, Sendable, CustomTestStringConvertible {
        let name: String
        let connected: Bool
        let readingIntervalS: Int
        let readingAge: Age?
        let state: String
        let badge: String

        var testDescription: String { name }

        /// The age in seconds, as the table's README works it out:
        /// liveWindows × the contract's window × the interval + seconds.
        var ageSeconds: Int? {
            readingAge.map {
                ($0.liveWindows ?? 0) * LivePanelModel.liveWindowIntervals * readingIntervalS + ($0.seconds ?? 0)
            }
        }
    }

    /// libs/api-specs/device-state/cases.json, from this file up to the
    /// repository root.
    static let url: URL = {
        var root = URL(fileURLWithPath: #filePath)
        // DeviceStateCasesTests.swift, MeatGeekKitTests, Tests, MeatGeekKit, ios, apps.
        for _ in 0..<6 { root.deleteLastPathComponent() }
        return root.appendingPathComponent("libs/api-specs/device-state/cases.json")
    }()

    static let table: Result<Table, any Error> = Result {
        try JSONDecoder().decode(Table.self, from: Data(contentsOf: url))
    }

    /// The rows, or none when the file does not load (`loads` then fails).
    static var rows: [Row] { (try? table.get())?.cases ?? [] }
}

@Suite("#957: the shared table of Device state cases")
@MainActor
struct DeviceStateCasesTests {
    @Test("the table loads, has rows, and was written for the contract's Live window")
    func loads() throws {
        let table = try DeviceStateCases.table.get()
        #expect(!table.cases.isEmpty)
        #expect(Set(table.cases.map(\.name)).count == table.cases.count)
        #expect(table.liveWindowIntervals == LivePanelModel.liveWindowIntervals)
    }

    @Test("the Live window is the bundled contract's one LiveWindowIntervals value")
    func windowFromContract() {
        #expect(Components.Schemas.LiveWindowIntervals.allCases.map(\.rawValue) == [LivePanelModel.liveWindowIntervals])
    }

    @Test("the live panel shows each row's state and badge", arguments: DeviceStateCases.rows)
    func row(_ row: DeviceStateCases.Row) async throws {
        let p = PanelHarness(configuration: .init(pollingInterval: row.readingIntervalS))
        p.device.liveness = .init(state: row.connected ? .online : .offline, latestReadingAt: nil)
        await p.open()
        #expect(p.model.liveWindow == TimeInterval(LivePanelModel.liveWindowIntervals * row.readingIntervalS))
        if let age = row.ageSeconds {
            p.hub.emit(LiveFixtures.temperature(at: 0))
            p.now.value = fixedNow.addingTimeInterval(TimeInterval(age))
        }
        let display = p.display
        #expect(display.state.rawValue == row.state)
        #expect(display.badge == row.badge)
        p.model.disappear()
    }
}
