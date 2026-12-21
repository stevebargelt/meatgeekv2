import UIKit
import XCTest

/// Every real-time bound the live proof uses. Each is a row of "Real-time
/// waits" in docs/development/live-acceptance.md ("The iOS proof's waits");
/// change one only with a reason there.
enum LiveBound {
    /// One app screen or one API round trip after sign-in: a list, a form
    /// closing, a status changing. A dev Function App cold start is about 10 s.
    static let app: TimeInterval = 30
    /// One of Microsoft's sign-in pages after the first (password, second
    /// factor, "Stay signed in?", the return to the app) showing its element:
    /// warm navigations in a sheet that has already loaded a page.
    static let signInStep: TimeInterval = 30
    /// #825: from the tap on Continue on the system sign-in alert to
    /// Microsoft's first page (the UPN page), the app's sign-in error or its
    /// signed-out screen. The sheet's first load, on CI's cold simulator: over
    /// 20 runs (46541326135–47730718423) the UPN page came 12.8–41.2 s
    /// after MSAL's alert, five of them within 4 s of the old 30 s bound or
    /// past it; 47789700187 failed at 30 s with the page still loading.
    static let upnPage: TimeInterval = 90
    /// MSAL's outcome once the app shows "Signing in…" after the tap on Sign
    /// in with Microsoft: the system "wants to use … to sign in" alert,
    /// Microsoft's first page, the app's sign-in error or its signed-out
    /// screen. (The tap itself being taken is `app`.) #450: on CI the alert
    /// came 2.5–7 s after the tap, once 29.2 s, and three runs failed at 30 s.
    static let consent: TimeInterval = 90
    /// #914: after the tap on the system sign-in alert's Continue, how long
    /// the alert may stay up before it is tapped once more. A tap that lands
    /// dismisses it within a second.
    static let alertRetap: TimeInterval = 5
    /// The edit menu's Paste item, after a tap on a field (or a long press,
    /// `pastePress`, on a focused one; each touch is given `pasteRetap`, and
    /// a field that does not take taps is looked at again every `poll`). #1082: 10 s ran out on Microsoft's UPN and password
    /// fields (runs 50661024481, 50663259976); the bound now also covers the
    /// wait for the field to take taps.
    static let pasteMenu: TimeInterval = 20
    static let pasteRetap: TimeInterval = 2
    /// #1082: the long press on a focused field that opens its edit menu.
    static let pastePress: TimeInterval = 1
    /// #921: after a tap on a field, how long `Live.type` waits for its
    /// keyboard focus before tapping once more.
    static let focusRetap: TimeInterval = 5
    /// From the tap on Paste to the field holding the pasted value. The paste
    /// lands asynchronously (in the sign-in sheet, another process reads the
    /// pasteboard), and on a CI simulator one tap alone takes several seconds.
    static let pasted: TimeInterval = 20
    /// From the tap on Start to the cook screen showing a pushed reading.
    static let push: TimeInterval = 90
    /// #434: from the cook screen showing a new cook to the notification
    /// permission prompt over it (only on a run whose simulator has not
    /// answered it yet). Counts against `push`.
    static let alert: TimeInterval = 5
    /// #879: from the Home press to the app's state reading background.
    /// The system moves it within a second; this is room for a slow CI
    /// simulator. #1003: a third of it each for Home, Springboard and
    /// Settings (`LiveProofUITests.Escape`).
    static let background: TimeInterval = 15
    /// #879: from writing `backgrounded` to the runner's `sent`: it notices
    /// within a second, waits until 2 s past the next whole minute (#891: the
    /// stored chart leaves out the claim's own minute; at most 62 s), stops
    /// its sender, connects simdevice to IoT Hub through DPS (a few seconds;
    /// the runner's twin sync allows 60 s) and sends 5 Readings with no gap.
    static let burst: TimeInterval = 95
    /// #879: how long the app stays in the background after the burst's
    /// `sent`, so the chart can hold the burst by the time it comes back and
    /// its catch-up read can show it with no pull to refresh. The rollup's
    /// change feed polls every 30 s once drained (`feedPollDelay` in
    /// apps/api/src/functions/temperatures/rollup-temperatures.ts), then
    /// folds the batch in one write; 5 s is room for IoT Hub's route to
    /// Cosmos and that write. A later rollup is waited for by looking
    /// (`rollupCap`), not by a longer sleep.
    static let rollup: TimeInterval = 35
    /// #960: from the burst's `sent` to the cook screen's chart showing it
    /// after pulls to refresh (step 6d), when the catch-up read came before
    /// the rollup had stored it. On dev's Flex Consumption the feed's host
    /// drains and restarts every few minutes, and a restarted host starts and
    /// leases before it folds anything: runs 49210486482 and 49318093161 had
    /// no burst on the chart 65 s after it was sent.
    static let rollupCap: TimeInterval = 150
    /// #960: step 6d pulls to refresh about this often while it waits for
    /// the burst; between pulls it looks every `poll`.
    static let refreshPace: TimeInterval = 10
    /// #881: from the runner's `sent` (the burst, the run's last Reading) to
    /// the live badge reading Online or Offline. The panel is Live for the
    /// contract's Live window after the Reading (`LiveWindowIntervals`, 3
    /// reading intervals, #957; 90 s at the Device's default 30 s:
    /// a claim stores the default), then reads the Device's state at its next
    /// re-read of GET /devices (`deviceRereadInterval`, 30 s): 120 s, and 30 s
    /// for that request on a cold Function App. Step 6's rollup wait and its
    /// chart check spend about 40 s of it, so step 7 adds at most about 110 s;
    /// when 6d waits out a late rollup (#960) they can spend all of it
    /// (`rollupCap`), and step 7 then takes one look at the badge.
    static let leftLive: TimeInterval = 150
    /// #881: how much older than the runner's `sent` the burst's Readings can
    /// be: stamped from when its simdevice started, which connects to IoT Hub
    /// first (a few seconds). A badge older than `sent` by more names an
    /// earlier run's Reading.
    static let readingFromThisRun: TimeInterval = 60
    /// `VerifyUITests.testCutsMilestones` (#737): from the screen showing the
    /// Milestone Pending to it showing Reached. The runner's 20 Readings, 2 s
    /// apart (40 s), then one `cook_changed` push. Measured 4.2 s (the second
    /// Reading reached it).
    static let milestoneReached: TimeInterval = 180
    /// #1036: the live proof's steps 5.1–5.3, from a call through the API
    /// (its answer) to the open cook screen first reading what it set: one
    /// `cook_changed` push, then the screen's `GET /cooks/{cookId}`. The
    /// screen reads one at a time (`reReadAfterPush`), and a Reading pushed
    /// every 2 s starts one, so the read after the push can wait behind one
    /// in flight. Each read is at worst MeatGeekKit's `RequestPolicy` (15 s ×
    /// 2 attempts): 60 s for two, 5 s for the push. Run 50658371711 failed 5.3c
    /// at 30 s on a read "sent 30.3 s ago, no answer".
    static let pushedRead: TimeInterval = 65
    /// #882: the live proof's steps 5.2 and 5.3, from saving a Milestone
    /// below Food Port 1 through the API to the cook screen showing it
    /// Reached. The steady sender's next two Readings (2 s apart) reach it,
    /// then one `cook_changed` push (`milestoneReached` measured 4.2 s for
    /// the same path) and the screen's read, which, as for `pushedRead`, can
    /// wait behind one in flight (#1036).
    static let reachedElsewhere: TimeInterval = 70
    /// From Reached to Acknowledged: the rest of the runner's Readings (at
    /// most 40 s), its 30 s for the last one to land, the acknowledge through
    /// the API and one `cook_changed` push. Measured 69.6 s.
    static let milestoneAcknowledged: TimeInterval = 240
    /// A code typed with less than this left in its window can expire before
    /// Microsoft checks it: wait for the next window instead (at most
    /// `totpMargin` + `totpSlack`).
    static let totpMargin: TimeInterval = 5
    static let totpSlack: TimeInterval = 0.25
    /// How often `LivePoll` looks again, in every wait of the proof.
    static let poll: TimeInterval = 0.25
}

