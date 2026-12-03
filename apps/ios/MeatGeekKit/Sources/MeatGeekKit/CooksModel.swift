import Foundation
public import MeatGeekAPI
import Observation

// Lets SwiftUI list cooks and present them by id.
extension Components.Schemas.Cook: Identifiable {}

/// The Cooks tab: the caller's cooks, newest first, 20 at a time with "Load
/// more", filtered by device and status. Mirrors
/// apps/web/src/cooks/cooks-page.tsx.
///
/// It is also where a started or stopped cook is announced (`apply(_:)`), so
/// the list and the devices' active cooks show it without a re-read.
@MainActor
@Observable
public final class CooksModel {
    public enum ListState: Equatable, Sendable {
        case loading
        /// `continuationToken`: the last page's, sent for the next one.
        case loaded(cooks: [Cook], continuationToken: String?, hasMore: Bool)
        case failed(APIProblem)
    }

    /// A device the list can be filtered by.
    public struct DeviceOption: Equatable, Hashable, Sendable, Identifiable {
        public let id: String
        public let name: String
    }

    public nonisolated static let pageSize = 20
    /// The statuses the list can be filtered by (STATUS_FILTERS).
    public nonisolated static let statusFilters: [Components.Schemas.CookStatus] = [.active, .completed]
    public nonisolated static let emptyMessage = "You have no cooks yet. Start one with Start a cook (+)."
    public nonisolated static let noDevicesEmptyMessage = "You have no cooks yet."
    public nonisolated static let filteredEmptyMessage = "No cooks match these filters."

    public private(set) var list: ListState = .loading
    /// A "Load more" is running.
    public private(set) var loadingMore = false
    /// Why the last "Load more" failed. Shown under the list, which stays.
    public private(set) var moreProblem: APIProblem?
    public private(set) var deviceFilter: String?
    public private(set) var statusFilter: Components.Schemas.CookStatus?

    @ObservationIgnored public let session: SessionModel
    /// The devices, for their names and active cooks.
    @ObservationIgnored public let devices: DevicesModel
    /// The clock an active cook's elapsed time is measured on.
    @ObservationIgnored public let now: @Sendable () -> Date
    /// What an active cook's live panel connects with; nil: no live panel.
    @ObservationIgnored public let live: LiveServices?
    /// Alerts on this phone: a running cook's screen asks for permission and
    /// says when alerts are off. Nil: no alerts (some tests).
    @ObservationIgnored public let notifications: NotificationsModel?
    @ObservationIgnored private let firstLoad = FirstLoad()
    /// Bumped on every reload, so a page that arrives for an old filter is
    /// dropped instead of shown or appended.
    @ObservationIgnored private var generation = 0

    /// Keeps a lock-screen activity for each running cook started here; nil:
    /// none.
    @ObservationIgnored public let activities: CookActivityTracker?

    /// - Parameters:
    ///   - activities: the lock-screen activities; nil: the app shows none.
    ///   - activityLive: what the activities follow readings with; nil:
    ///     they are started and ended, never updated with readings.
    public init(
        devices: DevicesModel,
        now: @escaping @Sendable () -> Date = { Date() },
        live: LiveServices? = nil,
        notifications: NotificationsModel? = nil,
        activities: (any LiveActivities)? = nil,
        activityLive: LiveServices? = nil
    ) {
        self.session = devices.session
        self.devices = devices
        self.now = now
        self.live = live
        self.notifications = notifications
        self.activities = activities.map { port in
            CookActivityTracker(session: devices.session, activities: port, live: activityLive, now: now) { [weak devices] deviceID in
                devices?.device(id: deviceID)?.configuration?.temperatureUnit ?? .fahrenheit
            }
        }
        self.activities?.onCookStopped = { [weak self] cook in self?.apply(cook) }
        // An alert's Acknowledge action (#357): the lists and the lock screen
        // show the answered cook.
        notifications?.onAcknowledged = { [weak self] cook in self?.apply(cook) }
    }

    /// The first time the tab shows: page one. Later calls wait for it and
    /// read nothing more; a caller that goes away does not stop it (`FirstLoad`).
    public func start() async {
        await firstLoad.run { [self] in await reload(showLoading: true) }
    }

