import Foundation
import Testing
@testable import MeatGeekKit

/// The committed config as the app sees it: the built app's Info.plist (filled
/// from Config/Dev.xcconfig through Config/MeatGeek-Info.plist), read by
/// `AppConfig.parse`, the same call the app makes at launch.
@Suite("Built app config")
struct BuiltAppConfigTests {
    /// The built app's Info.plist. MeatGeek.xctestplan sets
    /// `MEATGEEK_APP_INFOPLIST` to `$(BUILT_PRODUCTS_DIR)/$(INFOPLIST_PATH)` of
    /// the MeatGeek target, a path on the Mac's disk that the simulator can read.
    static func builtInfoDictionary() throws -> [String: Any] {
        let path = try #require(
            ProcessInfo.processInfo.environment["MEATGEEK_APP_INFOPLIST"],
            "MEATGEEK_APP_INFOPLIST is not set: run the tests through the MeatGeek scheme's test plan"
        )
        let data = try Data(contentsOf: URL(filePath: path))
        return try #require(
            PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
            "\(path) is not a dictionary"
        )
    }

    @Test("parses to ready with the dev iOS client id, API, tenant and scope")
    func ready() throws {
        let result = AppConfig.parse(infoDictionary: try Self.builtInfoDictionary())
        #expect(
            result == .ready(AppConfig(
                apiBaseURL: URL(string: "https://meatgeek-v2-dev-func-259d4bf5b628.azurewebsites.net/api")!,
                tenantID: "7466b411-ac2e-49a0-b5d5-b1e866d26bac",
                // meatgeek-v2-dev-ios: DEV_IOS_CLIENT_ID on the `development` environment.
                clientID: "b422c945-cb04-4d97-a816-3f20eb54176b",
                apiScope: "api://348570b2-44e5-41a6-ad15-2a7032366130/access_as_user"
            ))
        )
    }

    /// #223: the DSN reaches the app through `MeatGeekSentryDSN`. Without
    /// `Config/Sentry.local.xcconfig` (CI) it is empty and Sentry stays off.
    @Test("the built Info.plist carries the Sentry DSN key; empty, Sentry is off")
    func sentryDSNKey() throws {
        let info = try Self.builtInfoDictionary()
        let dsn = try #require(info[CrashReporting.dsnKey] as? String, "MeatGeekSentryDSN is missing")
        let options = CrashReporting.options(infoDictionary: info, environment: [:])
        if dsn.isEmpty {
            #expect(options == nil)
        } else {
            #expect(options?.dsn == dsn)
        }
    }
}

/// #223: the wiring a unit test cannot see, read from the committed project.
@Suite("Crash report wiring")
struct CrashReportWiringTests {
    static let iosDirectory = URL(filePath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()

    static func read(_ path: String) throws -> String {
        try String(contentsOf: iosDirectory.appending(path: path), encoding: .utf8)
    }

    @Test("the app target links MeatGeekCrashReports and runs the dSYM upload after its build")
    func appTarget() throws {
        let project = try Self.read("MeatGeek.xcodeproj/project.pbxproj")
        let target = try #require(project.firstRange(of: "/* MeatGeek */ = {\n\t\t\tisa = PBXNativeTarget;"))
        let end = try #require(project[target.upperBound...].firstRange(of: "productType"))
        let appTarget = project[target.lowerBound..<end.lowerBound]
        #expect(appTarget.contains("/* MeatGeekCrashReports */"))
        #expect(appTarget.contains("/* Upload dSYMs to Sentry */"))
        #expect(project.contains("\\\"$SRCROOT/scripts/sentry-upload-dsyms.sh\\\""))
    }

    /// Each build configuration's settings block, split on `isa = XCBuildConfiguration;`.
    static func buildConfigurations(_ project: String) -> [Substring] {
        project.components(separatedBy: "isa = XCBuildConfiguration;").dropFirst().map {
            Substring($0.prefix(upTo: $0.range(of: "name = ")?.lowerBound ?? $0.endIndex))
        }
    }

    @Test("dSYMs in Debug and Release, and script sandboxing off, on the app target only")
    func appTargetSettings() throws {
        let configs = Self.buildConfigurations(try Self.read("MeatGeek.xcodeproj/project.pbxproj"))
        let app = configs.filter { $0.contains("INFOPLIST_FILE = \"Config/MeatGeek-Info.plist\";") }
        #expect(app.count == 2)
        for config in app {
            #expect(config.contains("DEBUG_INFORMATION_FORMAT = \"dwarf-with-dsym\";"))
            #expect(config.contains("ENABLE_USER_SCRIPT_SANDBOXING = NO;"))
        }
        let unsandboxed = configs.filter { $0.contains("ENABLE_USER_SCRIPT_SANDBOXING = NO;") }
        #expect(unsandboxed.count == app.count)
    }

    @Test("Base.xcconfig sets the Sentry settings empty, then lets the local file win")
    func baseConfig() throws {
        let base = try Self.read("Config/Base.xcconfig")
        let empty = try #require(base.range(of: "MEATGEEK_SENTRY_DSN =\n"))
        let include = try #require(base.range(of: "#include? \"Sentry.local.xcconfig\""))
        #expect(empty.upperBound < include.lowerBound)
        #expect(base.contains("SENTRY_ORG =\n"))
        #expect(base.contains("SENTRY_PROJECT =\n"))
    }
}