/// A failed step of the live proof. Its message names what was awaited, never
/// a value that was typed or pasted.
struct LiveFailure: LocalizedError, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
    /// What XCTest prints for a thrown error.
    var errorDescription: String? { description }
}

/// Runs the proof's numbered steps, printing one `PASS <step> (<s> s)` or
/// `FAIL <step> (<s> s): <why>` line each, which the CI job copies to the run
/// summary, as the web proof's step reporter does.
@MainActor
final class LiveSteps {
    private(set) var failed: String?
    /// #656: the app's requests still waiting when a step fails (the app's
    /// `live.waitingRequests` under MEATGEEK_LIVE_LOG=1), one per line; nil
    /// or empty when none is.
    var waitingRequests: () -> String? = { nil }

    func run<T>(_ name: String, _ body: () throws -> T) throws -> T {
        let started = Date()
        do {
            let value = try XCTContext.runActivity(named: name) { _ in try body() }
            print("PASS \(name) (\(Self.seconds(since: started)) s)")
            return value
        } catch {
            print(Self.failLine(name, seconds: Self.seconds(since: started), error: error, waiting: waitingRequests()))
            failed = name
            throw error
        }
    }

    /// `FAIL <step> (<s> s): <why>`, then, when the app has requests still
    /// waiting, `; waiting: <request>; <request>` (#656), e.g.
    /// `waiting: GET /cooks/c1 sent 31.2 s ago, token after 0.1 s, no answer`.
    nonisolated static func failLine(_ name: String, seconds: String, error: any Error, waiting: String?) -> String {
        let requests = (waiting ?? "").split(separator: "\n").map(String.init).filter { !$0.isEmpty }
        let suffix = requests.isEmpty ? "" : "; waiting: " + requests.joined(separator: "; ")
        return "FAIL \(name) (\(seconds) s): \(error)\(suffix)"
    }

