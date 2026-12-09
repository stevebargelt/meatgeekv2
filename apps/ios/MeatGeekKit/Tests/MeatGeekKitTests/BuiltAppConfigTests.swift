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

    /// The built widget extension's Info.plist, inside the built app.
    static func builtWidgetsInfoDictionary() throws -> [String: Any] {
        let appInfo = try #require(ProcessInfo.processInfo.environment["MEATGEEK_APP_INFOPLIST"])
        let url = URL(filePath: appInfo).deletingLastPathComponent()
            .appending(path: "PlugIns/MeatGeekWidgets.appex/Info.plist")
        let data = try Data(contentsOf: url)
        return try #require(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
    }

    /// #845: the extension reads the app's DSN, and its events carry the
    /// app's release: one release's dSYMs serve both.
    @Test("the built widget extension carries the app's DSN and, with one, reports the app's release")
    func widgetsSentry() throws {
        let app = try Self.builtInfoDictionary()
        var widgets = try Self.builtWidgetsInfoDictionary()
        #expect(widgets["CFBundleIdentifier"] as? String == "com.meatgeek.ios.widgets")
        let dsn = try #require(widgets[CrashReporting.dsnKey] as? String, "MeatGeekSentryDSN is missing")
        #expect(dsn == app[CrashReporting.dsnKey] as? String)
        if dsn.isEmpty {
            #expect(CrashReporting.options(infoDictionary: widgets, environment: [:], process: .widgets) == nil)
        }
        var withDSN = app
        withDSN[CrashReporting.dsnKey] = "https://public@o0.ingest.example.test/1"
        widgets[CrashReporting.dsnKey] = "https://public@o0.ingest.example.test/1"
        let appRelease = try #require(CrashReporting.options(infoDictionary: withDSN, environment: [:])).release
        let widgetsRelease = try #require(
            CrashReporting.options(infoDictionary: widgets, environment: [:], process: .widgets)
        ).release
        #expect(widgetsRelease == appRelease)
        #expect(widgetsRelease.hasPrefix("com.meatgeek.ios@"))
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

    /// #845: the extension links the crash reporter, builds dSYMs in Debug
    /// and Release into the folder the app's upload reads, and is built
    /// before the app (the app target depends on it), so the upload covers it.
    @Test("the widget extension links MeatGeekCrashReports, builds dSYMs, and builds before the app's upload")
    func widgetsTarget() throws {
        let project = try Self.read("MeatGeek.xcodeproj/project.pbxproj")
        let target = try #require(project.firstRange(of: "/* MeatGeekWidgets */ = {\n\t\t\tisa = PBXNativeTarget;"))
        let end = try #require(project[target.upperBound...].firstRange(of: "productType"))
        let widgetsTarget = project[target.lowerBound..<end.lowerBound]
        #expect(widgetsTarget.contains("/* MeatGeekCrashReports */"))
        #expect(project.contains("/* MeatGeekCrashReports in Frameworks */ = {isa = PBXBuildFile; productRef = A10000000000000000000076"))
        let widgets = Self.buildConfigurations(project).filter {
            $0.contains("INFOPLIST_FILE = \"Config/MeatGeekWidgets-Info.plist\";")
        }
        #expect(widgets.count == 2)
        for config in widgets {
            #expect(config.contains("DEBUG_INFORMATION_FORMAT = \"dwarf-with-dsym\";"))
        }
        // The app target's one dependency is the widget extension's target.
        let app = try #require(project.firstRange(of: "/* MeatGeek */ = {\n\t\t\tisa = PBXNativeTarget;"))
        let appEnd = try #require(project[app.upperBound...].firstRange(of: "productType"))
        #expect(project[app.lowerBound..<appEnd.lowerBound].contains("A1000000000000000000004F /* PBXTargetDependency */"))
        let dependency = try #require(project.firstRange(of: "A1000000000000000000004F /* PBXTargetDependency */ = {"))
        let dependencyEnd = try #require(project[dependency.upperBound...].firstRange(of: "};"))
        #expect(
            project[dependency.upperBound..<dependencyEnd.lowerBound]
                .contains("target = A10000000000000000000047 /* MeatGeekWidgets */;")
        )
    }

    /// #845: Sentry starts from the widget bundle's entry point, once per
    /// process, and the test event exists in Debug builds only.
    @Test("the widget bundle's init starts crash reports once; the test event is Debug-only")
    func widgetsStart() throws {
        let bundle = try Self.read("MeatGeekWidgets/MeatGeekWidgetsBundle.swift")
        let main = try #require(bundle.range(of: "@main\nstruct MeatGeekWidgetsBundle: WidgetBundle {"))
        let initializer = try #require(bundle[main.upperBound...].range(of: "init() {\n        WidgetsCrashReports.startOnce()\n    }"))
        #expect(!bundle[main.upperBound..<initializer.lowerBound].contains("var body"))

        let reports = try Self.read("MeatGeekWidgets/WidgetsCrashReports.swift")
        #expect(reports.contains("private static let started: Void = start()"))
        #expect(reports.contains("process: .widgets"))
        // Every mention of the test event sits between `#if DEBUG` and `#endif`.
        var debug = false
        for line in reports.split(separator: "\n", omittingEmptySubsequences: false) {
            let code = line.trimmingCharacters(in: .whitespaces)
            if code == "#if DEBUG" { debug = true }
            if code == "#endif" { debug = false }
            if code.contains("meatGeekWidgetsTestEvent") || code.contains("sendsWidgetsTestEvent") {
                #expect(debug, "outside #if DEBUG: \(code)")
            }
        }
        #expect(reports.contains("func meatGeekWidgetsTestEvent()"))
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
        let testEvent = try #require(base.range(of: "MEATGEEK_WIDGETS_SENTRY_TEST_EVENT =\n"))
        #expect(testEvent.upperBound < include.lowerBound)
        #expect(base.contains("SENTRY_ORG =\n"))
        #expect(base.contains("SENTRY_PROJECT =\n"))
    }
}
