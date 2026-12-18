# Cook history

The Cooks page lists the signed-in User's Cooks, newest first, filterable by Device and
status; a Cook's own page shows its details, Cuts and temperature chart.

## Sub-features

- `history-list` lists the User's Cooks with name, Device, start, end and status.
- `history-filter` narrows the list by Device and by status (All, Active, Completed). The filters live in the URL (`/cooks?deviceId=<id>&status=completed`), so a recipe can open a filtered list directly. The list also reads `Loading cooks…`, `You have no cooks yet.` or `No cooks match these filters.` (The contract has a `cancelled` status, but nothing in the API writes it: Stop writes `completed`.)
- `history-more` loads older Cooks with **Load more**.
- `history-detail` opens a finished Cook: Status `completed`, Device, Started, Ended, Smoker target and range, Notes (an empty field reads `—`), Cuts with their Milestones' states (`Pending`, `Reached <time>`, `Acknowledged <time>`), and `region "Temperature chart"`. Read-only: no **Stop cook**, **Edit targets**, **Acknowledge** or Alarms.
- `history-not-found` an unknown id of 1–128 characters (`GET /cooks/<id>` answers 404) shows `heading "This cook was not found"` and `link "Back to cooks"`. Any other refusal shows its message and `link "Back to cooks"` with no heading.

## How to get to it (user POV)

- The **Cooks** link in the `navigation "Main"` bar.
- A Cook's name link in the Cooks table.
- The **← Cooks** link on a Cook's page.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes.
- The User has at least one Cook with status `completed` (`verify.sh api GET /cooks`).

- **List.** Choose `link "Cooks"` in `navigation "Main"`. URL ends `/cooks`; `heading "Cooks"`, `button "Start a cook"`, `form "Filter cooks"` and a table whose rows link each Cook by name.
- **Matches the API.** `api('GET', '/cooks')` returns the same Cooks; the newest `completed` one has a `link` with its name.
- **Filter.** Set `combobox "Status"` (inside `form "Filter cooks"`) to `Completed`. The URL gains `status=completed`; every row's last cell reads `completed`; `api-calls.log` has the line `GET 200 /cooks?limit=20&status=completed`. Match that whole line: the page also always logs `GET 200 /cooks?status=active&limit=100` (Start a cook's Device check), so a loose `status=` match passes without the filter.
- **Open a finished Cook.** Choose the Cook's name link. URL ends `/cooks/<id>`; `heading "<name>"` level 1; the term `Status` has definition `completed`; `region "Cuts"`; `getByTestId('cook-chart')` has `data-state="loaded"` (and `.chart-frame[data-rows]` when the Cook has Readings); no `button "Stop cook"`.
- **Proof.** `shot('cooks-list')` after the list renders and `shot('cook-detail')` on the Cook page; `api-calls.log` shows `GET 200 /cooks/<id>`, `GET 200 /devices` and `GET 200 /cooks/<id>/chart`.
- **Proven by** `journeys/cook-history.mjs` (list, match, open, detail with no Stop cook). It does not drive the filter, **Load more**, Cuts or the chart; those steps are recipes. PASS on dev 2026-12-07 at 154def76 (`dist/.verify/20261207T014805Z-17005`); the same run drove the filter (the exact `api-calls.log` line), **Load more** (20 → 40 rows) and not-found with **Back to cooks** as a one-off recipe.
- **Fails when** a completed Cook shows **Stop cook** (`cook-detail-page.tsx`): it fails at the read-only check. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Names are not unique: several Cooks can share one. Match on the id in the URL, not only the name.
- Times render in the browser's time zone (the machine's); compare with the API's ISO times, not by string.
- A Cook with no Readings also has `data-state="loaded"`, with the text `No readings yet` and no `.chart-frame`. Other states: `loading`, `not-available` (`Chart not available`), `error` (a Retry button).
- The page waits for `GET /devices` (temperatures follow the Device's unit) and reads `Loading cook…` until it answers. Before #808, when IoT Hub hung, `GET /devices` took 10 s and the journey's 5 s wait for the heading failed (dev 2026-12-07 at 01:49 UTC, `dist/.verify/20261207T014805Z-17005`). Since #808 the API gives its twin reads 3 s together and answers, with the connection of each Device it could not read `unknown`. Time `verify.sh api GET /devices` before calling it an app failure.
- A Cook whose Device was released shows `Temperatures are not shown: …` in place of Cuts and no chart: pick a Cook on a Device the User still has. (iOS differs: it shows °F, the Cuts and the chart.)
- The list shows 20 Cooks; an older Cook needs **Load more** first.

## iOS

`ios.sh drive cook-history` opens the newest completed Cook from the Cooks tab (the app opens on it) and waits for `Status, Completed`: PASS on dev 2026-12-07 at 154def76 (`dist/.verify/20261207T014805Z-17005`). iOS wording differs from the web:

- Status is capitalised (`Completed`); Milestone states read `Pending`, `Reached` or `Acknowledged` with no time; a `Smoker ready` row is shown, and `Smoker range` only when it is set.
- With no Cuts, the Cuts section is absent rather than reading `No cuts.`; list rows have no end time.
- Filtering is the toolbar menu `cooks.filter` (Device and Status). While a filter is on, `cooks.filterSummary` reads `Showing: …` with `cooks.clearFilters`. Pull to refresh; `cooks.loadMore`.
- The chart (`chart.chart`, label `Temperature chart`, or `chart.empty` `No readings yet`) comes before the fields.
- Not found is reached only by the link `meatgeek://cook/<id>`: `This cook was not found` / `Go back to your cooks.`, with no button.