    static func seconds(since date: Date) -> String {
        String(format: "%.1f", Date().timeIntervalSince(date))
    }
}

/// The one poll every wait of the live proof goes through: `Live.waitFor`,
/// `waitGone`, `waitLabel`, `firstOf`, `paste` and the pushed-reading watch.
///
/// A bound is for the thing awaited (Microsoft's page, the app, the API), not
/// for XCUITest's own queries. One look can take tens of seconds on CI: an
/// existence query hung 30.5 s while Microsoft's page was replaced
/// mid-navigation (Deploy Dev App 45465463113). So a wait fails only after a
/// look that **started** at or after its deadline found nothing: a look that
/// began before the deadline and ran past it is never the last one. Each
/// wait therefore takes at most its bound, plus one poll interval, plus one
/// look (step 6b's wait also spends the time of its one Springboard
/// activation, #978). The wait is never restarted and the bound is never
/// raised: that activation runs inside the same bound.
enum LivePoll {
    /// Calls `look` every `every` until it returns a value, and returns that
    /// value; nil once a look that started at or after `deadline` returned
    /// nil. `now` and `sleep` are the real clock; LiveOfflineTests passes a
    /// fake one.
    static func find<T>(
        by deadline: Date, every: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        look: () throws -> T?
    ) rethrows -> T? {
        try find(by: deadline, every: every, now: now, sleep: sleep, clearing: {}, look: look)
    }

    /// `find`, and after each look that found nothing before the deadline,
    /// `clearing` runs (#461): the live proof's step 4 answers a system alert
    /// over the app there, which hides the app's elements from an existence
    /// check and which no interruption monitor sees (XCTest calls one only
    /// before a tap). The deadline does not move. A `clearing` that throws
    /// ends the wait with its error.
    static func find<T>(
        by deadline: Date, every: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        clearing: () throws -> Void,
        look: () throws -> T?
    ) rethrows -> T? {
        while true {
            let started = now()
            if let found = try look() { return found }
            if started >= deadline { return nil }
            try clearing()
            sleep(every)
        }
    }

