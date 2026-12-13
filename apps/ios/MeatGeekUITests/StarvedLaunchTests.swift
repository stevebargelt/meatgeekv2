import XCTest

/// #927: the decision behind the swiped-away Acknowledge test's one retry.
/// No app is launched. The starved traces are #915's MG884 lines from the
/// runs it diagnosed as starvation: P1 and T1 as #915 lists them, and S4's
/// iteration 5 (pid 83797), whose trace #915 gives up to `restore end`, the
/// app's last line before RunningBoard killed it.
final class StarvedLaunchTests: XCTestCase {
    /// P1 (454ccb9f): the acknowledge started, then no stub answer.
    static let p1 = [
        "didFinishLaunching options=nil state=2",
        "didReceive ACKNOWLEDGE_MILESTONE main=true",
        "beginBackgroundTask id=3",
        "RootView task: restore",
        "didReceive work start state=2",
        "acknowledgeChosen handlerSet=true",
    ]
    /// T1 (ae361eeb): the main actor never ran again after the restore began.
    static let t1 = [
        "didFinishLaunching options=nil state=2",
        "didReceive ACKNOWLEDGE_MILESTONE main=true",
        "beginBackgroundTask id=3",
        "RootView task: restore",
    ]
    /// S4 iteration 5: killed 30.9 s after `beginBackgroundTask id=3`, with
    /// `restore end` (21:04:17.973) its last line. As `log stream` prints
    /// them, with a prefix; the lines #915 names, in its order.
    static let s4 = [
        "MeatGeek: [com.meatgeek.ios:MG884] didReceive ACKNOWLEDGE_MILESTONE main=true",
        "MeatGeek: [com.meatgeek.ios:MG884] beginBackgroundTask id=3",
        "MeatGeek: [com.meatgeek.ios:MG884] RootView task: restore",
        "MeatGeek: [com.meatgeek.ios:MG884] restore end",
    ]

    func testP1T1AndS4AreStarvation() {
        XCTAssertEqual(StarvedLaunch.classify(Self.p1), .starved)
        XCTAssertEqual(StarvedLaunch.classify(Self.t1), .starved)
        XCTAssertEqual(StarvedLaunch.classify(Self.s4), .starved)
    }

    /// What the UI test sees: the app's Darwin mirrors of the two steps.
    func testTheMirroredStepsAreStarvation() {
        XCTAssertEqual(StarvedLaunch.classify(["didReceive ACKNOWLEDGE_MILESTONE", "beginBackgroundTask"]), .starved)
    }

    /// `Notified.trace`, what the swiped-away test watches: the Darwin names
    /// the app posts (pinned in the Kit's UITestNotificationsTests), and lines
    /// the classifier takes for starvation.
    func testTheWatchedTraceIsTheAppsAndReadsAsStarvation() {
        XCTAssertEqual(MeatGeekUITests.Notified.trace.map(\.darwinName), [
            "com.meatgeek.uitest.mg884.didReceive.ACKNOWLEDGE_MILESTONE",
            "com.meatgeek.uitest.mg884.beginBackgroundTask",
        ])
        XCTAssertEqual(StarvedLaunch.classify(MeatGeekUITests.Notified.trace.map(\.line)), .starved)
    }

    /// T2's stall came after the stub started but before its answer: still starved.
    func testAStubThatStartedButNeverAnsweredIsStarvation() {
        XCTAssertEqual(StarvedLaunch.classify(Self.t1 + ["stub acknowledge handler start", "answered"]), .starved)
    }

    func testNoDidReceiveIsNotStarvation() {
        let launchedOnly = ["didFinishLaunching options=nil state=2", "RootView task: restore", "restore end"]
        for trace in [launchedOnly, [], ["beginBackgroundTask"]] {
            guard case .notStarved(let why) = StarvedLaunch.classify(trace) else {
                return XCTFail("\(trace) was taken for starvation")
            }
            XCTAssertTrue(why.contains("never reached the app"), why)
        }
        // A tap, not the Acknowledge action.
        XCTAssertNotEqual(
            StarvedLaunch.classify(["didReceive com.apple.UNNotificationDefaultActionIdentifier main=true", "beginBackgroundTask id=3"]),
            .starved
        )
    }

    /// P0's iteration 4, before #903's fix: `didReceive`, then no time held.
    func testNoBackgroundTimeIsNotStarvation() {
        let p0 = ["didFinishLaunching options=nil state=2", "didReceive ACKNOWLEDGE_MILESTONE main=true", "RootView task: restore"]
        let refused = ["didReceive ACKNOWLEDGE_MILESTONE main=true", "beginBackgroundTask id=0"]
        let before = ["beginBackgroundTask id=3", "didReceive ACKNOWLEDGE_MILESTONE main=true"]
        for trace in [p0, refused, before] {
            guard case .notStarved(let why) = StarvedLaunch.classify(trace) else {
                return XCTFail("\(trace) was taken for starvation")
            }
            XCTAssertTrue(why.contains("no background time"), why)
        }
    }

    func testAStubAnswerIsNotStarvation() {
        for status in ["200", "409"] {
            guard case .notStarved(let why) = StarvedLaunch.classify(Self.p1 + ["stub acknowledge \(status)"]) else {
                return XCTFail("a stub answer \(status) was taken for starvation")
            }
            XCTAssertTrue(why.contains("the stub answered"), why)
        }
    }
}
