import Foundation

/// #905, #944: the two ways a long press on a Notification in Notification
/// Center fails without anything being wrong with the app, which
/// `longPressNotification` excuses once each and presses again. Anything else
/// (`classify` returns nil) fails the test at once.
///
/// - `lostHitPoint` (#905): the element was found, then moved while the list
///   settled; `Failed to compute hit point`.
/// - `gone` (#944): the element was found, then SpringBoard held the press in
///   its check for interrupting elements (105 s in run 49210902522) and the
///   Notification was no longer there when the press looked it up again;
///   `Failed to get matching snapshot: No matches found`. This is before the
///   press, so it is not a starved background launch (`StarvedLaunch`), which
///   comes after an Acknowledge the app received.
enum PressFailure: Equatable {
    case lostHitPoint
    case gone

    static func classify(_ description: String) -> PressFailure? {
        if description.contains("hit point") { return .lostHitPoint }
        if description.contains("No matches found") { return .gone }
        return nil
    }
}