    /// #899: a wait between looks that keeps the test's main run loop turning,
    /// for a look that reads `XCUIApplication.state`. XCTest delivers the
    /// app's state changes on that run loop, so behind `Thread.sleep` (the
    /// default) `state` stays at its last value: after Home it read
    /// `.runningForeground` for 20 s, while polling every 0.25 s with this
    /// wait read `.runningBackground` 2.1 s after Home (iPhone 17, iOS 26.5).
    static func turningRunLoop(_ interval: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(interval))
    }

    /// #978, #1003: `holds`, escalating in order. Escalation `i` is offered
    /// after each look that started at or after `escalateAt[i]` found it
    /// false (before `deadline`), once escalations before it acted: `escalate`
    /// gets `i` and the seconds since `from`, and answers whether it acted. A
    /// declined escalation is offered again at the next look. The deadline
    /// does not move. Returns whether it held and the seconds after `from` at
    /// which each escalation acted. Step 6b's Home press does nothing on CI's
    /// simulator at times, and so, once, did bringing Springboard forward
    /// (#1003). `sleep` has no default: its one caller reads `app.state`,
    /// which behind `Thread.sleep` never changes (#899), so it must pass
    /// `turningRunLoop`.
    static func holds(
        by deadline: Date, escalatingAt escalateAt: [Date], from: Date, every: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void,
        escalate: (Int, TimeInterval) -> Bool,
        _ holds: () throws -> Bool
    ) rethrows -> (held: Bool, escalatedAfter: [TimeInterval]) {
        var escalatedAfter: [TimeInterval] = []
        var started = now()
        let held = try find(by: deadline, every: every, now: now, sleep: sleep, clearing: {
            let next = escalatedAfter.count
            if next < escalateAt.count && started >= escalateAt[next] {
                let after = now().timeIntervalSince(from)
                if escalate(next, after) { escalatedAfter.append(after) }
            }
        }) { () -> Bool? in
            started = now()
            return try holds() ? true : nil
        } ?? false
        return (held, escalatedAfter)
    }

    /// `find` for a condition: whether `holds` became true by `deadline`.
    static func holds(
        by deadline: Date, every: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        _ holds: () throws -> Bool
    ) rethrows -> Bool {
        try find(by: deadline, every: every, now: now, sleep: sleep) { try holds() ? true : nil } ?? false
    }
}

/// #960: `LivePoll.find` that pulls to refresh while it waits: after a look
/// that found nothing before the deadline, `refresh` runs when none has run
/// yet or the last ran `every` or more ago. Returns what `look` found, or
/// nil, how many refreshes it made, and how long it waited.
enum LiveRefresh {
    struct Outcome<T> {
        let found: T?
        let refreshes: Int
        let waited: TimeInterval
    }

    static func find<T>(
        by deadline: Date, every pace: TimeInterval = LiveBound.refreshPace, poll: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        refresh: () -> Void, look: () throws -> T?
    ) rethrows -> Outcome<T> {
        let started = now()
        var refreshes = 0
        var last: Date?
        let found = try LivePoll.find(by: deadline, every: poll, now: now, sleep: sleep, clearing: {
            let at = now()
            if let last, at.timeIntervalSince(last) < pace { return }
            refresh()
            refreshes += 1
            last = at
        }, look: look)
        return Outcome(found: found, refreshes: refreshes, waited: now().timeIntervalSince(started))
    }
}

/// #469: the cook screen is a SwiftUI `List`, which builds a row only once it
/// scrolls into view. A row below the live panel and a long cook's chart (the
/// status, Stop cook, the connection log) is not in the hierarchy, so no
/// query finds it, until the screen is swiped to it.
enum LiveScroll {
    /// Calls `swipe` until `shows` holds, at most `limit` times. Returns how
    /// many swipes it made, so a caller can swipe back as far.
    static func reveal(limit: Int, shows: () -> Bool, swipe: () -> Void) -> Int {
        var swipes = 0
        while !shows() && swipes < limit {
            swipe()
            swipes += 1
        }
        return swipes
    }

    /// `LivePoll.find` that keeps scrolling while it waits: after each look
    /// that found nothing before the deadline, `clearing` runs, then, while
    /// `scroll` holds, `swipe`, at most `limit` times in the whole wait.
    /// Swiping once before the wait is not enough: the status can show on a
    /// cook screen just opened, while its chart still reads "Loading…", and
    /// leave the hierarchy when the chart or the live panel's log grows above
    /// it. Returns what `look` found, or nil, and how many swipes it made.
    static func find<T>(
        by deadline: Date, limit: Int, every: TimeInterval = LiveBound.poll,
        now: () -> Date = { Date() }, sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
        clearing: () throws -> Void, scroll: () -> Bool, swipe: () -> Void,
        look: () throws -> T?
    ) rethrows -> (found: T?, swipes: Int) {
        var swipes = 0
        let found = try LivePoll.find(by: deadline, every: every, now: now, sleep: sleep, clearing: {
            try clearing()
            if swipes < limit && scroll() {
                swipe()
                swipes += 1
            }
        }, look: look)
        return (found, swipes)
    }
}

