# Web App

`apps/web` is the React (Vite) web client. It signs in with Entra ID, calls the
API through a client generated from the OpenAPI contract, and today manages
devices (list, claim with the code the device shows, rename, release) and cooks (start from a device, list, open,
stop), shows an active cook's readings live over SignalR, and draws each
cook's temperatures as one chart.

Production: `https://meatgeekv2-web.vercel.app`, served by Vercel and deployed
from `main` by `web-deploy-prod.yml`.

## Runtime config

The app fetches `/config.json` before it renders anything. The committed file is
`apps/web/public/config.json`; Vite copies it to `dist/apps/web/config.json`.
None of the values is a secret.

| Field                 | Meaning                                                                                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiBaseUrl`          | API base URL including `/api`                                                                                                                                                       |
| `tenantId`            | Entra tenant; MSAL's authority is `login.microsoftonline.com/<tenantId>`                                                                                                            |
| `clientId`            | The SPA app registration's client id                                                                                                                                                |
| `apiScope`            | The API's delegated scope, `api://<api-app-id>/access_as_user`                                                                                                                      |
| `rumConnectionString` | Optional. The browser RUM resource's connection string (Terraform output `browser_rum_connection_string`); absent or empty, the app sends no telemetry. See [Telemetry](#telemetry) |

The shape is validated at load (`src/config/config.ts`). A missing or malformed
file renders a page listing each problem. An empty `clientId` renders "Sign-in
is not configured yet".

Production sign-in is configured in two places: HAR-95 puts the SPA app
registration's client id in `config.json`, and HAR-94 sets the API's CORS
(the web origin) and Easy Auth (the SPA client as an allowed audience/client).
The app needs both: the id to sign in, and CORS plus Easy Auth for the API and
SignalR to accept its calls.

## Sign-in

`@azure/msal-browser` + `@azure/msal-react`, authorization code + PKCE, no
client secret. `PublicClientApplication` uses
`redirectUri = window.location.origin` and the sessionStorage cache.

- **Sign in**: `loginRedirect({scopes: [apiScope]})`.
- **Tokens**: every API call gets its token from
  `acquireTokenSilent({scopes: [apiScope], account})`. On
  `InteractionRequiredAuthError` it falls back to `acquireTokenRedirect`
  (`src/auth/token.ts`).
- **Sign out**: `logoutRedirect`.

## API client

`src/api/client.ts` is `openapi-fetch` over the types `openapi-typescript`
generates from `libs/api-specs/spec/openapi.yaml`, imported as
`@meatgeekv2/api-specs/types`. A middleware adds `Authorization: Bearer <token>`
and a new W3C `traceparent` (a new trace, sampled flag `01`;
`src/telemetry/traceparent.ts`) to every request, `POST /negotiate` included.
The API continues that trace and returns its trace id as `X-Request-ID`. With
browser RUM on, the SDK swaps it for the page view's trace ([Telemetry](#telemetry)). The app
no longer sends an `X-Request-ID` of its own.

The generated types are gitignored. `web:build`, `web:test`, `web:lint` and
`web:typecheck` depend on `api-specs:generate-types`, so they always compile
against the spec as it is. `src/api/client.spec.ts` holds `@ts-expect-error`
lines that call paths and methods the spec does not declare; if the types ever
accepted them, `tsc` would fail. `src/cooks/validation.spec.ts` does the same for
the start-cook body: the form builds the spec's `StartCookRequest`, and a body
missing `meatType`, with a string weight, or with a field the schema does not
list fails `tsc`.

Errors follow the API's flat `{error, message, requestId}` body. The UI shows
`message` and the id a User can quote: "Trace ID: <id>", the response's
`X-Request-ID`, which is the request's trace id and its `operation_Id` in App
Insights (`src/api/problem.ts`). The API lists `X-Request-ID` in
`Access-Control-Expose-Headers`; without that the browser hides the header,
and the UI falls back to "Request ID: <requestId>" from the body (the
Functions invocation id). A call that never got an answer (network failure)
shows no id.

## Telemetry

