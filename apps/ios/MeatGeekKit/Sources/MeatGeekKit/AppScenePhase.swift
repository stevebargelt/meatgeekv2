/// The app's scene phase, as SwiftUI's `ScenePhase` reports it, for the
/// models that hold a live connection.
///
/// #434: `inactive` is still in the foreground: a system alert over the app
/// (the notification permission prompt), Control Center, or the app
/// switcher. A live connection stays open through it; only `background`
/// closes one.
public enum AppScenePhase: Equatable, Sendable {
    case active
    case inactive
    case background

    /// Whether a live connection stays open: in the foreground, active or not.
    public var keepsLiveConnection: Bool { self != .background }
}