@MainActor
enum Live {
    /// `element`'s label, read through one snapshot, or nil when it is not in
    /// the hierarchy. Never `element.exists` then `element.label`: a row of a
    /// SwiftUI `List` (the cook screen's) can leave the hierarchy between the
    /// two, as the chart above it loads, and XCTest then stops the test
    /// ("Failed to get matching snapshot"), past every Swift `catch` (#761).
    static func label(_ element: XCUIElement) -> String? {
        (try? element.snapshot())?.label
    }

    /// #761: taps the centre of `element`'s frame in one snapshot, and returns
    /// whether it was there to tap. Never `element.exists` then a tap on
    /// `element` (or on its `coordinate`): the tap first waits for the app to
    /// go idle, then looks the element up again, and a `List` row dropped
    /// meanwhile stops the test (run 47305804845: 4 s between the check and
    /// the tap on the cook's status). The tap lands where the element was in
    /// the snapshot, and XCTest does not scroll to it: only for a tap that
    /// does nothing even if it lands beside the element.
    @discardableResult
    static func tapOnce(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        guard let frame = try? element.snapshot().frame else { return false }
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
        return true
    }

    /// Waits up to `bound` for `element` to exist; throws naming `what`.
    static func waitFor(_ element: XCUIElement, _ what: String, bound: TimeInterval = LiveBound.app) throws {
        guard LivePoll.holds(by: Date().addingTimeInterval(bound), { element.exists }) else {
            throw LiveFailure("\(what) did not appear within \(Int(bound)) s")
        }
    }

    /// Waits up to `LiveBound.app` for the tab `title` and taps it. #980: on
    /// the iOS 26.5 runtime the tab bar's buttons do not carry the
    /// identifier `id` that `SignedInView` puts on each `Tab` (macos-26's
    /// runtime does), so the tab bar's button named `title` counts too, as
    /// in MeatGeekUITests' `openTab`. Prints which one it tapped.
    static func openTab(_ app: XCUIApplication, id: String, title: String) throws {
        let byID = app.buttons[id]
        let byTitle = app.tabBars.buttons[title]
        // One key names the identifier match, in the log and in the choice of button.
        let idKey = "button \(id)"
        let found = try firstOf("the \(title) tab", bound: LiveBound.app, [
            (idKey, { byID.exists }),
            ("tab bar button \(title)", { byTitle.exists }),
        ])
        print("the \(title) tab: tapped the \(found)")
        (found == idKey ? byID : byTitle).tap()
    }

    /// Every keystroke the proof types goes through here (#921), as in
    /// MeatGeekUITests' `type(_:into:_:caret:in:)`: `typeText` on a field
    /// without keyboard focus fails at once, and a tap can land while the
    /// form scrolls or the keyboard moves. With `tap`, taps `field`, and
    /// taps it once more if it has no focus and keyboard after
    /// `LiveBound.focusRetap`. Then waits up to `LiveBound.app` for focus
    /// and a keyboard on screen, throwing naming `what`, and only then
    /// types. Without `tap` the form opens with the caret in `field` (#560).
    /// Only for text that is no secret: XCTest logs what `typeText` types
    /// (`paste` is for secrets).
    static func type(
        _ text: String, into field: XCUIElement, of app: XCUIApplication, _ what: String, tap: Bool = true
    ) throws {
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        let ready = { focused.evaluate(with: field) && app.keyboards.firstMatch.exists }
        if tap {
            field.tap()
            if !LivePoll.holds(by: Date().addingTimeInterval(LiveBound.focusRetap), ready) { field.tap() }
        }
        guard LivePoll.holds(by: Date().addingTimeInterval(LiveBound.app), ready) else {
            throw LiveFailure("\(what) had no keyboard focus and keyboard after \(Int(LiveBound.app)) s")
        }
        field.typeText(text)
    }

    /// Waits up to `bound` for `element` to be gone; throws naming `what`.
    static func waitGone(_ element: XCUIElement, _ what: String, bound: TimeInterval = LiveBound.app) throws {
        guard LivePoll.holds(by: Date().addingTimeInterval(bound), { !element.exists }) else {
            throw LiveFailure("\(what) was still there after \(Int(bound)) s")
        }
    }

