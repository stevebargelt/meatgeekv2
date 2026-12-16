import XCTest

/// #905, #944: which failures of a long press on a Notification are excused
/// once. No app is launched. The descriptions are as XCTest reported them.
final class PressFailureTests: XCTestCase {
    /// #905's failure, after Notification Center opened and the list settled.
    func testAMovedElementIsALostHitPoint() {
        XCTAssertEqual(
            PressFailure.classify(
                "Failed to compute hit point for NotificationShortLookView BannerNotification"
            ),
            .lostHitPoint
        )
    }

    /// #944: run 49210902522, `testAcknowledgeMilestoneFromNotificationWithTheAppSwipedAway`,
    /// after 105 s in SpringBoard's check for interrupting elements.
    func testANotificationNoLongerThereIsGone() {
        XCTAssertEqual(
            PressFailure.classify(
                "Failed to get matching snapshot: No matches found for first query match sequence: "
                    + "`Descendants matching type Any` -> `Elements matching predicate "
                    + "'label CONTAINS \"Brisket reached 203°F\"'`, given input App element pid: 1710"
            ),
            .gone
        )
    }

    /// Any other failure of the press fails the test at once.
    func testAnyOtherFailureIsNotExcused() {
        XCTAssertNil(PressFailure.classify("never hittable"))
        XCTAssertNil(PressFailure.classify("Failed to synthesize event: Timed out"))
        XCTAssertNil(PressFailure.classify("Application com.apple.springboard is not running"))
        XCTAssertNil(PressFailure.classify(""))
    }
}