    /// Pull to refresh: page one again, keeping the list on screen until it
    /// answers.
    public func refresh() async {
        await reload(showLoading: false)
    }

    /// Only cooks on this device (nil: every device); restarts at page one.
    public func setDeviceFilter(_ deviceID: String?) async {
        guard deviceID != deviceFilter else { return }
        deviceFilter = deviceID
        await reloadForFilters()
    }

    /// Only cooks in this status (nil: any); restarts at page one.
    public func setStatusFilter(_ status: Components.Schemas.CookStatus?) async {
        guard status != statusFilter else { return }
        statusFilter = status
        await reloadForFilters()
    }

    /// Every cook again; restarts at page one.
    public func clearFilters() async {
        guard isFiltered else { return }
        deviceFilter = nil
        statusFilter = nil
        await reloadForFilters()
    }

    /// Page one for filters just changed. A cancelled read has no list for
    /// these filters to keep (the one before was for other filters), so it
    /// says the read was interrupted, and Try again reads it (#492).
    private func reloadForFilters() async {
        firstLoad.skip()
        guard await !reload(showLoading: true) else { return }
        list = .failed(APIProblem(message: SessionModel.interruptedMessage))
    }

    /// The next page, with the last page's continuation token, appended. A
    /// failure keeps the list and says why in `moreProblem`.
    ///
    /// The page goes onto the list as it is when the page arrives, not as it
    /// was when it was asked for, so a cook `apply(_:)` started or stopped
    /// meanwhile stays. A cook already listed (e.g. one `apply(_:)` put on
    /// top) is not listed twice.
    public func loadMore() async {
        guard case .loaded(_, let token, true) = list, !loadingMore else { return }
        let mine = generation
        loadingMore = true
        moreProblem = nil
        let page = await fetchPage(continuationToken: token)
        guard generation == mine else { return }
        loadingMore = false
        switch page {
        case .page(let page):
            let current = cooks
            let listed = Set(current.map(\.id))
            let added = page.cooks.filter { !listed.contains($0.id) }
            list = .loaded(cooks: current + added, continuationToken: page.continuationToken, hasMore: page.hasMore)
        case .problem(let problem):
            moreProblem = problem
        case .sessionEnded, .cancelled:
            break
        }
    }

    /// A cook was started or stopped here: it replaces the listed one with
    /// the same id, or goes on top when it is new, or leaves the list when it
    /// no longer matches the filters. The devices' active cooks follow.
    public func apply(_ cook: Cook) {
        devices.apply(cook)
        activities?.cookChanged(cook)
        guard case .loaded(var cooks, let token, let hasMore) = list else { return }
        let matches = (deviceFilter == nil || deviceFilter == cook.deviceId)
            && (statusFilter == nil || statusFilter == cook.status)
        if let index = cooks.firstIndex(where: { $0.id == cook.id }) {
            if matches { cooks[index] = cook } else { cooks.remove(at: index) }
        } else if matches {
            cooks.insert(cook, at: 0)
        }
        list = .loaded(cooks: cooks, continuationToken: token, hasMore: hasMore)
    }

    // MARK: What the screens show

    public var cooks: [Cook] {
        if case .loaded(let cooks, _, _) = list { return cooks }
        return []
    }

    public var hasMore: Bool {
        if case .loaded(_, _, let hasMore) = list { return hasMore }
        return false
    }

    public var isFiltered: Bool { deviceFilter != nil || statusFilter != nil }

    /// What an empty list says: no cooks at all, or none for these filters.
    /// With no devices, Start a cook is greyed out and the note above the
    /// list says to claim one, so the empty text does not point at it.
    public var emptyText: String {
        if isFiltered { return Self.filteredEmptyMessage }
        return startChoice == .noDevices ? Self.noDevicesEmptyMessage : Self.emptyMessage
    }

    /// The device's name, or its id when it is not one of the caller's
    /// devices (released, or the devices are not read yet): `deviceLabel`.
    public func deviceName(for deviceID: String) -> String {
        devices.device(id: deviceID)?.name ?? deviceID
    }

    /// Which devices the Cooks tab's Start a cook offers (#572), or why it is
    /// greyed out.
    public enum StartChoice: Equatable, Sendable {
        /// The devices, or which of them are cooking, are not known yet (or
        /// the devices could not be read: the Devices tab says why).
        case loading
        /// The Owner has no devices.
        case noDevices
        /// Every device has an Active Cook.
        case allBusy
        /// The devices with no Active Cook, in the devices list's order.
        case devices([Device])