    /// Waits up to `bound` for `element`'s label to be `label`. Only for
    /// elements that hold no secret: a failure quotes the label it saw.
    /// `clearing` as in `LivePoll.find`.
    static func waitLabel(
        _ element: XCUIElement, _ label: String, _ what: String, bound: TimeInterval = LiveBound.app,
        clearing: () throws -> Void = {}
    ) throws {
        let read = { Live.label(element) }
        let held = try LivePoll.find(by: Date().addingTimeInterval(bound), clearing: clearing) {
            read() == label ? true : nil
        }
        guard held != nil else {
            let seen = read().map { "\"\($0)\"" } ?? "nothing"
            throw LiveFailure("\(what) did not become \"\(label)\" within \(Int(bound)) s (it shows \(seen))")
        }
    }

    /// Looks at `outcomes` in order every `LiveBound.poll` until one holds,
    /// for `bound` (`LivePoll`), and returns its key. Throws naming `step` and
    /// every key, and what `onScreen` says is on screen (only where nothing on
    /// screen can be an input). `clearing` as in `LivePoll.find`.
    static func firstOf<K: Sendable>(
        _ step: String, bound: TimeInterval, _ outcomes: [(K, () -> Bool)], onScreen: (() -> String)? = nil,
        clearing: () throws -> Void = {}
    ) throws -> K {
        let found = try LivePoll.find(by: Date().addingTimeInterval(bound), clearing: clearing) {
            outcomes.first { $0.1() }?.0
        }
        guard let found else {
            let keys = outcomes.map { "\($0.0)" }.joined(separator: ", ")
            let seen = onScreen.map { "; on screen: \($0())" } ?? ""
            throw LiveFailure("\(step): none of \(keys) within \(Int(bound)) s\(seen)")
        }
        return found
    }

    /// Puts `secret` into `field` by the edit menu's Paste, never by typing:
    /// XCTest writes every `typeText` value to the xcodebuild log
    /// (`Type '<text>' into …`), and a paste logs only `Tap "Paste" MenuItem`.
    ///
    /// Returns only once the field holds the value (`Live.holds`), so a Return
    /// pressed next submits it. The tap on Paste returns before the paste has
    /// landed: in the sign-in sheet another process reads the pasteboard
    /// later. So the pasteboard is emptied only after the field holds the
    /// value, or when this throws. The field's value is compared in the test
    /// runner and never printed: a failure says only whether the field was
    /// empty. `shown` is how the field shows what was pasted.
    static func paste(
        _ secret: String, into field: XCUIElement, of app: XCUIApplication, _ what: String, shown: Shown = .asIs
    ) throws {
        UIPasteboard.general.string = secret
        defer { UIPasteboard.general.items = [] }
        let paste = app.menuItems["Paste"]
        let focused = NSPredicate(format: "hasKeyboardFocus == true")
        // One look: is Paste there? If not, touch the field as `pasteTouch`
        // says (#1082: wait, tap, or long press) and give the menu
        // `pasteRetap` to show. Looks are `LiveBound.poll` apart.
        let hittable = { field.exists && field.isHittable }
        let hasFocus = { field.exists && focused.evaluate(with: field) }
        let menu = LivePoll.holds(by: Date().addingTimeInterval(LiveBound.pasteMenu)) {
            if paste.exists { return true }
            switch pasteTouch(hittable: hittable(), focused: hasFocus()) {
            case .wait: return false
            case .press: field.press(forDuration: LiveBound.pastePress)
            case .tap: field.tap()
            }
            return paste.waitForExistence(timeout: LiveBound.pasteRetap)
        }
        guard menu else {
            throw LiveFailure(pasteMenuMissing(what, hittable: hittable(), focused: hasFocus()))
        }
        paste.tap()
        guard LivePoll.holds(by: Date().addingTimeInterval(LiveBound.pasted), { holds(field.value, secret, shown: shown) }) else {
            let empty = isEmpty(field.value, placeholder: field.placeholderValue)
            throw LiveFailure(
                "\(what) did not hold the pasted value within \(Int(LiveBound.pasted)) s of Paste "
                    + (empty ? "(it is empty)" : "(it holds something else)")
            )
        }
    }

    /// #1082: what one look of `paste` does to a field while the edit menu's
    /// Paste is not there.
    enum PasteTouch: Sendable, Equatable {
        /// The field does not take taps yet (a web field still laying out):
        /// a tap would land on nothing, so look again.
        case wait
        /// The field has keyboard focus: a long press opens the edit menu,
        /// where a second tap on a focused web field may only move the caret.
        case press
        /// The field takes taps and has no focus: tap it.
        case tap
    }

