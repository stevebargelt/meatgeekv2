# Cook history

The Cooks page lists the signed-in User's Cooks, newest first, filterable by Device and
status; a Cook's own page shows its details, Cuts and temperature chart.

## Sub-features

- `history-list` lists the User's Cooks with name, Device, start, end and status.
- `history-filter` narrows the list by Device and by status (All, Active, Completed). Cancelled Cooks appear only under All.
- `history-more` loads older Cooks with **Load more**.
- `history-detail` opens a finished Cook: Status `completed`, Device, Started, Ended, Smoker target and range, Notes (an empty field reads `—`), Cuts with their Milestones' states (`Pending`, `Reached <time>`, `Acknowledged <time>`), and `region "Temperature chart"`. Read-only: no **Stop cook**, **Change cuts**, **Acknowledge** or Alarms.
- `history-not-found` an unknown id shows `heading "This cook was not found"` and `link "Back to cooks"`.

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
- **Filter.** Set `combobox "Status"` (inside `form "Filter cooks"`) to `Completed`. Every row's last cell reads `completed`; `api-calls.log` shows a `GET /cooks?…status=completed…`.
- **Open a finished Cook.** Choose the Cook's name link. URL ends `/cooks/<id>`; `heading "<name>"` level 1; the term `Status` has definition `completed`; `region "Cuts"`; `getByTestId('cook-chart')` has `data-state="loaded"` (and `.chart-frame[data-rows]` when the Cook has Readings); no `button "Stop cook"`.
- **Proof.** `shot('cooks-list')` after the list renders and `shot('cook-detail')` on the Cook page; `api-calls.log` shows `GET 200 /cooks/<id>`, `GET 200 /devices` and `GET 200 /cooks/<id>/chart`.
- **Proven by** `journeys/cook-history.mjs` (list, match, open, detail with no Stop cook). It does not drive the filter, **Load more**, Cuts or the chart; those steps are recipes.
- **Fails when** a completed Cook shows **Stop cook** (`cook-detail-page.tsx`): it fails at the read-only check. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Names are not unique: several Cooks can share one. Match on the id in the URL, not only the name.
- Times render in the browser's time zone (the machine's); compare with the API's ISO times, not by string.
- A Cook with no Readings also has `data-state="loaded"`, with the text `No readings yet` and no `.chart-frame`. Other states: `loading`, `not-available` (`Chart not available`), `error` (a Retry button).
- The page waits for `GET /devices` (temperatures follow the Device's unit). A Cook whose Device was released shows `Temperatures are not shown: …` in place of Cuts and no chart: pick a Cook on a Device the User still has.
- The list shows 20 Cooks; an older Cook needs **Load more** first.