        public nonisolated static let noDevicesNote = "Claim a Device to start a Cook"
        public nonisolated static let allBusyNote = "Every Device has an Active Cook"

        public var canStart: Bool {
            if case .devices = self { return true }
            return false
        }

        /// The line at the top of the Cooks list saying why Start a cook is
        /// greyed out; nil while it is on, or while the devices load.
        public var note: String? {
            switch self {
            case .noDevices: Self.noDevicesNote
            case .allBusy: Self.allBusyNote
            case .loading, .devices: nil
            }
        }
    }

    /// The Cooks tab's Start a cook: the devices with no Active Cook. When
    /// the Active Cooks lookup failed, every device is offered, as the
    /// Devices tab then offers Start cook on each; the API refuses a busy
    /// one with 409, which the form shows.
    public var startChoice: StartChoice {
        guard case .loaded(let all, _) = devices.list else { return .loading }
        let free: [Device]
        switch devices.activeCooks {
        case .loading: return .loading
        case .failed: free = all
        case .loaded: free = all.filter { devices.activeCook(for: $0) == nil }
        }
        if all.isEmpty { return .noDevices }
        return free.isEmpty ? .allBusy : .devices(free)
    }

    /// The Cooks tab's start form, with a picker of `startChoice`'s devices;
    /// nil while Start a cook is greyed out.
    public func startCook() -> StartCookModel? {
        guard case .devices(let free) = startChoice else { return nil }
        return StartCookModel(choosingFrom: free, cooks: self)
    }

    /// The caller's devices, plus the filtered one when it is not among them
    /// (e.g. released): `deviceOptions`.
    public var deviceOptions: [DeviceOption] {
        var options = devices.devices.map { DeviceOption(id: $0.id, name: $0.name) }
        if let deviceFilter, !options.contains(where: { $0.id == deviceFilter }) {
            options.append(DeviceOption(id: deviceFilter, name: deviceFilter))
        }
        return options
    }

    // MARK: Reads

    private enum Page {
        case page(Components.Schemas.CookListResponse)
        case problem(APIProblem)
        case sessionEnded
        /// The request was cancelled: no answer, nothing to show (#492).
        case cancelled
    }

    /// Page one. Returns false when the request was cancelled (#492): the
    /// list is left as it is, a pull to refresh's list on screen or the
    /// loading state, and the caller decides what that means.
    @discardableResult
    private func reload(showLoading: Bool) async -> Bool {
        generation += 1
        let mine = generation
        loadingMore = false
        moreProblem = nil
        if showLoading { list = .loading }
        let page = await fetchPage(continuationToken: nil)
        guard generation == mine else { return true }
        switch page {
        case .page(let page):
            list = .loaded(cooks: page.cooks, continuationToken: page.continuationToken, hasMore: page.hasMore)
        case .problem(let problem):
            list = .failed(problem)
        case .sessionEnded:
            break
        case .cancelled:
            return false
        }
        return true
    }

    /// `GET /cooks?limit=20` with the filters and, after page one, the
    /// previous page's continuation token.
    private func fetchPage(continuationToken: String?) async -> Page {
        let query = Operations.ListCooks.Input.Query(
            deviceId: deviceFilter,
            status: statusFilter,
            limit: Self.pageSize,
            continuationToken: continuationToken
        )
        do {
            let output = try await session.perform { api in try await api.listCooks(query: query) }
            switch output {
            case .ok(let ok):
                return .page(try ok.body.json)
            case .unauthorized:
                session.endSession()
                return .sessionEnded
            case .badRequest(let response):
                return .problem(APIProblem(status: 400, body: try? response.body.json))
            case .internalServerError(let response):
                return .problem(APIProblem(status: 500, body: try? response.body.json))
            case .undocumented(let status, let payload):
                return .problem(APIProblem(status: status, undocumented: payload))
            }
        } catch SessionError.sessionEnded {
            return .sessionEnded
        } catch is CancellationError {
            return .cancelled
        } catch {
            return .problem(APIProblem(error: error))
        }
    }
}