    nonisolated static func pasteTouch(hittable: Bool, focused: Bool) -> PasteTouch {
        guard hittable else { return .wait }
        return focused ? .press : .tap
    }

    /// #1082: `paste`'s failure when Paste never showed. It says how the field
    /// was when the bound ran out, never its value; `microsoft_side` in
    /// `run-live-proof.sh` retries it on Microsoft's UPN, password and code
    /// fields.
    nonisolated static func pasteMenuMissing(_ what: String, hittable: Bool, focused: Bool) -> String {
        let yesNo = { (state: Bool) in state ? "yes" : "no" }
        return "the Paste menu did not appear on \(what) within \(Int(LiveBound.pasteMenu)) s"
            + " (the field: hittable \(yesNo(hittable)), keyboard focus \(yesNo(focused)))"
    }

    /// How a field shows a pasted value.
    enum Shown: Sendable {
        /// The same text.
        case asIs
        /// One bullet per character: a secure text field.
        case bullets
        /// The same letters and digits, in any case and with any separators:
        /// the app's claim code field, which formats as `XXXX-XXXX-XXXX`.
        case reformatted
    }

    /// Whether a field whose accessibility value is `value` holds `secret`,
    /// shown as `shown`.
    nonisolated static func holds(_ value: Any?, _ secret: String, shown: Shown) -> Bool {
        guard let text = value as? String, !secret.isEmpty else { return false }
        switch shown {
        case .asIs:
            return text == secret
        case .bullets:
            return text.count == secret.count && text.allSatisfy { $0 == "•" }
        case .reformatted:
            let symbols = { (s: String) in s.uppercased().filter { $0.isLetter || $0.isNumber } }
            return !symbols(secret).isEmpty && symbols(text) == symbols(secret)
        }
    }

    /// Whether a field shows nothing typed: no value, an empty one, or its
    /// placeholder (which a web field can report as its value).
    nonisolated static func isEmpty(_ value: Any?, placeholder: String?) -> Bool {
        guard let text = value as? String, !text.isEmpty else { return true }
        return text == placeholder
    }

    /// Keeps a screenshot of the app in the result bundle, whatever the outcome.
    static func screenshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        XCTContext.runActivity(named: "Screenshot \(name)") { $0.add(attachment) }
    }
}

/// #365: the proof's always-run cleanup. A run that fails once its cook has
/// started (a pushed reading that never arrives, a stop that never lands)
/// used to leave that cook active on the iOS device, which the dev
/// `device-silent-during-cook` alert then counts as a silent device. The cook
/// is the TOTP acceptance user's, in a partition Deploy Dev App's acceptance
/// sweep cannot list, so only this proof can stop it.
///
/// `run(body)` runs the proof. If it throws once `cookActive()` is true,
/// `stop` runs, and the run still fails with `body`'s error: a cleanup that
/// fails too is reported, never in its place. A run that never started a
/// cook, or that stopped its own, runs no cleanup.
///
/// #761: a failure XCTest records itself (a tap on an element no longer in
/// the hierarchy) does not throw: with `continueAfterFailure` false XCTest
/// stops the test, past every Swift `catch`, so `run`'s cleanup never ran and
/// run 47305804845 left its cook active. `stopOnTeardown(of:)` also runs the
/// cleanup from a teardown block, which XCTest runs after such a stop too.
/// It reports at most once: after a PASS or FAIL line it does not run again,
/// and one that XCTest stopped before its line runs again from the teardown.
///
/// #1074: runs 50265033818 and 50469927636 failed, and the app's own stop
/// got no answer from the API twice, so the cook stayed active for hours.
/// When `stop` (the app's Stop) throws, `stopThroughAPI` (the runner's own
/// calls, `LiveAPI.stopActiveCooks`) stops it instead; the line says which
/// stopped it, and a FAIL names both errors.
@MainActor
final class LiveCleanup {
    static let passed = "PASS cleanup. stop the cook this run left active"
    static let failed = "FAIL cleanup. stop the cook this run left active"

    private let cookActive: () -> Bool
    private let stop: () throws -> Void
    private let stopThroughAPI: () throws -> String
    private let note: (String) -> Void
    /// A cleanup has reported its PASS or FAIL line.
    private var reported = false

    init(
        cookActive: @escaping () -> Bool, stop: @escaping () throws -> Void,
        stopThroughAPI: @escaping () throws -> String, note: @escaping (String) -> Void
    ) {
        self.cookActive = cookActive
        self.stop = stop
        self.stopThroughAPI = stopThroughAPI
        self.note = note
    }

