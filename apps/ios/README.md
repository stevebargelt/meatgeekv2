# MeatGeek iOS app

For the overview (what the app does, its architecture, CI and the live proof,
config and auth, and what TestFlight would need), see
[iOS app](../../docs/applications/ios-app.md). This README is the developer
guide.

The native iPhone client for MeatGeek: Swift 6, SwiftUI, iOS 18 and later,
iPhone only. It builds and tests in the simulator (HAR-158), calls the API
through a client generated from the OpenAPI contract (HAR-161, see
[API client](#api-client)), and signs users in with Entra in the system
browser (HAR-162, see [Sign-in](#sign-in)) with the dev iOS registration's
client id (HAR-164). Signed in, it shows two tabs, [Cooks](#cooks) (HAR-166:
the list with filters and paging, start, stop, a cook's detail) and
[Devices](#devices) (HAR-165: each device's connection, claim, rename and
release), with the user's name and Sign out in the account menu. An active
cook's screen shows its [live temperatures](#live-temperatures), pushed over
SignalR (HAR-167), and every cook's screen draws the whole cook as a
[chart](#cook-chart) (HAR-168). The web app in
[`apps/web`](../web) is the reference for how those behave.

This is not an Nx project. `nx` does not build or test it; use Xcode or
`xcodebuild` as below.

## Layout

```
apps/ios/
├── MeatGeek.xcodeproj        # The app project (shared scheme: MeatGeek)
├── MeatGeek.xctestplan       # Test plan: MeatGeekKitTests, MeatGeekLiveTests, MeatGeekActivityTests, MeatGeekTelemetryTests, MeatGeekCrashReportsTests, MeatGeekMSALTests, MeatGeekUITests
├── Live.xctestplan           # Test plan: MeatGeekLiveUITests, the live proof against dev
├── Config/                   # Build settings (xcconfig), see Signing below
│   ├── Base.xcconfig         # Shared by every target and configuration
│   ├── Debug.xcconfig
│   ├── Release.xcconfig
│   ├── Dev.xcconfig          # Sign-in and API settings, see Sign-in below
│   ├── MeatGeek-Info.plist   # Info.plist keys build settings cannot generate
│   ├── MeatGeek.entitlements # Push Notifications and Time Sensitive Notifications, see Notifications
│   ├── Sentry.local.xcconfig.example # Sentry DSN and slugs, see Crash and hang reports
│   └── Signing.local.xcconfig.example
├── MeatGeek/                 # App target: a thin SwiftUI shell
├── MeatGeekWidgets/          # Widget extension: holds the lock-screen activity
├── MeatGeekUITests/          # UI tests (XCTest/XCUITest)
├── MeatGeekMSALTests/        # MSALTokenProvider against the real MSAL (XCTest, hosted in the app)
├── MeatGeekLiveUITests/      # The live iOS proof (XCUITest), see Run the tests
├── scripts/run-live-proof.sh # Runs the live proof (ios-live-proof.yml, daily)
├── scripts/live-activity-push.mjs # Sends a lock-screen activity push by hand (#248)
├── scripts/sentry-upload-dsyms.sh # The app's "Upload dSYMs to Sentry" build phase (#223)
└── MeatGeekKit/              # Local Swift package: all the app's logic
    ├── Sources/MeatGeekAPI/      # Generated API client: openapi.yaml + generator config
    ├── Sources/MeatGeekKit/      # Config, session, screen models, token provider protocol, stub API
    ├── Sources/MeatGeekMSAL/     # MSALTokenProvider: the only code that links MSAL
    ├── Sources/MeatGeekLive/     # SignalRLiveHub: the only code that links the SignalR client
    ├── Sources/MeatGeekActivity/ # The lock-screen activity: ActivityKit adapter, views, widget
    ├── Sources/MeatGeekCrashReports/ # Starts Sentry; the only code that links it (#223)
    ├── Tests/MeatGeekKitTests/   # Unit tests (Swift Testing)
    ├── Tests/MeatGeekLiveTests/  # Hub message decoding through the SignalR client (Swift Testing)
    ├── Tests/MeatGeekActivityTests/ # Renders the lock-screen view (Swift Testing)
    ├── Tests/MeatGeekTelemetryTests/ # MeatGeekTelemetry's exporters against the OpenTelemetry SDK (Swift Testing)
    └── Tests/MeatGeekCrashReportsTests/ # Sentry's options and breadcrumbs as the app sets them (Swift Testing)
```

- **All logic goes in MeatGeekKit.** Models, formatting, the API client and
  the sign-in session live in the package, where they are unit tested with
  Swift Testing (`import Testing`). The app target only holds views, the
  `@main` entry point and `AppComposition`, which picks the session's token
  provider and API. Screen state is `@Observable`, `@MainActor` models:
  `RootModel` (name and version), `SessionModel` (sign-in), `ProfileModel`
  (the account menu's name), the devices models (see [Devices](#devices)),
  the cooks models (see [Cooks](#cooks)), `LivePanelModel` (see
  [Live temperatures](#live-temperatures)), `CookChartModel` (see
  [Cook chart](#cook-chart)) and `NotificationsModel` (see [Notifications](#notifications)).
  `CookActivityTracker`, which the cooks model owns, keeps the lock-screen
  activities (see [Lock-screen activity](#lock-screen-activity)).
- **Adding a file needs no project edit.** `MeatGeek/`, `MeatGeekUITests/`,
  `MeatGeekMSALTests/` and `MeatGeekLiveUITests/` are synchronized folders:
  drop a Swift file (or an asset) into the folder and it is part of the target. `project.pbxproj` only changes when you add a
  target, a package or a build setting.
- **Build settings live in `Config/`.** Platform and language settings
  (`IPHONEOS_DEPLOYMENT_TARGET = 18.0`, `SWIFT_VERSION = 6.0`,
  `SWIFT_STRICT_CONCURRENCY = complete`, `TARGETED_DEVICE_FAMILY = 1`, the
  version numbers) are in `Base.xcconfig`. Only per-target settings (bundle id,
  Info.plist keys, test host) are in the project file.
- **Packages**: Apple's `swift-openapi-generator` (build plugin),
  `swift-openapi-runtime`, `swift-openapi-urlsession` and `swift-http-types`,
  for the API client, Microsoft's MSAL for iOS
  (`microsoft-authentication-library-for-objc`, a binary package) for
  sign-in, and `SignalR-Client-Swift` (MIT, pure Swift) for the live
  temperatures. The chart is Apple's Swift Charts (`import Charts`, in the
  app target only); there is no third-party chart package. The generator,
  runtime, MSAL and SignalR packages are pinned exactly in
  `MeatGeekKit/Package.swift`; every resolved version is in the committed
  `MeatGeek.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`.

| Target                      | Kind                                                                                                                                                                             | Bundle id                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `MeatGeek`                  | iOS app, display name "MeatGeek", portrait and landscape                                                                                                                         | `com.meatgeek.ios`             |
| `MeatGeekUITests`           | UI tests                                                                                                                                                                         | `com.meatgeek.ios.uitests`     |
| `MeatGeekLiveUITests`       | UI tests: the live iOS proof, in `Live.xctestplan` only                                                                                                                          | `com.meatgeek.ios.liveuitests` |
| `MeatGeekWidgets`           | Widget extension, embedded in the app: the lock-screen activity                                                                                                                  | `com.meatgeek.ios.widgets`     |
| `MeatGeekKit`               | Swift package library, `platforms: [.iOS(.v18)]`, Swift 6 mode                                                                                                                   |                                |
| `MeatGeekAPI`               | Swift package target in MeatGeekKit: the generated API client                                                                                                                    |                                |
| `MeatGeekMSAL`              | Swift package library in MeatGeekKit: `MSALTokenProvider`; the app links it, the tests do not                                                                                    |                                |
| `MeatGeekLive`              | Swift package library in MeatGeekKit: `SignalRLiveHub`; the app links it, `MeatGeekKitTests` does not                                                                            |                                |
| `MeatGeekActivity`          | Swift package library in MeatGeekKit: the lock-screen activity's ActivityKit adapter, views and widget; the app and `MeatGeekWidgets` link it                                    |                                |
| `MeatGeekKitTests`          | Swift package test target                                                                                                                                                        |                                |
| `MeatGeekLiveTests`         | Swift package test target: `MeatGeekLive`'s decoding                                                                                                                             |                                |
| `MeatGeekActivityTests`     | Swift package test target: renders the lock-screen view                                                                                                                          |                                |
| `MeatGeekTelemetryTests`    | Swift package test target: `MeatGeekTelemetry`'s metric exporter (delta temporality, #599; each metric reaches `/otlp/v1/metrics` with its name, delta points and buckets, #763) |                                |
| `MeatGeekCrashReports`      | Swift package library in MeatGeekKit: starts Sentry and adds each API call's breadcrumb (#223); the app links it                                                                 |                                |
| `MeatGeekCrashReportsTests` | Swift package test target: the Sentry options and breadcrumbs the app sets                                                                                                       |                                |

## Prerequisites

- A Mac with **Xcode 26.x** (26.6 is what this was built and tested with),
  selected with `xcode-select` if you have more than one Xcode.
- An iOS **Simulator** runtime. The commands below use an **iPhone 17** on the
  latest installed runtime, which Xcode 26 installs by default. List what you
  have with `xcrun simctl list devices available`.

No Apple account is needed for the simulator.

## Open, build and run

```sh
open apps/ios/MeatGeek.xcodeproj
```

Pick the **MeatGeek** scheme and an iPhone simulator, then Run (⌘R). Xcode
resolves the packages on its own. The first build asks you to trust the
`OpenAPIGenerator` build plugin: choose **Trust & Enable**.

From the command line, from the repository root:

```sh
# Build for the simulator
xcodebuild build -project apps/ios/MeatGeek.xcodeproj -scheme MeatGeek \
  -destination 'platform=iOS Simulator,name=iPhone 17,OS=latest' \
  -skipPackagePluginValidation

# Install and launch it in a booted simulator
xcrun simctl boot 'iPhone 17' || true
open -a Simulator
xcrun simctl install booted \
  ~/Library/Developer/Xcode/DerivedData/MeatGeek-*/Build/Products/Debug-iphonesimulator/MeatGeek.app
xcrun simctl launch booted com.meatgeek.ios
```

## Run the tests

From the repository root:

```sh
xcodebuild test -project apps/ios/MeatGeek.xcodeproj -scheme MeatGeek \
  -destination 'platform=iOS Simulator,name=iPhone 17,OS=latest' \
  -skipPackagePluginValidation
```

The `MeatGeek` scheme's test action runs the `MeatGeek` test plan, which runs
the seven test targets: `MeatGeekKitTests`, `MeatGeekLiveTests`,
`MeatGeekActivityTests`, `MeatGeekTelemetryTests` and `MeatGeekCrashReportsTests` (Swift Testing, each reported as `✔ Test run with N tests … passed`),
`MeatGeekMSALTests` and `MeatGeekUITests` (XCTest, reported as
`Executed N tests, with 0 failures`). The command exits 0 only if all pass.
Do not add `CODE_SIGNING_ALLOWED=NO`: `MeatGeekMSALTests` runs inside the app
and creates MSAL, whose keychain cache needs the entitlements that simulator
signing ("Sign to Run Locally", no team or account) gives the build. Without
them MSAL fails with "Failed to retrieve teamId from keychain".
`-skipPackagePluginValidation` lets the `OpenAPIGenerator` build plugin run
without the trust prompt Xcode shows; without it `xcodebuild` stops at
"Validate plug-in “OpenAPIGenerator”" and exits 65.

To run one target or one test, add `-only-testing:MeatGeekKitTests` or
`-only-testing:MeatGeekUITests/MeatGeekUITests/testLaunchShowsTitleAndVersion`.

`swift build` / `swift test` in `MeatGeekKit/` are not supported: the package
is iOS only (`platforms: [.iOS(.v18)]`), so always test it through the scheme.

Tests follow the repository's
[deterministic test rule](../../docs/development/deterministic-tests.md): no
sleeps and no timeouts that decide a result. The unit tests await every step
(the fakes answer in process); where they poll, they use MeatGeekKit's
`until`, whose one fixed 30 s hang guard names the wait that stuck (the rule's
one exception; see [Swift (iOS)](../../docs/development/deterministic-tests.md#swift-ios)).
A UI test waits for an element with
`waitUntilExists`, which has no deadline of its own: the hang guard is the
test plan's execution time allowance (`defaultTestExecutionTimeAllowance`,
300 s, in `MeatGeek.xctestplan`), as Jest's `testTimeout` is for the web.

The UI tests launch the app in [UI test mode](#ui-test-mode), so they never
touch MSAL or the network. One of them reads the built app's Info.plist, whose
path the test plan passes in as `MEATGEEK_APP_INFOPLIST`; run the UI tests
through the scheme (its test plan), not on their own.

The live iOS proof, `MeatGeekLiveUITests`, is not in the `MeatGeek` test plan:
it runs the real app against dev, signed in as the acceptance user, from its
own plan `Live.xctestplan`, through `scripts/run-live-proof.sh` (HAR-169).
CI's `ios` job only compiles it; the `iOS Live Proof` workflow
(`.github/workflows/ios-live-proof.yml`) runs it once a day and on demand,
against dev, and its result does not block a deploy. To run it by hand, see
[Live iOS proof](../../docs/development/live-acceptance.md#live-ios-proof).

## API client

The app calls the API only through a client generated from the OpenAPI
contract in [`libs/api-specs`](../../libs/api-specs). Nothing in the app
builds a URL or a request for an API route by hand.

**Where it comes from.**

1. `libs/api-specs/spec/**` is the contract, split across files.
2. `npx nx run api-specs:bundle-ios` (`libs/api-specs/scripts/bundle-for-ios.ts`)
   bundles it into one file, committed at
   `MeatGeekKit/Sources/MeatGeekAPI/openapi.yaml`. Do not edit that file.
   The bundle inlines the few `$ref`s that do not point at
   `#/components/<kind>/<name>` and drops `not: {enum: [0]}` (the spec's way
   of saying "greater than 0"); the generator supports neither.
3. On every build, the `OpenAPIGenerator` build plugin in the `MeatGeekAPI`
   target generates Swift from it (`openapi-generator-config.yaml`: `types`
   and `client`, `public`, idiomatic names). The generated code is not
   committed; it lives in DerivedData.

**Using it.** `APIClientFactory.makeClient(baseURL:tokenProvider:)` in
MeatGeekKit returns the generated `Client` (module `MeatGeekAPI`) with a
middleware that sets `Authorization: Bearer <token>` from the token provider's
`accessToken()`, called once per request (`makeClient(baseURL:accessToken:)`
takes a closure instead). A second middleware, `TraceparentMiddleware`, starts
a span for every request, `POST /negotiate` included, through the
`RequestTracer` passed as `tracer:` and sets that span's W3C `traceparent`
(version 00, sampled), so each call starts a trace the API continues and
returns as `X-Request-ID`. The app passes `OpenTelemetryRequestTracer` (target
`MeatGeekTelemetry`, the one that links OpenTelemetry Swift): each call is a
client span (`operationId` as its name, `http.request.method`, `url.path`,
`http.response.status_code`, `error.type`), batched and exported as OTLP/HTTP
protobuf to the API's `POST /otlp/v1/traces` with the User's token. Without a
tracer, `NewTraceTracer` makes a random traceparent and records nothing. UI test
mode runs on `StubAPI`, which sends nothing and builds no tracer, so it carries
neither header and exports nothing.

**No answer (#919).** The client's transport is wrapped in
`RequestPolicyTransport` (`RequestPolicy.swift`, which names the policy): each
attempt that has not answered within `RequestPolicy.timeLimit` (15 s) is given
up, and a request that is safe to repeat (GET, HEAD, OPTIONS, PUT, DELETE, and
`claimDevice`, which the API answers 200 for a second claim by the same user)
is sent once more. A second miss, or a first miss on any other request, throws
`NoAnswerError`, whose message the screen shows like any other failure. An
answer, an HTTP error status, a fast failure or a cancel is never resent. A
dev Functions instance that is scaling in sometimes drops a request with no
answer and no log line, and URLSession would otherwise wait 60 s. Under
`MEATGEEK_LIVE_LOG=1` each resend writes a `RequestLog` line ending "sent once
more", and the live proof's runner prints how many there were on every run,
as `METRIC ios-requests-sent-again <n>`, which the run summary shows (the web
live proof prints `METRIC web-requests-sent-again <n>`).

**A new connection after no answer (#1037).** A request with no answer was
most likely queued on a pooled HTTP/2 connection to a draining instance, and a
resend through the same `URLSession` would ride that same connection: on two
live-proof reds the claim and its resend never reached any instance while
other callers' requests reached the new ones. So requests go through a
`ConnectionPool` whose connection is its own `URLSession`; an attempt that runs
out of time replaces it (`finishTasksAndInvalidate` on the old session, so
other requests on it are not cancelled), and the resend and every later request
open a new connection. Requests stuck on the same stale session replace it once.
The web client's resend (#920, `apps/web/src/api/request-policy.ts`) has the
same flaw and no fix here: `fetch` has no standard option that opens a new
connection or closes one, and aborting the attempt resets only its HTTP/2
stream, so the resend may ride the same connection until the browser drops it
itself (the server's GOAWAY, a reset, or its own idle limit). Browser-specific
ways round it (a different `credentials` mode, which Chromium pools apart, or a
second host name for the API) are tracked in #1043.

**Trace id and metrics (#597).** A third middleware, `TraceIDMiddleware`,
puts an error answer's `X-Request-ID` (the request's trace id) in its JSON
body's `requestId` before the client decodes it, and an undocumented answer's
problem reads it from the headers (`APIProblem(status:undocumented:)`), so a
problem message ends "Trace ID: <32 hex>", the id a User quotes and App
Insights finds the request by; "Request ID: <id>" only when the answer had no
trace id. The app's `AppMetrics` is `OpenTelemetryAppMetrics` (MeatGeekTelemetry),
which exports every 30 s as OTLP/HTTP protobuf to `POST /otlp/v1/metrics`:
`app_launch_ms` (process start to the first active scene) and
`app_foreground_ms` (leaving the background to active), both from
`LaunchTiming`; `app_errors` (a failed API call, with `meatgeek.operation_id`
and `error.type`; a cancelled one, or one refused because the User must sign
in again, is not counted); `sign_in_success` (1 or 0
per interactive sign-in, none when cancelled); and `reading_to_screen_ms` (a
pushed Reading's Device timestamp to the live panel showing it). An export
refused because the User is not signed in yet, or one that failed in a way a
resend can fix (a timeout, a dropped connection, no network, a 408, 429, 499 or
5xx), is held in memory, at most 20 metrics, each point with its own time
window, and goes out ahead of the next export, so a launch that needs an
interactive sign-in still reports `app_launch_ms` (#766) and a sign-in whose
export reached a starting Function App instance still reports
`sign_in_success` (#974); one the API rejected (any other 4xx) is dropped,
with what was held (`HoldingMetricExporter`). UI test mode
records nothing. Screens do not hold the client:
they call it through `SessionModel.perform`, which ends the session on a 401
(see [Sign-in](#sign-in)). Each operation is a method named after its
`operationId`, returning an enum with one case per documented status:

```swift
let output = try await session.perform { api in try await api.getDevices() }
switch output {
case .ok(let ok): let devices = try ok.body.json.devices
case .unauthorized: session.endSession()   // the handler's 401
default: ...
}
```

Bodies are `Components.Schemas.*`, including the SignalR hub messages
(`TemperatureMessage`, `CookStartedMessage`, `CookStoppedMessage`) and the
negotiate response (`SignalRConnectionInfo`). Decode hub messages with
`APIClientFactory.makeJSONDecoder()`, which reads dates the way the client
does: the API writes `toISOString()` dates with milliseconds, which the
runtime's default date decoding rejects.

App Service Authentication answers a missing or invalid token with its own
401 and no body. The spec's 401 declares a JSON body, so the client cannot
build `.unauthorized` from it and throws a `ClientError` whose `response?.status`
is `.unauthorized`. `SessionModel.perform` handles that one; the caller handles
`.unauthorized`.

**After changing the spec**, run

```sh
npx nx run api-specs:bundle-ios
```

and commit the updated `openapi.yaml` with the spec change.

**What fails, and when.**

- `npx nx test api-specs` (CI's `lint-and-test`) fails while the committed
  `openapi.yaml` differs from a fresh bundle of the spec, and says to run the
  command above.
- Once re-bundled, the next build regenerates the Swift types, and app code
  that no longer matches them (a renamed field, a removed operation, a new
  required parameter) fails to compile, so CI's `ios` job fails.
- The generator prints a warning, not an error, for a schema it cannot
  represent and leaves that part out. Read the build log's
  `warning: ... is not supported` lines after a spec change.

## Sign-in

The app signs in with Entra ID through MSAL for iOS: the authorization-code
flow with PKCE, in the system browser (`ASWebAuthenticationSession`, MSAL's
`.authenticationSession` webview). It is a public client, so there is no
secret anywhere in the app. Tokens are in MSAL's keychain cache; the app keeps
no other copy.

### Config

`Config/Dev.xcconfig` (included by `Base.xcconfig`, so Debug and Release both
use it) holds four build settings. `Config/MeatGeek-Info.plist` copies each
into an Info.plist key, and `AppConfig.parse(infoDictionary:)` in MeatGeekKit
reads and checks them, listing every problem it finds (like the web app's
`apps/web/src/config/config.ts`). They are the same public values as
`apps/web/public/config.json`.

| Build setting           | Info.plist key       | Value                                                                                            |
| ----------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| `MEATGEEK_API_BASE_URL` | `MeatGeekAPIBaseURL` | The API, with `/api`: the dev Function App                                                       |
| `MEATGEEK_TENANT_ID`    | `MeatGeekTenantID`   | The Entra tenant; the authority is `https://login.microsoftonline.com/<tenant id>`               |
| `MEATGEEK_CLIENT_ID`    | `MeatGeekClientID`   | The iOS public-client registration `meatgeek-v2-dev-ios`: `b422c945-cb04-4d97-a816-3f20eb54176b` |
| `MEATGEEK_API_SCOPE`    | `MeatGeekAPIScope`   | `api://348570b2-…/access_as_user`; MSAL adds `openid`, `profile` and `offline_access`            |

An xcconfig reads `//` as the start of a comment, even inside a value, so the
URL and the scope are written `https:/$()/…` and `api:/$()/…` (`$()` expands
to nothing). The unit test `BuiltAppConfigTests` (MeatGeekKitTests) reads the
built app's Info.plist and checks that `AppConfig.parse` returns `ready` with
these values; a UI test checks the URL schemes. Both find the Info.plist
through `MEATGEEK_APP_INFOPLIST`, which the test plan sets, so run them
through the scheme.

**The client id.** `bootstrap.sh` (HAR-159) creates the iOS registration
`meatgeek-v2-dev-ios` (redirect URI `msauth.com.meatgeek.ios://auth`) and
publishes its client id as the `DEV_IOS_CLIENT_ID` variable on the
repository's `development` environment:

```sh
gh variable get DEV_IOS_CLIENT_ID --env development
```

`MEATGEEK_CLIENT_ID` in `Config/Dev.xcconfig` is that value (HAR-164). It is a
public client id, not a secret, like `clientId` in `apps/web/public/config.json`.
**If the registration is recreated or replaced, its client id changes: update
`MEATGEEK_CLIENT_ID` and the expected value in `BuiltAppConfigTests`.** The dev
API accepts the app's tokens because the same id is in Easy Auth's allowed
client applications (HAR-163). With an empty client id the app starts on
"Sign-in is not configured" and never creates MSAL.

### How it works

- `TokenProvider` (MeatGeekKit) is the seam: `signIn()`, `signOut()`,
  `accessToken()` and `currentAccount`. `MSALTokenProvider` (MeatGeekMSAL) is
  the real one; `FakeTokenProvider` is for tests and UI test mode.
- `accessToken()` is MSAL's `acquireTokenSilent`. When MSAL says the user must
  interact, or there is no account, it throws `TokenProviderError.signInRequired`.
- `SessionModel` is `notConfigured`, `signedOut(message:)`, `signingIn`,
  `signedIn(account)` or `failed(message)`. At launch, `restore()` picks up a
  cached account silently. A 401 from the API, or `signInRequired` from the
  provider, moves it to `signedOut` with "Your session ended. Sign in again."
  Sign-out removes the account from MSAL's cache.
- Sign-in never opens Microsoft Authenticator, even when it is installed:
  `MSALTokenProvider` sets `MSALGlobalConfig.brokerAvailability = .none`
  before it creates MSAL (HAR-171), so MSAL never hands sign-in to the
  Authenticator broker. Brokered auth is a separate decision.
- The URL scheme `msauth.com.meatgeek.ios` (`CFBundleURLTypes`, in
  `Config/MeatGeek-Info.plist`) is the redirect URI's. There are no query
  schemes (`LSApplicationQueriesSchemes`): MSAL 2.18.1 needs `msauthv2` and
  `msauthv3` only to look for the broker, and with the broker on its init
  fails without them; with it off it never checks. `.onOpenURL` still hands
  any URL to `MSALPublicClientApplication.handleMSALResponse`; with the system
  browser MSAL gets its redirect itself, so it is not expected to be called.
- `MeatGeekMSALTests` (an XCTest target hosted in the app, because MSAL's init
  checks the app's Info.plist for the redirect scheme) creates an
  `MSALTokenProvider` against the real MSAL and checks the broker is off. The
  UI test `testBuiltInfoPlistHasSchemesAndConfig` checks the built Info.plist
  has the redirect scheme and no query schemes.

### Keychain

MSAL's default cache is in the keychain group `com.microsoft.adalcache`, which
needs a keychain-sharing entitlement. The app sets MSAL's
`keychainSharingGroup` to its own bundle id instead. Every app may use its own
application-identifier group (`<team id>.com.meatgeek.ios`) without any
entitlement, so **a device build needs no keychain entitlement**: only signing
with your team (below). Its only entitlements are the two push capabilities
(see [Notifications](#notifications)). Add the Keychain Sharing capability only if another
app should share the sign-in.

The simulator needs no team either: Xcode signs every simulator build "to
run locally", which gives the app its keychain group. CI builds and tests that
way. `MeatGeekMSALTests` is the only test that touches MSAL: the package's
unit tests do not link `MeatGeekMSAL`, and the UI tests run in UI test mode.

### UI test mode

Launched with the environment variable `MEATGEEK_UI_TEST=1`, the app uses
`FakeTokenProvider` and `StubAPI.uiTest()` (MeatGeekKit), an in-process
implementation of the generated `APIProtocol`, instead of MSAL and the real
client, whatever the client id in the config (`AppComposition` checks UI test
mode before it reads the config). Sign-in always succeeds, and
`GET /users/me` returns "Pat Owner".
`MEATGEEK_UI_TEST_NOT_CONFIGURED=1` starts on the not-configured screen.
`MEATGEEK_UI_TEST_NO_PROFILE=1` signs in as an Owner with no MeatGeek profile:
`GET /users/me` is 404 until `PUT /users/me` (saving the default smoker range)
creates one with the account's name "UI Test Account" and email
`ui-test@example.test`.
UI test mode also turns UIKit's animations off (`UIView.setAnimationsEnabled(false)`
in `AppComposition`, #444): XCUITest waits for the app to go idle after every
tap, swipe and keystroke, and a push or sheet that animates makes that wait
longer.

The device routes are served by `StubDevices`, an actor holding one launch's
devices in memory:

| Device                           | State                                      |
| -------------------------------- | ------------------------------------------ |
| `sim-device-1` "Backyard Smoker" | Live, latest Reading 12 s before the clock |
| `sim-device-2` "Garage Kettle"   | Offline, no Readings yet                   |

Claiming `sim-device-3` with code `ABCD-EFGH-JKLM` (any case, spaces or
hyphens) adds it, Online with no Readings yet; any other
device or code is 403. The two seeded devices are in °F, polling every 30 s
(the API's default configuration); a claimed device has no configuration
unless the claim sends one, as in the API. A `PATCH` merges `configuration`
field by field, filling a field neither side has from that default, and a
polling interval outside 1-3600 s is a 400. Rename, a unit change and release change the list. The clock is
injected: in UI test mode both the stubs and the screens read
`UITestMode.fixedNow` (2026-11-22T18:00:00Z), so "last Reading" and elapsed
text are the same on every run.

The cook routes are served by `StubCooks`, an actor over the same devices:

- 24 seeded completed cooks, "Seeded cook 1" (`seeded-cook-1`, a day before
  the clock) to "Seeded cook 24", alternating `sim-device-1` and
  `sim-device-2`, so the list has two pages of 20.
- `GET /cooks`: newest first, `limit` (default 20, at most 100), `deviceId`
  and `status` filters, and a `continuationToken` for the next page.
- `POST /cooks` on a device the user has makes an active cook started at the
  clock, which the devices' active-cook lookup then returns. A second start on
  that device is 409 `COOK_ALREADY_ACTIVE` with its id; the same id and body
  again is a 200 replay; another user's device is 403.
- `POST /cooks/{id}/stop` completes it, ended at the clock.
  `GET /cooks/{id}` (and stop) for an unknown id is 404.
- `GET /cooks/{id}/chart`: a seeded cook's 6 h as 360 one-minute buckets of
  smoker, Food Port 1 and Food Port 2, with Food Port 2 missing from the first 10 minutes
  and from 2:00 to 2:45 (a gap in its line). `seeded-cook-2`
  (`StubCooks.noChartCookID`) is 404; `seeded-cook-3`
  (`StubCooks.failsOnceCookID`) answers 500 the first time and 200 after, so
  Retry can be seen. A started cook's chart has no points while it is active
  (the pushed readings append on screen); once stopped, it is the readings
  `StubLive` pushed for its device, in one-minute buckets up to the end of
  the minute it ended in (the stub's clock stands still, so a cook can end in
  the instant of its last reading).

The push-token routes are served by `StubPushTokens`, one launch's phones in
memory. Notifications run on `StubNotifications` (see [Notifications](#notifications)):
`MEATGEEK_UI_TEST_NOTIFICATIONS=granted` or `denied` sets the permission
(otherwise it is not asked yet, and the prompt is answered Allow), and
`MEATGEEK_UI_TEST_TAPPED_ALERT=<cook id>` launches as if from a tap on that
cook's notification.

`MEATGEEK_UI_TEST_SYSTEM_NOTIFICATIONS=1` (#884, `UITestNotifications`) runs
notifications on `SystemNotifications` instead, the handler a pushed
Notification reaches: the app asks iOS for permission, starts signed in, and
the stub serves one more cook, `notified-cook`, running, with the reached
Milestone `notified-milestone`. Each acknowledge the stub answers shows as a
Notification titled "Stub API" (`POST /cooks/<id>/milestones/<id>/acknowledge
<status>`), which the UI tests read from SpringBoard.
`MEATGEEK_UI_TEST_POST_MILESTONE=<cook id>/<milestone id>/<seconds>` schedules
a Milestone Notification with the push's category and payload keys. iOS starts
a swiped-away app for an action without the test's environment, so a Debug
build keeps `MEATGEEK_UI_TEST=1` and `MEATGEEK_UI_TEST_SYSTEM_NOTIFICATIONS=1`
(not the Milestone to post) in `UserDefaults` until a UI-test launch without
them, or any other launch with a `MEATGEEK_` key (the live proof's and the
verify skill's `MEATGEEK_LIVE_LOG`). A launch from the home screen still
runs on them. The `testAcknowledgeMilestoneFromNotification…` UI tests use it with the
app open and after the cook stopped (owner check 293.6); the swiped-away case
(owner check 293.5) is #903. iOS launches the swiped-away app at priority 4,
and a busy host can starve it until RunningBoard kills it (#915), so that test
retries the whole scenario once on that failure alone (#927): when the
acknowledge has not come 90 s after the press, `StarvedLaunch` reads the MG884
steps the app mirrored as Darwin notifications (`didReceive
ACKNOWLEDGE_MILESTONE`, then `beginBackgroundTask`, with no stub answer). Any
other failure fails at once. The test is allowed 10 minutes, and the
`ui-tests` job's summary counts its `starved: retried once` activities (the
step fails, and calls the count unknown, when it cannot read a UI test's
activities).
The long press on a Notification in Notification Center is tried again once
when it fails in one of two ways (`PressFailure`): the Notification moved
(`hit point`, #905), or it was no longer there when the press looked it up
again (`No matches found`, #944; the press then queries it again and opens
Notification Center again when it is not listed). Each records a `press
retried once` activity; any other failure of the press fails at once.
Delivery by APNs and how a Focus shows a Notification are Apple's, not
tested.

The first `launchInTestMode` of a UI test run launches the app once and
terminates it before its own launch (#905): the first launch after install can
stall in the simulator before the app runs. That warm-up's failure is excused;
the test's own launch is not.

`StubAPI` has one handler per operation, `<operationId>Handler`; an unset one
throws `StubAPI.NotStubbed`. To give a new screen data in UI test mode, set
its operations' handlers in `StubAPI.uiTest()`. When the spec gains an
operation, the compiler asks for its handler and method in `StubAPI`.

## Devices

The Devices tab (HAR-165) ports the web app's devices page
(`apps/web/src/devices`): its behaviour and copy, not its layout.

- **List**: one row per device with name, model, location, Device state and
  "Cooking: <cook name>" when the device has an active cook. Pull to refresh
  re-reads it. The state text is the web's `connectionText` (`ConnectionText`
  in MeatGeekKit), from `GET /devices`' `liveness` (#297): "Live · last
  Reading <age> ago", "Online · …" or "Offline · …", "… · no Readings yet",
  or "Status unknown" (plus the Reading's age when there is one), aged
  against the moment the list was read, not a ticking clock. Active cooks come from one `GET /cooks?status=active&limit=100`;
  if that fails the list still shows, under "Could not check which devices
  are cooking: …".
- **Claim** (the + button): opens with the caret in Device ID (#560). Device
  ID, claim code (`XXXX-XXXX-XXXX`, formatted
  as typed by a `UITextField` wrapper so the caret stays put), name and
  location, checked as the web checks them (`DeviceValidation`). A 403, 409 or
  503 gets the web's message; a 400 keeps the API's. The code is cleared once
  the API has answered, accepted or refused. A claim re-reads the list.
- **Rename and release**: swipe a row, long-press it, or open its detail
  screen. Rename opens with the caret in Name and checks 1–100 characters
  after trimming, then re-reads the
  list. Release asks first; a 204 takes the row off without a re-read. A 404
  on either says "Device <id> was not found. The list has been refreshed." and
  re-reads the list.
- **Temperature unit** (#547): the detail screen's Configuration section
  offers Fahrenheit or Celsius (Fahrenheit when the device has no
  configuration, the API's default). A choice shows at once and is sent as
  `PATCH /devices/{id}` with only `configuration.temperatureUnit`, which the
  API merges over the stored configuration; the device on the list takes the
  saved configuration from the answer, so an open cook screen, its chart and
  an Edit targets sheet opened after it (its Smoker target and Smoker range) are in the new unit. A failed save puts
  the previous unit back and shows why under the picker; a 404 is handled as
  for rename.
- **Errors**: `APIProblem` maps an error body to the message and the trace id
  a screen shows (`apps/web/src/api/problem.ts`; see
  [API client](#api-client)). A 401 from any call goes
  through `SessionModel.endSession()` and the signed-out screen.

The logic is in `DevicesModel`, `ClaimDeviceModel`, `RenameDeviceModel` and
`TemperatureUnitModel`
(MeatGeekKit), unit tested in `DevicesTests.swift`; the views
(`MeatGeek/DevicesView.swift`, `DeviceFormViews.swift`) only bind to them.
`MeatGeekUITests.testDevicesClaimRenameRelease` drives the whole path on the
stub, and `testDeviceTemperatureUnitChangesToCelsius` the unit change.

## Cooks

The Cooks tab, the first tab (HAR-166), ports the web app's cooks pages
(`apps/web/src/cooks`): their behaviour and copy, not their layout.

- **List** (`CooksModel`): name, device name, status and start time, newest
  first, 20 at a time (`GET /cooks?limit=20`). "Load more" sends the last
  page's `continuationToken` and appends; if it fails the list stays and the
  problem shows under it. The toolbar's filter menu sets the device and the
  status (Active, Completed), which go to the API as `deviceId` and `status`
  and restart at page one; a page that arrives for an old filter is dropped.
  Pull to refresh restarts at page one. Empty: "You have no cooks yet. Start
  one with Start a cook (+)." (just "You have no cooks yet." when the Owner
  has no devices) or, filtered, "No cooks match these filters."
- **Start** (`StartCookModel`): from a device's detail screen ("Start cook"),
  its row's leading swipe or its context menu, hidden while the device has an
  active cook; or from the Cooks tab's "Start a cook" (+, #572), whose form
  opens with a Device picker (`CooksModel.startCook()`). The picker offers the
  devices with no active cook (`CooksModel.startChoice`), an Offline one
  marked "Offline" (it picks the cook up when it reconnects); with one free
  device it is chosen already. The button is greyed out, with no note, while
  the devices and their active cooks load and when the devices could not be
  read (the Devices tab says why); and, with a note at the top of the list, when the
  Owner has none ("Claim a Device to start a Cook") or every one is cooking
  ("Every Device has an Active Cook"). If the active-cook lookup failed, every
  device is offered and the API's 409 says which are busy. Choosing another
  device after the API refused a request (a 4xx, such as that 409) makes a new
  cook id; after a 503, a 5xx, no answer or an interruption the cook may exist,
  so the picker stays on its device (`canChooseDevice`) and Retry or Start
  replays it. The same sheet serves
  both: name, an optional Smoker target and the Cuts
  (#357: "Add cut" puts one on the first free Food Port; each has a name,
  meat, optional weight, its Food Port and Milestones: temperature, action
  and an optional Smoker Target applied on acknowledge; `CutDraft`,
  `CutValidation`), checked as the web checks them (`CookValidation`: `validateStartCook` and
  `toStartCookRequest`, blank fields left out). The cook id is made once per
  form and sent on every submit and retry: the API's idempotency key. On 201
  or 200 the sheet closes and the cook's detail opens. A 409
  `COOK_ALREADY_ACTIVE` says "This device already has an active cook." with a
  button that opens it; a 503 `DEVICE_TWIN_UPDATE_FAILED` says the cook was
  saved but the device was not told, with Retry (same id and body) and Open
  the cook. Other refusals keep the API's message. #480: an attempt (the
  access token, then `POST /cooks`) that has not answered after 10 s is given
  up, its late answer dropped (`Deadline`), and the same body sent once more;
  a second that does not answer either says "Starting the cook got no
  answer…", so the sheet leaves "Starting…" within 20 s. Neither MSAL's
  silent token nor the client (15 s per attempt, #919) has a shorter bound of
  its own, and the live proof waits 30 s. #656: the message ends with the step
  each attempt was stuck in, "(Attempt 1: no access token. Attempt 2: no
  answer from the API.)": `BearerTokenMiddleware` marks the token step and
  then the request on the attempt's `RequestProgress` (a task local), so the
  live proof's failure line tells a silent token from a `POST /cooks` that
  never came back.
- **Detail** (`CookDetailModel`): status, device, start, end (or the
  elapsed time while active, `H:MM:SS` on the injected clock), the Smoker
  Target, notes, then the Cuts in Food Port order with each Milestone's state
  (#357). A reached Milestone on a running cook has **Acknowledge**:
  `POST /cooks/{id}/milestones/{milestoneId}/acknowledge`
  (`MilestoneAcknowledgement`), and the answered cook (its Smoker Target
  applied) replaces the shown one. The Milestone's alert offers the same
  Acknowledge as a notification action: the server sends Milestone alerts
  with category `MILESTONE_REACHED` and their `milestoneId`, and
  `SystemNotifications` registers that category's action and hands it to
  `NotificationsModel.acknowledge(_:)`. The action does not open the app, so
  iOS may launch it in the background, with no screen to restore the
  session: `acknowledge(_:)` restores it first
  (`SessionModel.restoreIfNotStarted()`), and iOS is told the action is
  handled only once the API has answered. A refusal, or no session, posts a
  "Not acknowledged" notification saying why; tapping it opens the cook. "This cook was not found" on a 404. **Stop
  cook** asks first (`confirmationDialog`, "Yes, stop cook"), then
  `POST /cooks/{id}/stop`; the stopped cook replaces the shown one. A 503
  says the device was not told and offers Retry. #761: Stop gives up an
  attempt after 10 s and sends it once more, as Start does (`Resend`; stopping
  a stopped cook answers 200 with it), and when neither answers says
  "Stopping the cook got no answer…" with each attempt's step, leaving
  "Stopping…" within 20 s with Stop cook ready to tap again. An active cook shows its
  [live temperatures](#live-temperatures) on top, then its
  [chart](#cook-chart); an ended cook starts with the chart.
- **One source of truth**: a started or stopped cook goes through
  `CooksModel.apply(_:)`, which updates the list (on top, in place, or out
  when it no longer matches the filters) and the devices' active cooks, so the
  device row's "Cooking: <name>" (a link to the cook) and Start cook follow
  without a re-read.

A 401 from any cook call signs the session out, as for devices. The logic is
unit tested in `CooksTests.swift`; the views are `MeatGeek/CooksView.swift`.
`MeatGeekUITests.testStartCookListOpenStop` drives the main path on the stub:
start a cook from a device, see it active, open it from the device row and
from the Cooks tab, stop it, with the live panel's path and the chart's in
between (see [Live temperatures](#live-temperatures) and
[Cook chart](#cook-chart)). It keeps screenshots (cooks list, start form,
active cook, the live panel live, reconnecting and no longer Live, and the charts) in
the result bundle; `xcrun xcresulttool export attachments --path <bundle>
--output-path <dir>` writes them out.

## Live temperatures

An active cook's screen shows the live readings of its device, pushed over
SignalR (HAR-167). It ports the web app's `apps/web/src/live`: `hub.ts`,
`live-connection.ts`, `live-panel.tsx` and `format.ts`, behaviour and copy.

- **Hub** (`LiveHub`, MeatGeekKit): `onTemperature`, `onCookStopped`,
  `onCookChanged`, `onReconnecting`, `onReconnected`, `onClose`, `start()`, `stop()`, all on the
  main actor. The app's is `SignalRLiveHub` (MeatGeekLive): `SignalR-Client-Swift`
  to the URL `POST /negotiate` returns, its access token from the hub's
  access-token provider, the JSON hub protocol with the API's date decoding
  (`LiveHubProtocol.make()`), automatic reconnect, and the messages decoded
  into the generated `TemperatureMessage`, `CookStoppedMessage` and
  `CookChangedMessage`.
- **Connection** (`LiveConnection`): automatic reconnect handles short drops.
  When it gives up and the connection closes, or negotiate or start fails (a
  429, a 503, a network error), it negotiates again for a fresh token after 2,
  5, 10, then every 30 s, and starts over after a successful start. A 401 from
  negotiate stops it ("Sign in again") and, as for any API call, ends the
  session. Callbacks from a replaced or stopped connection are ignored. Each
  retry wait is a `Task` on an injected sleeper (`LiveSleep`); stopping
  cancels it. An attempt whose negotiate and hub start have not both finished
  20 s after negotiate began (`LiveConnection.startTimeout`) is stopped and
  retried like a failed start (#401): SignalR-Client-Swift retries a failed
  first start by itself (0, 2, 10, 30 s) before it reports anything, so without
  the deadline the badge could stay at "Connecting…" for minutes. With
  `MEATGEEK_LIVE_LOG=1` in the launch environment (the live proof sets it),
  every connection writes its steps to a `LiveConnectionLog` that the cook
  screen shows. A Foundation start error (a `URLError`) is logged as its domain
  and code only, so the log carries no URL (`LiveConnectionEvent.reason`).
  The log also shows each access-token step except a cache hit (#484, below).
  Stopping a hub never runs on the main thread: SignalR-Client-Swift's stop
  waits for a start in flight to end, up to URLSession's 60 s (#484).
- **Access token** (`SharedAccessToken`, #484): every API call's bearer token
  comes from one shared token, cached until 5 minutes before it expires. While
  one `acquireTokenSilent` is in flight every other caller waits for it, and
  one that has not answered in 5 s (`SharedAccessToken.stallLimit`) is given
  up so the next caller asks afresh. The suspicion (#484, not yet proven) is
  that several silent-token calls at once (the Start sheet and two live
  connections) sometimes never call back, so the request each was for is
  never sent. Sign-in (before and after the sheet) and sign-out forget the
  token.
- **Panel** (`LivePanelModel`, view `MeatGeek/LivePanelView.swift`): Smoker and
  Probes 1–4 in the device's unit, "—" for a channel the device did not send.
  Only the cook's device's messages count. After every start and reconnect it
  backfills with `GET /temperatures/current/{deviceId}`, keeping the newer
  reading, and calls `onConnected`: the cook screen catches up (#873),
  reading the chart and the cook again, so a return from the background
  leaves no gap in the chart and no stale cook. A catch-up cook read that
  fails keeps the cook on screen. The badge (#297) is the Device's state and its latest Reading's
  age, as on the Devices list: "Live · last Reading 3 s ago" while the shown
  reading is at most the Live window old: the contract's `LiveWindowIntervals`
  (3, read from the bundled spec as `LivePanelModel.liveWindowIntervals`, #957)
  × the device's `pollingInterval` (30 s when unset); otherwise "Online · …"
  or "Offline · …" from the Device's `liveness` as `GET /devices` last said
  it, or "Status unknown · …" when that said Live or nothing. `MeatGeekKitTests`
  run the panel over every row of the shared table of Device state cases
  (`libs/api-specs/device-state/cases.json`). While connected and not Live, the panel re-reads the devices every
  30 s for it. "Connecting…", "Reconnecting…" and "Sign in again" are the
  app's own connection. The view re-reads the panel every second
  (`TimelineView`), so the age advances without a new message. `cook_stopped`
  for this cook stops the connection and shows the cook as ended, here and in
  the lists. `cook_changed` for this cook (#737: one of its Milestones was
  reached by the server's rule or acknowledged) reads the cook again, as a
  pushed reading does (below), so a reached Milestone shows with its
  Acknowledge button and an acknowledged one shows acknowledged without a
  reload. Another cook's `cook_changed` is ignored.
- **Smoker Target** (#239, #362): with a reading, the smoker shows "Target
  225 °F" under it, in the device's unit, converted and rounded as readings
  are. The probes show no target and no reached mark on the live panel: a
  Cook's Food Port targets are its Cuts' Milestones, listed below it (#357). The app runs no target rule: after each pushed reading and each `cook_changed`
  `CookDetailModel` reads `GET /cooks/{cookId}` again and hands the cook to
  the panel (`cookChanged(_:)`), so a changed Smoker Target shows with no
  refresh. One re-read is in flight at a time; pushes during it cost one
  more. A failed re-read changes nothing, and one answered after the cook
  was shown again (stopped, reloaded) is dropped.
- **Changing targets** (#240, #357, #371, #1068): a running cook's screen has
  one button for it, "Edit targets": a sheet with the Smoker target, the
  Smoker range and the Cuts, filled from the cook (`EditTargetsModel`). The
  Cuts are checked as the start form checks them. The Smoker target and the
  Smoker range are typed and checked in the device's unit (°F or °C): the
  target from 0 to 1000 °F, blank to clear it; the range above 0 and at most
  ± 200 °F, and a cook with none is filled with ± 25 °F. A value left as
  filled is unchanged (107.2 °C stays the cook's 225 °F).
  Cuts and Milestones can be added, edited and removed, and a Cut moved to
  another Food Port; the server makes a Milestone pending again when its
  temperature or its Cut's port changes. Save sends only what changed: the
  Smoker target and the Cuts to `PUT /cooks/{cookId}/targets`, then a changed
  Smoker range to `PUT /cooks/{cookId}/smoker-range`; with nothing changed it
  sends nothing and closes. A blank Smoker target clears it. If the targets
  save and the range is refused, the saved targets show and the sheet stays;
  Save again sends only the range. The saved cook replaces the shown one at once, live panel
  included. A second phone with the cook open sees the change on its next
  re-read, which the next pushed reading starts. 409 `COOK_NOT_ACTIVE` says
  the cook has ended and reads it again. An ended cook offers no editing.
- **Foreground and background**: the panel is connected only while the cook
  screen shows and the app is in the foreground. Going to `.background`
  stops the connection; coming back negotiates again, starts a new one and
  backfills. `.inactive` (a system alert such as the notification permission
  prompt, Control Center, the app switcher) keeps it open, and so does the
  lock screen's connection (#434): before, the prompt the cook screen asks
  for stopped both silently, and they stayed at `Connecting…` until it was
  answered.

The logic is unit tested in `LiveTests.swift` (MeatGeekKitTests) with a fake
hub, a fake negotiate and a virtual clock, so no test waits for the retry
delays; `LiveHubProtocolTests.swift` (MeatGeekLiveTests) decodes a real
`temperature` frame through the SignalR client's JSON hub protocol.

**UI test mode.** `UITestMode.makeApp` runs the panel on `StubLive`, over the
same `StubCooks`: negotiate answers a stub URL and a numbered token; once a hub
starts, it is pushed a reading for every device with an active cook (smoker
225 °F and Food Port 1 150 °F, one degree more each push, Food Ports 2–4 absent);
`GET /temperatures/current` answers the last one pushed. As the API does, a
push that reaches a Milestone and an acknowledge that changes one also send
`cook_changed` for the cook (#737). The clock is
`StubClock`, `UITestMode.fixedNow` until moved. The cook screen's navigation
bar has a "UI test" menu, in UI test mode only, with the hooks the UI tests
use: Drop connection (every hub closes; the retry wait then lasts until)
Reconnect now, Advance clock 3 min (the reading goes stale), and Send
cook_stopped (stops the cook as another client would).
`testStartCookListOpenStop` drives push → drop → "Reconnecting…" → reconnect →
a new reading → stale, and sees the Smoker target set on the start form
(230 °F) beside the smoker's reading, then changes it to 250 °F with Edit
targets and sees the new target on the live panel; `testCookStoppedEndsTheLiveCook` drives
`cook_stopped`. `StubCooks` serves `PUT /cooks/{cookId}/targets` as the API
does (409 on an ended cook). The stub runs no target rule.

## Lock-screen activity

A cook started in the app shows on the lock screen as a Live Activity, kept
current while the app runs, and ends when the cook stops (#271), with reached
marks, the Dynamic Island and the stale and ended states (#272). With the
app closed the server keeps it current (#250): a cook carries
`liveActivityChannelId`, the APNs broadcast channel the server made for it,
and the activity is started subscribed to that channel (`pushType:
.channel`), so the server's once-a-minute updates, the update at once on a
reached target, and the end reach it. A cook with no channel gets a local
activity, which only the running app updates. See
[data flow, §7](../../docs/architecture/data-flow.md#7-lock-screen-kept-current-250).
A cook started elsewhere (the web, another phone) appears too, with the app
closed (#251): the app registers its push-to-start token with its push token
(`NotificationsModel.follow(activityStartTokens:)`), and the server starts
the activity by push. Each time the app opens, `CookActivityTracker` starts
one for any running cook that has none here, never a duplicate; signing out
takes them all off the lock screen (`signedOut()`). See the same section,
"Which cooks appear, and when". A cook longer than 8 hours stays on the lock
screen (#252): before iOS ends the activity at 8 hours, the server ends it and
starts a fresh one by push, with a banner that makes no sound ("Still
cooking: Brisket"); see [A long cook](#a-long-cook-past-8-hours).

- **Data.** The activity's attributes (`cookId`, `cookName`, `startTime`) and
  content state (the latest reading's smoker and probes in °F, the cook's
  targets, the Smoker Range with a Smoker Target (`smokerRange`, ± °F,
  #371), the device's unit, the reading's time, the probes' reached times
  (`targetsReached`), each Food Port's Cut name (`cutNames`, #380), the
  update's send time (`updatedAt`), `ended` and the cook's end (`endedAt`))
  are the spec's
  `CookActivityAttributes` and `CookActivityContentState`
  (`libs/api-specs/spec/components/schemas/live-activity.yaml`), generated
  into `MeatGeekAPI` like every other type. `MeatGeekActivity` makes the
  generated attributes ActivityKit's `ActivityAttributes`, so a push and the
  app carry the same JSON. Dates in them are ISO strings, not `date-time`:
  ActivityKit decodes a push with a default `JSONDecoder`. The content state
  allows no other properties, so a build decodes only the fields it was
  built with: once the server sends a new field (`cutNames`, #380;
  `smokerRange`, #371), an older
  build drops those pushes and its activity stops updating until the app is
  updated.
- **What it shows** (`CookActivityPresenter`, MeatGeekKit): the cook's name;
  the elapsed time, ticking from the cook's start; the smoker as reading
  against target and Smoker Range (`224° / 225° ±25°`; the range converts as
  a difference to one decimal, as the cook screen shows it, so ±25 °F is
  `±13.9°` in celsius; `224°` with no target, `—`
  with no reading);
  and each probe that has a reading next to its target (`187° → 203°`). A
  probe with no reading is left out. A probe is labelled with its Cut's name
  (`Brisket point`), `Food 1` when its Food Port has none; the compact Dynamic
  Island keeps `F1`. A reached probe shows the mark and the
  local time it was reached (`204° · 203° ✓ 3:42 PM`) until it re-arms; the
  smoker never shows a mark. Whole degrees in the device's unit, converted
  from °F as the live panel converts.
  - **Alarm** (#296): an open Alarm shows above the readings on the lock
    screen and in the expanded Dynamic Island, `Smoker out of Range at 350°
(target 300°)`, in red, then `… · Acknowledged` in the secondary colour
    once acknowledged, until it clears. None once the cook has ended. The
    server sends an update at once when an Alarm is raised or cleared; an
    acknowledgement shows with the next minute's update. An iOS build from
    before this cannot decode a content state with `alarm`, so it drops
    those pushes while an Alarm is open, until the app is updated.
  - The **Dynamic Island** shows the probe closest to a target it has not
    reached (a tie goes to the lower probe); when every shown probe with a
    target has reached it, the most recently reached one with the mark and
    no time (`204° ✓`); with no probe target, the smoker, without its range
    (`224° / 225°`).
  - **Stale**: each update's stale date is three minutes after its
    `updatedAt` (`CookActivityPresenter.staleDate`). When the system says it
    has passed (`context.isStale`), the activity shows `as of 3:42 PM`, the
    last update's time, in place of the elapsed time. It does not say why.
  - **Ended**: a stopped (or missing) cook's activity ends showing `Cook
ended` with the last temperatures (the ones it shows, when the app
    followed no reading for it: `CookActivityPresenter.ending`), stops
    ticking, and leaves the lock screen 15 minutes after the cook's
    `endTime`, or after it ended without one
    (`CookActivityPresenter.dismissalDate`).
  - The compact island's trailing side and the minimal island have their
    own text (`islandTrailing`, `islandMinimal`): `as of 3:42 PM` when
    stale, `Ended` once ended, `Resume` once replaced.
  - **Replaced** (#252): an activity the server ended past 7.5 hours
    (`replaced: true` in its content) shows `Open MeatGeek to resume` with
    its last temperatures and stops ticking.

  The views (`CookActivityLockScreenView` and the `CookActivityIsland*Views`,
  MeatGeekActivity) take only the resulting `CookActivityPresentation`.

- **When** (`CookActivityTracker`, MeatGeekKit, owned by `CooksModel`): every
  cook `CooksModel.apply(_:)` sees, which is every cook started, stopped or
  changed in the app. A running cook gets an activity (one the system already
  shows for it, from an earlier launch, is taken over); a changed target
  updates it; a stopped cook ends it, at once. Each time the app becomes
  active, an activity it followed that the server has since ended (a #252
  restart replaced it) is dropped, so the fresh one is taken over or a new one
  starts; of two activities shown for one cook, the one updated last is kept. The cook screen's re-read of a
  running cook after each reading goes to `cookRead(_:)`, so the activity
  takes the cook's reached probes as the server records them; with the cook
  screen closed nothing re-reads the cook, so a mark waits for the cook screen
  to open again or for the server's updates by push (a later issue of #237).
  While it tracks an activity and the app is active, the tracker holds its
  own `LiveConnection`, separate from
  the cook screen's, and each `temperature` message from a tracked cook's
  device updates that activity; `cook_stopped` ends it. Each time the app
  becomes active (launch included), the tracker reads the cook of every
  activity the system shows: a running cook's activity is taken over and
  followed, and a stopped or missing cook's is ended, so an activity from an
  earlier launch keeps up and one for a cook stopped elsewhere while the app
  was in the background goes. It never starts one there (#251 does). A
  stopped cook also ends an activity the tracker had not taken over yet (an
  earlier launch's whose read failed). Signing out stops the tracker for
  good: a read still out is dropped, and it starts, takes over and follows
  nothing after that; the activities themselves stay.
- **The port** (`LiveActivities`, MeatGeekKit): `running`, `start`, `update`,
  `end`, and the token streams (`pushToStartTokens`, `pushTokens`). The app's
  is `ActivityKitLiveActivities` (MeatGeekActivity), local activities with no
  push type; UI test mode's is `StubLiveActivities`, in memory, with no
  connection of its own (a second stub connection would change the readings
  the live panel's UI tests expect); unit tests use `FakeLiveActivities`.
- **Live Activities off in Settings**: `start` throws, the tracker drops it,
  and the app says nothing.
- **A tap** opens `meatgeek://cook/<id>` (`CookLink`; the `meatgeek` URL
  scheme is in `Config/MeatGeek-Info.plist`). `MeatGeekApp` holds the id until
  the signed-in screens show it, then the Cooks tab opens that cook's screen.
- **The extension**: `MeatGeekWidgets` (`com.meatgeek.ios.widgets`) holds only
  `@main` `MeatGeekWidgetsBundle` over `CookActivityWidget`. Its Info.plist
  keys are in `Config/MeatGeekWidgets-Info.plist`. The app's Info.plist sets
  `NSSupportsLiveActivities` and `NSSupportsLiveActivitiesFrequentUpdates`.

`CookActivityTests.swift` (MeatGeekKitTests) tests the text, the unit, the
reached marks, the Dynamic Island's choice, the stale and ended states, the
link and the tracker over the fake port, fake hubs and a virtual clock.
`CookActivityViewTests.swift` (MeatGeekActivityTests) renders the lock-screen
and every Dynamic Island view, current, stale and ended, from presentation
values with `ImageRenderer`, on CI's unsigned simulator build.

### A long cook (past 8 hours)

iOS ends a Live Activity 8 hours after it starts. 7.5 hours after a cook's
activity started, the server's timer (`restartCookActivities`, every minute,
so it is on time when no readings arrive) ends it and starts a fresh one on
each of the owner's phones by push, on a new broadcast channel. The fresh
activity is the same cook, its elapsed time still counted from the cook's
start, with the last temperatures; its banner, "Still cooking: <name>",
makes no sound. The steps and the reasons are in
[data flow, §7](../../docs/architecture/data-flow.md#7-lock-screen-kept-current-250).

What the Owner sees when a restart fails: a phone the fresh activity did
not reach (a dropped push, no push-to-start token yet, Live Activities off)
keeps the ended one, with the last temperatures and **Open MeatGeek to
resume**. Opening the app starts a new one: `CookActivityTracker` starts an
activity for each running cook that has none running here, and an ended one
does not count. On a phone that did restart, the replaced activity also stays
below the fresh one until iOS clears it (up to 4 hours). Notifications never go
through the activity, so a failed restart costs none.

### Checking the lock screen on a real iPhone

Needs everything [Checking notifications on a real iPhone](#checking-notifications-on-a-real-iphone)
needs, its steps 1 to 3 done (the app built from Xcode, signed in,
notifications allowed), and Live Activities on (Settings → MeatGeek → Live
Activities). Open the app once after signing in, so it registers its
push-to-start token with the server. For step 4, the owner first shortens the
restart interval on dev: a pull request setting
`live_activity_restart_after_minutes = 10` in
`apps/infrastructure/environments/dev.tfvars`, merged and applied (the dev
apply publishes `LIVE_ACTIVITY_RESTART_AFTER_MINUTES` on the Function App).

1. **A cook started on the web appears.** Swipe the app away and lock the
   phone. Start a cook on the web (<https://meatgeekv2-web.vercel.app>) on a
   device that is sending readings, with a probe target above its reading.
   Within a few seconds a banner "Cook started: <name>" shows with no sound,
   and the lock screen shows the cook's activity: its name, the elapsed time
   from the start, the smoker and the probe against its target.
2. **The once-a-minute updates.** Leave the phone locked for 3 minutes. The
   temperatures change about once a minute, and the activity never shows
   "as of".
3. **A target being reached.** On the web, set the probe's target at or below
   its reading. Within about 30 seconds the probe shows `✓` and the time, and
   the Time Sensitive Milestone notification arrives with it.
4. **One restart** (with the interval shortened above). 10 minutes after the
   cook started, a banner "Still cooking: <name>" shows with no sound, and a
   fresh activity for the same cook appears, its elapsed time still counted
   from the cook's start (about 10 minutes), with the same temperatures. The
   old one shows "Open MeatGeek to resume" below it. The Function App's log
   shows `activity-restart: due=1 restarted=1`. Keep it locked 2 more
   minutes: the fresh one updates. Then open the app: no second activity is
   started, and the fresh one stays. Do this step once more with the app left
   in the background (home gesture, not swiped away) before the restart: on
   opening it, the fresh activity still stays and keeps updating.
5. **The cook ending.** Lock the phone and stop the cook on the web. The
   activity shows "Cook ended" with the last temperatures at once, and leaves
   the lock screen about 15 minutes later.

Afterwards, the owner sets `live_activity_restart_after_minutes` back to `0`
(or removes the line) in `dev.tfvars` and merges it, so dev restarts every
7.5 hours again.

If nothing appears in step 1: check Live Activities are on, that the app was
opened once since signing in, and the Function App's log line for the start
(`activityStarts=<n> accepted=<n>`).

### Test pushes by hand

For the trials of #249 (starting an activity by push, and ending it and
starting a fresh one past the 8-hour limit), debug builds have a **Push** tab
(`PushTokensView`, over `ActivityPushTokensModel` in MeatGeekKit): the token
that starts an activity by push, and each running activity's cook and update
token, with copy buttons, and when each update token came compared with when
the app became active. `#if DEBUG` keeps the tab and the view out of a Release
build; the model and `TabID.pushTokens` are compiled in but unused there.
[`scripts/live-activity-push.mjs`](scripts/live-activity-push.mjs) sends one
start, update or end push from the owner's Mac with his own `.p8` key, to the
APNs sandbox; a start push carries a banner with no sound. The steps, what to
record and what each result means:
[the trials](../../docs/applications/ios-live-activity-trials.md).

`ActivityPushTokensTests.swift` (MeatGeekKitTests) tests the tab's model over
the fake port. `node --test apps/ios/scripts/test/live-activity-push.test.mjs`
tests the script (payloads, headers, the provider token, what it prints and
never prints) with a generated key and a recording sender. The `ios` CI job
does not run it yet; `test-repeat` runs it on a pull request that changes
the script or its tests (suite `ios-live-activity-push`).

## Notifications

When a channel of a running cook reaches its target, the API sends a Time
Sensitive notification to every phone the cook's owner has registered (#244, see
[the path to Apple](../../docs/infrastructure/apns-key-vault.md#the-path-to-apple)).
The app asks for permission, registers the phone and presents the notifications
(#245).

- **Capabilities**: `Config/MeatGeek.entitlements` (the `MeatGeek` target's
  `CODE_SIGN_ENTITLEMENTS`) has `aps-environment` = `development` (Push
  Notifications, the APNs sandbox the dev API sends to) and
  `com.apple.developer.usernotifications.time-sensitive` (Time Sensitive
  Notifications, so a notification breaks through Focus). A simulator build is
  signed to run locally with these, with no team, as before. A device build
  needs a team in the paid Apple Developer Program; automatic signing adds
  both capabilities to the `com.meatgeek.ios` App ID.
- **Port** (`NotificationsPort`, MeatGeekKit): the permission as it is, the
  permission request, asking APNs for the device token and the tokens iOS
  hands back, and the cook id of a tapped notification. The app's is
  `SystemNotifications` (`MeatGeek/SystemNotifications.swift`), a thin
  adapter over `UNUserNotificationCenter` and `UIApplication`, with the
  `AppDelegate` that receives the token. UI test mode's is
  `StubNotifications`; unit tests use `FakeNotifications`. As with
  `LiveHub`, nothing decides anything in the adapters.
- **When it asks** (`NotificationsModel`): the first time a running cook's
  screen shows: opening a running cook, or starting one, which opens its
  screen. Never at launch. iOS shows its prompt once per install; after that
  the model only reads the answer.
- **Registering**: once permission is granted, the app asks APNs for the
  token and sends it to `POST /users/me/push-tokens` as lowercase hex. Each
  launch asks APNs for the token and sends what iOS hands over; the app never
  sends a stored token. It
  reads the permission again at sign-in and every time the app comes to the
  foreground (it can change in Settings), and asks APNs for the token then.
  It POSTs once per sign-in (also after a 401 ended the last one) and again
  whenever the token changes. The last token it registered is kept in
  `UserDefaults` only to delete it, so the token it replaces is removed with
  `DELETE /users/me/push-tokens/{tokenId}` even when it changed between
  launches. A failed registration is
  tried again on the next foreground or cook screen. The app knows a phone at
  the API by its id, the SHA-256 of the token's hex
  (`NotificationsModel.tokenID`), as the API does. No token is logged.
- **Declined**: a running cook's screen says "Notifications are off. Turn them on
  for MeatGeek in Settings to be told when a target is reached." with **Open Settings**, which opens the app's page in Settings.
  The live panel works as before.
- **Sign-out**: `SessionModel.signOut()` first runs `beforeSignOut`, where the
  model deletes this phone's tokens (the current one and the last one it
  registered, so a sign-out before iOS hands over the token still removes
  it) while the session can still call the API, then signs out. The deletes
  run after any step already queued, and nothing registers again until the
  next sign-in. A failed delete does not stop the sign-out, and is not tried
  again: the signed-out phone can no longer call the API as that user.
  Instead, after the deletes (whatever they answered), the model calls
  `unregisterForRemoteNotifications()` through the port, as Apple advises at
  log-out: Apple then answers the old token `410 Unregistered`, and the API
  deletes it at the next notification. The signed-out phone gets none of that
  account's notifications. The next sign-in asks APNs for a token and registers
  again. If another account signs in on the phone and registers the same
  token, the API moves the token to that account (#278).
- **Presenting**: `SystemNotifications` is the notification center's
  delegate from launch, so a notification that arrives while the app is open shows
  its banner and plays its sound on any screen, the cook's own included
  (`[.banner, .list, .sound]`).
- **Tapping**: the payload's top-level `cookId` (`AlertPayload`) opens that
  cook's screen on the Cooks tab, live panel and all, from the background or
  from a closed app (the launching tap is held until the screens are ready,
  and until sign-in when the session is restoring).
- **The main thread**: both delegate calls take the completion-handler form,
  not the `async` one. `NotificationDelivery.onMain` (MeatGeekKit) runs the work on the
  main actor, then calls iOS's handler on the main thread. Calling the handler from
  any other thread made UIKit assert, and the app crashed on every tap (#508).
- **Device screen**: it no longer shows the device's "Push notifications"
  setting, which nothing acts on.

**Tests.** `NotificationsTests.swift` (MeatGeekKitTests) drives the model on
`FakeNotifications` and `StubAPI`: not asking at sign-in, asking once on a
running cook's screen and not on an ended one, declined and the notifications-off
state, permission turned on in Settings, registering, the same token not
registered twice, a changed token, a failed registration retried, a 401,
a token from before sign-in, the token id, sign-out (with and without a
failed delete, unregistering from APNs and registering again at the next
sign-in), a token sent on every launch, a tap, the payload, and UI test mode's stub.
Its "the delegate's thread" suite calls `NotificationDelivery.onMain` from a
background queue and checks that the work runs, and then the completion handler,
on the main thread. It also maps each response (`AlertResponse`): a tap,
Acknowledge, a dismissal, and a payload without the ids.
`testDeclinedAlertsSayOffOnTheCookScreen` and `testTappedAlertOpensItsCook`
(MeatGeekUITests) drive the screens on `StubNotifications`. No automated test
shows delivery or the real adapter: the simulator on a GitHub-hosted runner
never gets a device token. That is checked on a real iPhone, below.

### Checking notifications on a real iPhone

Needs: an iPhone on iOS 18 or later with a cable or on the same network as
the Mac; the Mac with Xcode 26; the Apple Developer Program team; the owner's
steps in [the APNs key page](../../docs/infrastructure/apns-key-vault.md#the-owners-steps)
done, so `GET /health/apns` on dev answers 200; a claimed device that is
sending readings (a Raspberry Pi, or `simdevice`, see the
[devices runbook](../../docs/devices/runbook.md)).

1. **Build.** Set your team in `Config/Signing.local.xcconfig` (see
   [Signing for a physical iPhone](#signing-for-a-physical-iphone)). Open
   `apps/ios/MeatGeek.xcodeproj`, pick the **MeatGeek** scheme and your
   iPhone, and Run (⌘R). On the first run, trust the developer on the phone
   (Settings → General → VPN & Device Management) and run again. Check
   Xcode's Signing & Capabilities tab lists Push Notifications and Time
   Sensitive Notifications. A build from Xcode uses the APNs sandbox, which
   is what dev sends to.
2. **Sign in** with your Microsoft account. The app does not ask for
   notifications yet.
3. **Grant permission.** Open a running cook, or start one from the Devices
   tab. Choose **Allow** at the prompt. Settings → MeatGeek → Notifications
   now shows **Time Sensitive Notifications**; leave it on.
4. **Close the app**: swipe it away in the app switcher, and lock the phone.
5. **Start a cook on the web** (<https://meatgeekv2-web.vercel.app>) on the
   same device, with a Smoker target within ±25 °F of the smoker's current
   reading (the web sets no Food Port target until #358). Within about 30
   seconds (two readings, 5 s apart, then Apple) the lock screen shows
   "<Cook name>: Smoker ready at 227 °F" (#368), and the phone sounds.
6. **Repeat with a Focus on.** Stop that cook on the web. Turn on a Focus
   (Do Not Disturb) that does not allow MeatGeek but keeps Time Sensitive
   notifications allowed (the Focus default), lock the phone, and start
   another cook on the web with a target at or below the reading. The notification
   still shows and sounds, marked Time Sensitive.
7. **Tap the notification.** With the app closed, tap the notification from step 6 on the
   lock screen: after Face ID the app opens on that cook's live screen. Do it
   once more from the background: open the app, go to the home screen, stop
   the cook and start another on the web with a target at or below the
   reading, and tap its notification: the app opens on the new cook.
8. **Open app.** On a running cook's screen, Edit targets: change the
   Smoker target to another value at or below the smoker's reading, Save, and go straight
   back to the Cooks list. Within about 10 seconds the banner shows and the
   sound plays. Do it again and stay on the cook's screen: the notification shows
   there too.
9. **Sign out** from the account menu, lock the phone, and start a cook on the
   web with a target at or below the reading: no notification arrives on this phone.

If no notification arrives: check Settings → MeatGeek → Notifications is on, that
the cook's target is at or below the reading on two readings in a row, the
cook's reached marks in the app (the server records them whether or not
Apple accepted the push), and the Function App's logs for the APNs answer.

## Cook chart

Every cook's screen draws the whole cook from the API's reduced series,
`GET /cooks/{cookId}/chart`, with Swift Charts (HAR-168). It ports the web
app's `apps/web/src/cooks/chart-series.ts`, `cook-chart.tsx` and
`cook-chart-view.tsx`: behaviour and copy.

- **Series** (`ChartSeries`, MeatGeekKit, a pure function of the generated
  `CookChart` and `TemperatureMessage` types): one row per server bucket at
  its start (`avg`, `min` → `lo`, `max` → `hi` per Probe Line), then each pushed
  reading at or after the last bucket's end (`t + bucketSeconds`) as one row
  (`avg = lo = hi`), oldest first, at most 2,000 (the newest kept). Values
  are in the device's unit, converted and rounded as the live panel does.
  `lines` is the Probe Lines with a value in some row, in Smoker, Food 1–4
  order. A Probe Line missing from a row is a gap, never zero: `segments(of:)`
  splits its line there.
- **States** (`CookChartModel`): "Loading chart…", "Chart not available" on
  404, the API's problem with **Retry** on any other failure, "No readings
  yet" when there are no rows, else the chart. It loads once the cook is
  known, again when the cook's status changes (after Stop or
  `cook_stopped`), and again on every connect of the live panel (#873: the
  first start, every automatic reconnect and every return from the
  background, so Readings stored while the app was away fill the chart),
  keeping the old chart until the new one answers; an overtaken load is
  dropped. A catch-up read that fails keeps a drawn chart, with no notice;
  the next connect reads it again. A 401 ends the session.
- **Live rows**: the readings come from the screen's one hub connection:
  `LivePanelModel` hands every `temperature` message it accepts (the cook's
  device's) to `onReading`, as the web's `onReading` does, and the chart keeps
  the last 2,000. Backfilled readings are not drawn.
- **View** (`MeatGeek/CookChartView.swift`): per Probe Line a min–max band
  (`AreaPlot`, 15 % of the Probe Line's colour) and an average line (`LinePlot`),
  broken at gaps; a lone point is marked (`PointPlot`). A legend, a time
  x-axis, a y-axis labelled °F or °C. Touch and hold (`chartXSelection`)
  selects the nearest time: a rule and a callout with each Probe Line's value
  there (and the bucket's range), which stay after the finger lifts. The
  colours are fixed per Probe Line, the web chart's (the dataviz palette's
  categorical slots 1–5), each with a dark-mode step, checked with the
  palette validator. VoiceOver reads it as "Temperature chart" with the
  Probe Lines, the number of points and each Probe Line's latest value.

The logic is unit tested in `ChartTests.swift` (MeatGeekKitTests): every case
of `chart-series.spec.ts`, the model's states, the cook screen's wiring and
the stub's chart route. `testStartCookListOpenStop` checks the chart's
accessibility value at each step of the main path (a pushed point on an
active cook, a seeded cook's buckets, the reload after Stop);
`testChartNotAvailableAndRetry` drives the 404 and Retry.

## Crash and hang reports (Sentry)

The app sends its crashes, app hangs and watchdog terminations to Sentry
(#223), in the project `meatgeek-ios`. Nothing else: no traces, no
`sentry-trace` or `baggage` header, no failed-request events (Sentry's
default sends every 5xx answer), no session replay, screenshots, view
hierarchy, default PII or user identity. OpenTelemetry stays the app's
tracing. Each API call leaves a breadcrumb with its method, path, status (or
"no answer") and the trace id its `traceparent` carried, so a crash report
lists the recent calls and each id finds its request in App Insights
(`operation_Id`).

Two local files, both outside the repository, turn it on. Without them
Sentry is off and the app builds and runs exactly as before; CI has neither.

| File                                                                              | Holds                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Config/Sentry.local.xcconfig` (gitignored; copy `Sentry.local.xcconfig.example`) | `MEATGEEK_SENTRY_DSN` (the DSN, `//` written `/$()/`), `SENTRY_ORG`, `SENTRY_PROJECT`                                                                                            |
| `~/.sentryclirc`                                                                  | `[auth] token` and `[defaults] org`, read by the `sentry` CLI itself; the token is never a build setting, because Xcode's build log records every setting it exports to a script |

- **Start.** `AppComposition.make` starts Sentry at launch only when
  `CrashReporting.options` finds a DSN and the process is not a test: the
  unit-test host, the stub UI tests, the live proof and the verify skill all
  run with Sentry off. The options (environment `dev`, release
  `com.meatgeek.ios@<version>+<build>`) are `CrashReportingOptions` in
  MeatGeekKit; `MeatGeekCrashReports` is the only code that links Sentry.
- **dSYMs.** The app target builds dSYMs in Debug too, and its "Upload dSYMs to
  Sentry" Run Script phase runs `scripts/sentry-upload-dsyms.sh` after the
  build: it skips when `SENTRY_ORG` or `SENTRY_PROJECT` is empty, otherwise runs
  `sentry debug-files upload --include-sources "$DWARF_DSYM_FOLDER_PATH"`
  (with `/opt/homebrew/bin` on `PATH`). A missing CLI or a failed upload is a
  warning, never an error. The app target sets
  `ENABLE_USER_SCRIPT_SANDBOXING = NO`, as Sentry's docs require for it.
- **Crash test.** A Debug build launched with `-MeatGeekCrashTest` reads the
  signed-in User's profile (one API call) and then crashes in
  `meatGeekCrashTest()`. Sentry sends the report on the next launch. Release
  builds compile none of it. Launch it without a debugger: under Xcode's Run,
  lldb stops on the crash and Sentry's crash handler and hang tracking are
  off, so nothing is reported. After building the app once in Xcode
  (simulator, signed in), run
  `xcrun simctl terminate booted com.meatgeek.ios; xcrun simctl launch booted com.meatgeek.ios -MeatGeekCrashTest`,
  then `xcrun simctl launch booted com.meatgeek.ios` once to send it.
- **Widget extension (#845).** `MeatGeekWidgets` links `MeatGeekCrashReports`
  and starts Sentry from `MeatGeekWidgetsBundle.init()`, once per process
  (`WidgetsCrashReports.startOnce()`), with
  `CrashReporting.options(..., process: .widgets)`: the same DSN (its
  Info.plist's `MeatGeekSentryDSN`), the app's release (its bundle id less
  `.widgets`) and the tag `process: widgets`. Crashes only: Sentry turns hang
  tracking off in widgets itself, and watchdog termination tracking needs the
  app lifecycle an extension lacks. The extension builds dSYMs in Debug too;
  they land in the folder the app's upload reads, so one upload covers both.
  The extension's process does not inherit the app's launch environment. UI
  tests never start the extension (`MEATGEEK_UI_TEST` uses fake activities),
  but a live-proof or verify run (`MEATGEEK_LIVE_LOG`,
  `MEATGEEK_VERIFY_ACCESS_TOKEN`) uses real Live Activities, so on a Mac with
  `Sentry.local.xcconfig` its extension starts Sentry while the app's stays off.
- **Widget test event.** A Debug build with
  `MEATGEEK_WIDGETS_SENTRY_TEST_EVENT = YES` in `Config/Sentry.local.xcconfig`
  sends one message event from the extension each time its process starts
  (the lock-screen activity appears): `MeatGeek widgets test event`, its stack
  trace in `meatGeekWidgetsTestEvent()`. Release builds compile none of it.
  Remove the line after the check.

## Signing for a physical iPhone

Nothing that identifies an Apple account is committed: no team id,
certificate or provisioning profile. `Config/Base.xcconfig` ends with

```
#include? "Signing.local.xcconfig"
```

which includes `Config/Signing.local.xcconfig` if it exists. That file is
gitignored. To build for your own device:

```sh
cp apps/ios/Config/Signing.local.xcconfig.example apps/ios/Config/Signing.local.xcconfig
```

and set your team id in it:

```
DEVELOPMENT_TEAM = ABCDE12345
CODE_SIGN_STYLE = Automatic
```

Your team id is under Membership details at
<https://developer.apple.com/account>, or in Xcode → Settings → Accounts.
With automatic signing Xcode creates the provisioning profile for
`com.meatgeek.ios` the first time you run on a device.

Check that Xcode picked it up:

```sh
xcodebuild -showBuildSettings -project apps/ios/MeatGeek.xcodeproj -target MeatGeek \
  | grep -E 'DEVELOPMENT_TEAM|CODE_SIGN_STYLE'
```

Do not put signing settings in the project file: a team id set on a target
there overrides the local file and would be committed.
