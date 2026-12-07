#if DEBUG
import MeatGeekKit

/// Debug builds only (#223): launched with `-MeatGeekCrashTest`, the app reads
/// the signed-in User's profile (one API call, so the report has a breadcrumb
/// with that call's trace id) and then crashes in `meatGeekCrashTest()`.
/// Release builds compile none of this.
enum CrashTest {
    @MainActor
    static func run(session: SessionModel) async {
        await ProfileModel(session: session).load()
        meatGeekCrashTest()
    }
}

/// The crash Sentry's symbolicated report names: its frame shows this
/// function, file and line.
@inline(never)
func meatGeekCrashTest() -> Never {
    fatalError("MeatGeek crash test (-MeatGeekCrashTest, #223)")
}
#endif