    func run(_ body: () throws -> Void) throws {
        do {
            try body()
        } catch {
            stopLeftCook()
            throw error
        }
    }

    /// Registers the cleanup as one of `test`'s teardown blocks. Register it
    /// before the run starts a cook: it does nothing unless one is still
    /// active when the test has ended. There it sets `continueAfterFailure`:
    /// once XCTest has stopped a test, a failure a teardown block records
    /// with it false ends that block and is dropped from the result
    /// (LiveCleanupOfflineTests showed both). With it true, a failure the
    /// stop records (the test has failed already) is counted, and the
    /// cleanup goes on to its PASS or FAIL line.
    func stopOnTeardown(of test: XCTestCase) {
        test.addTeardownBlock { [weak test] in
            test?.continueAfterFailure = true
            self.stopLeftCook()
        }
    }

    /// Stops the cook this run left active, if there is one and no cleanup
    /// has reported yet.
    private func stopLeftCook() {
        guard !reported, cookActive() else { return }
        do {
            try stop()
            note(Self.passed)
        } catch {
            let appError = error
            do {
                let done = try stopThroughAPI()
                note("\(Self.passed), through the API (\(done)) after the app's stop failed: \(appError)")
            } catch {
                note("\(Self.failed): \(appError); through the API: \(error)")
            }
        }
        reported = true
    }
}

/// #1074: a bounded retry with no wait between attempts (each attempt is
/// bounded by its own requests' timeouts). Returns the first attempt's
/// result that does not throw; when all throw, throws one failure naming
/// each attempt's error.
enum LiveRetry {
    static func attempts<T>(_ count: Int, _ body: () throws -> T) throws -> T {
        var errors: [String] = []
        for _ in 0..<max(count, 1) {
            do {
                return try body()
            } catch {
                errors.append("Attempt \(errors.count + 1): \(error)")
            }
        }
        throw LiveFailure(errors.joined(separator: ". "))
    }
}

/// #881: the cook screen's live badge as text: `ConnectionText` in
/// MeatGeekKit writes "<state> · last Reading <age> ago", the age as
/// `DurationText` writes it ("12 s", "1 min 40 s", "2 h 5 min").
enum LiveBadgeText {
    static let live = "Live"
    static let online = "Online"
    static let offline = "Offline"
    static let unknown = "Status unknown"

    struct Parsed: Equatable {
        let word: String
        let ageSeconds: Int
        /// Online or Offline: the Device's state once the panel is not Live.
        var leftLive: Bool { word == LiveBadgeText.online || word == LiveBadgeText.offline }
    }

    /// The badge's state word and the Reading's age in seconds, or nil when
    /// it is not "<state> · last Reading <age> ago".
    nonisolated static func parse(_ label: String) -> Parsed? {
        let parts = label.components(separatedBy: " · last Reading ")
        guard parts.count == 2, [live, online, offline, unknown].contains(parts[0]),
            parts[1].hasSuffix(" ago"), let age = seconds(String(parts[1].dropLast(" ago".count)))
        else { return nil }
        return Parsed(word: parts[0], ageSeconds: age)
    }

    /// "12 s", "1 min 40 s" or "2 h 5 min", in seconds; nil for anything else.
    nonisolated static func seconds(_ text: String) -> Int? {
        let words = text.split(separator: " ").map(String.init)
        guard !words.isEmpty, words.count % 2 == 0 else { return nil }
        let unit = ["h": 3600, "min": 60, "s": 1]
        var total = 0
        for index in stride(from: 0, to: words.count, by: 2) {
            guard let value = Int(words[index]), value >= 0, let scale = unit[words[index + 1]] else { return nil }
            total += value * scale
        }
        return total
    }

    /// Why step 7 failed, from the badge's last label (nil: not in view).
    nonisolated static func notLeft(_ last: String?) -> String {
        guard let last else { return "no live badge in view" }
        let said = "the live badge reads \"\(last)\": "
        switch parse(last)?.word {
        case .some(live):
            return said + "it never left Live (a Reading still arrived, or the Device's reading interval is over 30 s)"
        case .some(unknown):
            return said + "it left Live, but no re-read of GET /devices said Online or Offline"
        default:
            return said + "not Online or Offline with the Reading's age"
        }
    }
}