`src/telemetry/rum.ts` starts the Application Insights JavaScript SDK when
`config.json` has a `rumConnectionString`; without one (locally, in tests, in
the browser tests) it loads nothing. `bootstrap` starts it before MSAL and
before the first API call, and loads the SDK as its own chunk only then. It
sends to the browser-only resource `<prefix>-web-rum`
([observability](../monitoring/observability.md)):

- sessions, and one page view for each page the app arrives at (below);
- unhandled exceptions and promise rejections;
- a dependency for every `fetch`, with its timing.

Page views come from the app, not the SDK's route tracking
(`enableAutoRouteTracking` is off, #787). `startRum` records the page load,
and `RoutePageViews` (`src/telemetry/route-page-views.ts`, inside the router)
reports each path and query the router arrives at, once it has committed it.
A page view is recorded only when the path or query differs from the last
one: StrictMode's second effect, a link to the page already shown, and a hash
change (MSAL taking the sign-in response out of the URL) record none. Its url
is the origin, path and query, never the hash, so a sign-in return is recorded
as `/` without its auth response. A route change's page view refers back to
the page it left (`refUri`) and has no duration; the load's is timed from the
navigation timing.

The SDK keeps its unsent batch in memory, not in `sessionStorage`
(`enableSessionStorageBuffer` off, #787). A batch still unanswered when a full
navigation ends the page is not sent again by the next page, which had
duplicated every item ingestion had already accepted. Items not yet sent
still go out on unload (fetch `keepalive` or a beacon).

The SDK's fetch tracking replaces the API client's `traceparent` with its own
dependency's, so the browser dependency and the API's request share one trace
id. That trace id is the page view's, with a new span id per call: every API
call in one page view (and its `X-Request-ID`) has the same trace id, and a
route change starts a new one before its page view. It puts trace headers only on calls to the API's host
(`correlationHeaderDomains`); sign-in and the SignalR service get none. It never
fetches its config from `js.monitor.azure.com` (`blkCdnCfg`), which the CSP
would block. Every trace is sampled.

Once the SDK has started, `src/telemetry/telemetry.ts` sends the app's own
events and metrics to it (`customEvents` and `customMetrics` in
`<prefix>-web-rum`); with RUM off they go nowhere:

| Name                                              | Kind   | Value                                                                                                                     | Custom dimensions                                                                                                    | Recorded by                                                                                                                                                                               |
| ------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reading_to_screen_ms`                            | metric | ms from the Reading's Device `timestamp` to the commit that put it on screen; negative when the Device's clock runs ahead | `deviceId`                                                                                                           | the live panel, for each pushed Reading it shows (not a backfill, which measures how long the Device has been quiet)                                                                      |
| `sign_in`                                         | event  |                                                                                                                           | `outcome` (`success`, `failure`), `interaction` (`redirect`, which the app uses, or `popup`), `errorCode` on failure | MSAL's `ACQUIRE_TOKEN_SUCCESS`/`_FAILURE` of a redirect or popup: a first sign-in and a sign-in again; silent renewals and `interaction_in_progress` are not counted (`src/auth/msal.ts`) |
| `sign_in_success`                                 | metric | 1 or 0, so its average is the success rate                                                                                | as `sign_in`                                                                                                         | as `sign_in`                                                                                                                                                                              |
| `web_vitals_LCP`, `_INP`, `_CLS`, `_FCP`, `_TTFB` | metric | the `web-vitals` value: ms, CLS a unitless score                                                                          | `rating`, `navigationType`                                                                                           | `src/telemetry/web-vitals.ts`, a lazy chunk loaded only with RUM on                                                                                                                       |

The Function App's platform CORS answers a preflight with the request headers
it asked for, so `traceparent` (and `tracestate`) pass without a setting:
`Access-Control-Request-Headers: authorization,traceparent,tracestate` gets the
same list back in `Access-Control-Allow-Headers`.

## Pages

| Route            | File                                | What it does                                                       |
| ---------------- | ----------------------------------- | ------------------------------------------------------------------ |
| `/`              | `src/devices/devices-page.tsx`      | Devices: list, rename, release, start a cook                       |
| `/devices/claim` | `src/devices/claim-device-page.tsx` | Claim a device with its claim code (`?deviceId=` prefills the id)  |
| `/cooks`         | `src/cooks/cooks-page.tsx`          | Cooks list, newest first, with filters; start a cook on any device |
| `/cooks/:id`     | `src/cooks/cook-detail-page.tsx`    | One cook, its chart, and Stop while it is active                   |
| `*`              |                                     | Redirects to `/`                                                   |

Times show in the browser's local time zone.

### Claim a device (`/devices/claim`)

A user owns a device only by proving they hold it (goal HAR-130): the device
mints a claim code and shows it (the onboarding command prints it), and the
user types it here. The devices page links here with **Claim a device**; there
is no other way to add a device in the app, and the app never calls
`POST /devices`. The onboarding command prints
`<web origin>/devices/claim?deviceId=<id>`, which prefills the device ID. The
code is never put in a URL.

The fields: **Device ID** (required, `^[A-Za-z0-9._:-]{1,128}$`), **Claim
code** (required), **Name** (required, 1-100 characters after trimming) and
**Location** (optional). There is no model: the API stores `MeatGeek`. The
code field shows what is typed upper case, in groups of four
(`XXXX-XXXX-XXXX`), whatever spaces or hyphens were typed, keeping the caret
after the same characters (`formatClaimCode` in `src/devices/validation.ts`);
it is `autocomplete="off"` and `spellcheck="false"`. The code is sent as shown;
the API normalizes it and judges it.

| Answer of `POST /devices/claim` | The form                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 201, or 200 (a retry)           | Clears the code field and goes to `/`, which lists the device                                                                         |
| 403 `CLAIM_REFUSED`             | "That code doesn't match this device, or it has expired or been used. Run the setup command on the device again to get a fresh code." |
| 409 `DEVICE_CONFLICT`           | "You already have a device with that name."                                                                                           |
| 400                             | The API's message                                                                                                                     |
| 503                             | "The device service is busy — try again."                                                                                             |

Every answer keeps the trace id visible (the request id when the header cannot
be read; see [API client](#api-client)). The code lives only in the form's
state: not in a store, the URL or local storage, and nothing logs it.

### Release a device (devices page)

Each device row has **Release**, which asks first: "Release <name>? You'll
need a new code from the device to claim it again." **Yes, release** sends
`DELETE /devices/{id}`.

| Answer            | The row                                                                |
| ----------------- | ---------------------------------------------------------------------- |
| 204               | Leaves the list (no re-read)                                           |
| 409 `COOK_ACTIVE` | "Stop the active cook on this device before releasing it."             |
| 503               | "The device service is busy — try again." **Release** is offered again |
| 404               | Says the device was not found and re-reads the list                    |
| Anything else     | Shows the problem message and request id                               |

### Start a cook (devices page)

Each device row has **Start cook**, which opens a form: name and meat type
(required, 1-100 characters after trimming), weight in lb (optional, > 0 and
≤ 1000) and Smoker Target and Food 1-4 targets in °F (optional, 0-1000). The checks mirror
`StartCookRequest`; the server stays authoritative.

The cook `id` is `crypto.randomUUID()`, generated once when the form opens. It
is the API's idempotency key, so every submit and retry from that form sends
it; closing and reopening the form is a new start intent with a new id.

| Answer                          | The form                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| 201, or 200 (replay)            | Goes to `/cooks/<id>`                                                                 |
| 409 `COOK_ALREADY_ACTIVE`       | Says so, with a link to `/cooks/<activeCookId>`                                       |
| 503 `DEVICE_TWIN_UPDATE_FAILED` | The cook is saved but the device was not told; **Retry** resends the same id and body |
| 400, 403, 422, anything else    | Shows the problem message and request id                                              |

The page reads active cooks with one `GET /cooks?status=active&limit=100` (not
one call per device) when it opens. A device with an active cook shows
"Cooking: <name>" linking to it instead of **Start cook**. If that lookup fails
the page says so and still offers **Start cook**; the API's 409 catches a
device that is already cooking. If its answer says there are more pages
(`hasMore`), the list is incomplete (`callList` in `src/api/outcome.ts`): no row
shows "Cooking:", every row offers **Start cook**, and a status note says any
device may be busy. The Devices page and Start a cook read the active cooks
through one hook (`useActiveCooks`), so they agree.

### Start a cook (Cooks page)

**Start a cook**, above the cooks list (`src/cooks/start-cook-entry.tsx`), opens
the same form with a **Device** picker first. The picker lists the Owner's
devices with no active cook (from the page's `GET /devices` and its own
`GET /cooks?status=active&limit=100`); an Offline one reads "<name> (Offline)"
and can still be chosen, since the device picks the cook up when it
reconnects. With exactly one free device it is preselected; otherwise
submitting with none chosen says "Choose a Device." The answers are the ones
above, and a start goes to `/cooks/<id>`. If the active-cook lookup fails, or
its answer says there are more pages (`hasMore`), every device is offered and
the API's 409 catches a busy one.

| When                         | **Start a cook**                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| Devices or active cooks load | Disabled, no note                                                                    |
| The Owner has no devices     | Disabled; tooltip and note "Claim a Device to start a Cook", the note linking to `/` |
| Every device is cooking      | Disabled; tooltip and note "Every Device has an Active Cook"                         |
| `GET /devices` failed        | Disabled; tooltip and note "Could not read your Devices"                             |

### Cooks list (`/cooks`)

`GET /cooks?limit=20`, in the API's order (newest first). Columns: name, meat
type, device (its name from `GET /devices`, else the id), started, ended (or
"active"), status. **Load more** sends the previous page's `continuationToken`
and appends; it shows only while `hasMore` is true. The device and status
(`active`/`completed`) filters live in the URL (`/cooks?deviceId=…&status=…`)
and are sent as the API's query parameters. Each name links to the cook.

### Cook detail (`/cooks/:id`)

`GET /cooks/{cookId}`: name, status, meat type, device, start time, end time
(or elapsed time for an active cook, updated once a second), weight, targets
and notes. A 404 shows "This cook was not found" with a link back to `/cooks`.

An active cook has **Stop cook**, which asks for confirmation before
`POST /cooks/{cookId}/stop`. A 200 shows the cook completed with its end time.
A 503 `DEVICE_TWIN_UPDATE_FAILED` means the cook is completed but the device
was not told; **Retry** resends the stop, which the API makes safe. Other
answers (404, 403, …) show the problem.

An active cook also has the live panel (below). Every cook has the chart
(below).

### Live panel

`src/live/live-panel.tsx`, `data-testid="cook-live-panel"`, rendered only while
the cook is active. It shows the Smoker Probe and Food 1-4 temperatures of the cook's
device, the reading's time and its age ("12 s ago", updated every second). A
channel with no value shows "—". Readings arrive in °F (the spec's
`TemperatureReading`); a device whose `configuration.temperatureUnit` is
`celsius` (from `GET /devices/{id}`) has them converted to °C.

**Connection** (`src/live/live-connection.ts`, `src/live/hub.ts`). One
connection per page, owned by `useOpenCook` (`src/cooks/use-open-cook.ts`,
#871), not by the panel: opened once the Cook is read and active, stopped when
it is no longer active, on `cook_stopped` and on unmount. The panel draws the
Reading and the connection state the hook gives it.

1. `POST /negotiate` returns `{url, accessToken}`. The hook builds a
   `@microsoft/signalr` `HubConnection` with `.withUrl(url, {accessTokenFactory})`
   (the factory returns the negotiate token) and `.withAutomaticReconnect()`.
2. After every successful start and every automatic reconnect it calls
   `GET /temperatures/current/{deviceId}` and shows the answer if it is newer
   than what is on screen (404: no reading yet).
3. When the connection **closes** (automatic reconnect gave up), or negotiate or
   start fails (429, 503, 500, network), it negotiates again and starts a new
   connection after 2, 5, 10, then every 30 s, for as long as the page is open.
   Negotiating again gets a fresh 60-minute token.
4. A 401 from negotiate stops retrying and shows "Sign in again".

Messages are typed from the spec's `x-signalr` schemas. `temperature` messages
for another device are ignored; so is `cook_started`. `cook_stopped` for this
cook stops the connection and re-reads the cook, so the page shows it completed
and the panel goes away. `cook_changed` for this cook (#734, #760: anything
the Owner sees changed on the server: a Milestone, an Alarm, Smoker Ready, or
an edit of the Smoker Target, Smoker Range or Cuts from another page or phone)
re-reads the cook and keeps the connection, so a reached Milestone shows
Reached, with its Acknowledge button, and a Device Silent Alarm shows, without
a reload.

**States**, shown as a badge and as `data-state` on the panel (#297). While
connected the panel shows the Device's state (GLOSSARY.md) and its Reading's
age, in the Devices list's words (`src/devices/connection.ts`):

| `data-state`   | When                                                                        | Badge                               |
| -------------- | --------------------------------------------------------------------------- | ----------------------------------- |
| `connecting`   | The first negotiate and start are in flight                                 | Connecting…                         |
| `live`         | Connected, and the Reading on screen is no older than 3 × `pollingInterval` | Live · last Reading 3 s ago         |
| `online`       | Connected, not Live, and `GET /devices/{id}` says IoT Hub has it connected  | Online · last Reading 2 min 0 s ago |
| `offline`      | Connected, not Live, and IoT Hub has it not connected                       | Offline · no Readings yet           |
| `unknown`      | Connected, not Live, and the Device's IoT Hub state is not known            | Status unknown                      |
| `reconnecting` | Reconnecting or closed (the app's own connection, not the Device's)         | Reconnecting…                       |
| `signed-out`   | Negotiate answered 401                                                      | Sign in again                       |

`pollingInterval` is the device's `configuration.pollingInterval` in seconds,
30 when unset (the API's default), so by default a Reading is Live for 90 s.
While the Device is not Live the panel reads `GET /devices/{id}` again at once
and then every 30 s, keeping the Device it has if a read fails. Connected with
no Reading yet, it also says the first can take up to about 20 s.

The 3 is the contract's `LiveWindowIntervals` (`LIVE_WINDOW_INTERVALS` from
`@meatgeekv2/api-specs`). The state, the badge and when to read the Device again
are judged by a pure model, `src/live/live-panel-model.ts` (#956); the
component renders its answer and does the read. The model's spec runs every row
of the shared table of Device state cases (`libs/api-specs/device-state/cases.json`),
the table the API is also held to (iOS reads it from #957), plus the re-read pacing.

Each `temperature` message the hook accepts (the cook's device only) becomes
the panel's Reading and is also kept for the chart, so the page has exactly one
hub connection.

Tests inject a fake hub through `HubFactoryProvider` (`src/live/hub-context.tsx`,
`FakeHub` in `src/test/fakes.ts`); no test opens a real connection.

### Cook chart

`src/cooks/cook-chart.tsx`, `data-testid="cook-chart"`, on every cook's detail
page. One `recharts` `ComposedChart`, 320 px high, as wide as the card. For each
Probe Line with data (Smoker Probe, Food 1-4, each its own colour, named in the legend)
it draws the bucket's average as a line over a faint min-max band. The x axis
is local time; the y axis and the tooltip (avg, min and max of each Probe Line at
the hovered time) are in the device's unit (`configuration.temperatureUnit`
from `GET /devices`, °F when unset).

**Data.** `useOpenCook` reads `GET /cooks/{cookId}/chart` once the Cook is read
(the chart is drawn once `GET /devices` gives the unit): the
server-reduced series (at most 720 buckets, each Probe Line's `{min, max, avg}`,
in °F; see the API's `getCookChart`). It is read again once when the cook goes
from active to completed (stopped here, or a `cook_stopped` push), and on Retry.
A read answered after a newer one is ignored.

| Answer          | The chart region                  |
| --------------- | --------------------------------- |
| 200 with points | The chart                         |
| 200, no points  | "No readings yet"                 |
| 404             | "Chart not available"             |
| anything else   | The problem message and **Retry** |

**Live appending.** While the cook is active, the Readings the hook's
connection receives are appended after the server series: a reading becomes
its own point (`avg = min = max`) if its timestamp is at or after the last
bucket's end (`t + bucketSeconds`); earlier ones are already in that bucket and
are dropped. At most 2,000 pushed points are kept, the newest. The server
series can lag the newest reading by about 30 s, so the newest few seconds may
be missing from the last bucket until the next read.

`src/cooks/chart-series.ts` does all of that as a pure function
(`buildChartSeries`): server points and pushed readings in, rows in the display
unit out (converted with `formatTemperature`'s rules), with Probe Lines that have
no data left out.

**Bundle.** The recharts view (`src/cooks/cook-chart-view.tsx`) is loaded with
`React.lazy`, so it is its own chunk (about 454 kB, 129 kB gzipped) and only the
cook detail page downloads it.

## Commands

```bash
npx nx serve web                       # http://localhost:3000
npx nx test web                        # component tests (RTL, MSAL and fetch mocked)
npx nx lint web
npx nx run web:typecheck               # tsc over app and spec sources
npx nx build web --skip-nx-cache       # dist/apps/web
npx nx e2e web-e2e                     # browser test of the main path (see below)
```

If Nx fails with a socket path that is too long (deep worktree paths), set
`NX_SOCKET_DIR=/tmp/nx` or `NX_DAEMON=false`.

## Browser tests

`apps/web-e2e` is a Playwright project (Chromium only). `src/main-path.spec.ts`
tests the main path in a real browser against the built app: sign in, claim
the device (a wrong code refused first), start a cook, the live panel waiting,
one pushed reading making it live, the chart, stop, completed, release the
device. `src/start-cook-from-cooks-page.spec.ts` starts a cook from the Cooks
page on the one (Offline) device, then sees the button disabled because every
device is cooking.

```bash
npx playwright install chromium        # once per machine
npx nx e2e web-e2e                     # builds web, serves dist/apps/web, runs headless
npx nx run-many -t lint typecheck -p web-e2e
```

The `e2e` target runs `nx build web` first, then Playwright's `webServer` serves
`dist/apps/web` with `vite preview` on port 4300 (it never reuses a server
already on that port, and a port already taken fails the run). Run it through
Nx: `playwright test` on its own serves whatever is in `dist/apps/web`, which
may be a stale build. On failure the trace and screenshot are kept under
`dist/.playwright/web-e2e/test-results`, and the HTML report under
`dist/.playwright/web-e2e/report`.

`WEB_E2E_PORT` serves on another port instead, with results and report under
`dist/.playwright/web-e2e/port-<port>/`; that is how test-repeat runs 8 copies
at once, on 4301 to 4308 (HAR-121). Unset, it is 4300.

No wait in the test has a deadline of its own (HAR-121). The browser's clock
and the fakes' are frozen on one instant (`src/fakes/clock.ts`), so a reading
the test seeds or pushes is exactly as old as it says however slow the run;
every `expect` waits for its event, bounded only by the 60 s test timeout
(`expect.timeout: 0` in `playwright.config.ts`).

It needs no network and no secret. Everything outside the app is faked at the
network edge, in `src/fakes/`; nothing in `apps/web/src` knows it is under test.
Every other request off the app's origin is aborted, and the test fails if any
was made.

| Faked          | How                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/config.json` | Routed to a test config: a fake tenant, client id and scope, and `apiBaseUrl` `https://api.test/api`.                                                                                                                                                                                                                                                                    |
| Entra ID       | `page.route` on `login.microsoftonline.com`. The app's real MSAL runs `loginRedirect` and the code + PKCE exchange: `authorize` redirects back with a code and the request's `state`; `token` checks the code, client, redirect URI and PKCE verifier, and returns an unsigned id token (the request's `nonce`, `aud` = client id), an access token and a refresh token. |
| The API        | `page.route` on `https://api.test/api/**`: an in-memory fake of the nine routes the path calls. Response bodies are typed from the generated spec types, so a fake that drifts from `openapi.yaml` fails `web-e2e:typecheck`. It records each request, and the test checks every one carried the fake access token.                                                      |
| SignalR        | `POST /negotiate` returns `https://hub.test/client/?hub=temperatureHub`. `page.route` answers the client's negotiate with WebSockets only, and `page.routeWebSocket` speaks the JSON hub protocol: the handshake, pings, and the `temperature` message the test pushes.                                                                                                  |

Why at the network edge: the test runs the same bundle Vercel serves, with no
test-only code path or flag, so it covers the wiring the component tests fake
(MSAL, `openapi-fetch`, the SignalR client, routing, the chart). Two
simplifications: a new cook's start is back-dated three minutes so its chart
already has three one-minute buckets before the pushed reading, and
`GET /temperatures/current` always answers 404 `NO_READINGS`, so the panel waits
for the push.

`vite preview` does not send the Content-Security-Policy from `vercel.json`,
so the page may reach `api.test` and `hub.test` here. That is expected; the
policy is checked by `src/csp.spec.ts`.

## Content-Security-Policy

`vercel.json` sends a `Content-Security-Policy` header on every path but `/silent-renew.html` (below):

| Directive         | Sources                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-src`     | `'self'`                                                                                                                                                                                    |
| `connect-src`     | `'self'`, the API origin, `https://login.microsoftonline.com`, `https://*.service.signalr.net`, `wss://*.service.signalr.net`, `https://*.in.applicationinsights.azure.com` (RUM ingestion) |
| `frame-src`       | `'self'`, `https://login.microsoftonline.com` (MSAL's silent token renew; see below)                                                                                                        |
| `img-src`         | `'self' data:`                                                                                                                                                                              |
| `object-src`      | `'none'`                                                                                                                                                                                    |
| `base-uri`        | `'self'`                                                                                                                                                                                    |
| `frame-ancestors` | `'none'`                                                                                                                                                                                    |

`frame-src` needs `'self'` as well as the sign-in origin. Once the SPA's
24-hour refresh token has expired, MSAL's silent renew loads
`login.microsoftonline.com/authorize` in a hidden iframe, and Entra then
redirects that iframe back to `/silent-renew.html` on this site
(`SILENT_REDIRECT_PATH` in `src/auth/token.ts`). Without `'self'` the browser
blocks the redirect.

`/silent-renew.html` is the only path any page may frame, and only this site
may (`frame-ancestors 'self'`). Its own header is `default-src 'none';
script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'`,
and the catch-all rule's source, `/((?!silent-renew\.html$).*)`, leaves it
out so it gets exactly one policy. The page is a separate Vite entry
(`apps/web/silent-renew.html`) that runs only MSAL's redirect bridge
(`@azure/msal-browser/redirect-bridge`): MSAL v5 reads an iframe's response
only through that bridge, so a page with no script would time out. Its
redirect URI is registered on the SPA by bootstrap (`DEV_WEB_REDIRECT_URIS`).

When the silent path still cannot get a token (the iframe times out, or Entra
answers `login_required` or `interaction_required`), `createTokenGetter` sends
the browser to sign in with `acquireTokenRedirect` instead of showing an
error. Other errors are shown.

There is no `style-src` or `script-src`: the build has no inline script or
style, so `default-src 'self'` covers both.

The API origin is written out, so it must match `apiBaseUrl` in
`public/config.json`. `src/csp.spec.ts` reads both files and fails if they
differ: change them together. It also fails if `config.json`'s
`rumConnectionString` names an ingestion endpoint `connect-src` does not allow.

## Deploy

`web-deploy-prod.yml` builds a `main` commit that changes the web on the runner
and deploys it to Vercel production (see
[CI/CD → Web deploy](../development/ci-cd.md#web-deploy)); Vercel's Git
deployments are off. The build follows the repo-root `vercel.json`: `npm ci`, `npx nx build web --skip-nx-cache`, output
`dist/apps/web`, a rewrite of every path to `/index.html` for client-side
routing, and the Content-Security-Policy header above. Vercel serves real files before applying rewrites, so `/config.json`
and `/assets/*` still resolve. There is no `nx deploy web` target.
