import Observation

@MainActor
@Observable
public final class RootModel {
    /// The app's name, shown as the screen title.
    public let title: String
    public let appVersion: AppVersion

    public init(title: String = "MeatGeek", appVersion: AppVersion) {
        self.title = title
        self.appVersion = appVersion
    }

    /// The version line under the title, e.g. "Version 0.1.0 (1)".
    public var versionText: String { appVersion.displayString }
}
