# Devices

The Devices page (`/`) lists the User's Devices with their connection state, and lets the
User rename a Device, start a Cook on it, or release it.

## Sub-features

- `devices-list` a table with Name, ID, Model, Location, Status and Cook columns. Status (`device-connection`) reads `Live|Online|Offline · last Reading <age> ago`, `Online|Offline · no Readings yet`, `Status unknown`, or `Status unknown · last Reading <age> ago`, from `GET /devices`' `liveness` (#744). Live: the latest Reading is no older than 3 reading intervals; Online and Offline then follow IoT Hub's connected flag. `Status unknown` (no `liveness.state`) means the API could not ask IoT Hub, or could not read the Readings. Seen on dev 2026-12-07 01:40–02:00 UTC, while IoT Hub calls timed out and `GET /devices` took 10 s. The Cook column is `link "Cooking: <name>"` or `button "Start cook"` (start-stop-cook.md).
- `devices-empty` shows `You have no devices yet. Claim one with the code your device shows.` The `link "Claim a device"` is on the page whether or not the User has Devices.
- `devices-rename` renames a Device in place.
- `devices-release` releases a Device after a confirm step; it leaves the list.

## How to get to it (user POV)

- Landing on the app after sign-in.
- The **Devices** link in `navigation "Main"`.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes.
- Rename and release: the Verification Device (`scripts/device.sh`) is claimed by this User with no Active Cook (features/README.md). Never the owner's Pi.

- **List.** After sign-in, `page.getByRole('row').filter({ hasText: <name> })` contains the Device id; `getByTestId('device-connection')` in that row reads `Live · …`, `Online · …`, `Offline · …` or `Status unknown` (alone or `· last Reading … ago`). Compare with `api('GET', '/devices')` (`liveness.state`).
- **Connection follows the Device.** With the Verification Device: run `simdevice --count 5 --interval 2s`; reload; its row reads `Live · last Reading … ago`.
- **Rename.** In the Device's row choose `button "Rename"`; in `form "Rename <name>"` fill `textbox "New name"` and choose `button "Save"`. The row shows the new name; `api('GET', '/devices/<id>')` returns it. Rename it back the same way.
- **Release.** Choose `button "Release"` in the row; `group "Confirm release of <name>"` says `You'll need a new code from the device`; choose `button "Yes, release"`. The row is gone and `api('GET', '/devices')` no longer lists it. Re-claim it (claim-device.md) to leave the baseline as found.
- **Proof.** Shots before and after each change, plus the `api` read-back in `steps.log`.
- **Proven by** `journeys/rename-release.mjs` (the Status cell's wording, and that it agrees with `GET /devices`' `liveness`; rename and back, each read back; release through the confirm step, row gone, `GET /devices` no longer lists it). It then claims the Device back through the API (a new claim code from its twin), also when a step failed after the release, so the baseline is left as found. PASS on dev 2026-12-07 at 154def76 (`dist/.verify/20261207T014805Z-17005`), with the Status cell reading `Status unknown · last Reading 42 min 50 s ago` during the IoT Hub hang.
- **Fails when** the Status cell's words change (`connection.ts` made to say `Connected` for every state): it fails at the Status check, before it renames or releases anything. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- The owner's real Pi `meatgeek-proto-1` is in this list. Read it, never rename, release or start a Cook on it.
- The Status age is the latest Reading's own timestamp, not IoT Hub's last activity, and counts only Readings since the Device was last claimed. Right after a re-claim the row reads `… · no Readings yet`. Nothing on the page polls: reload to see a change.
- Release while the Device has an Active Cook is refused (409 `COOK_ACTIVE`). The page shows its own text, `Stop the active cook on this device before releasing it.`, not the API's message, so `api-calls.log` has only the 409.
- Other refusals the row shows: `Name is required.` / `Name must be at most 100 characters.` (inline, nothing sent), a rename's 409 `DEVICE_CONFLICT` as MeatGeek's own `You already have a device with that name.` (not the API's message), 404 `Device <id> was not found. The list has been refreshed.` A failed call's alert ends with `Trace ID: <id>` from the answer's `X-Request-ID` header, and only without that header with `Request ID: <body requestId>` (observability.md); a `page.route` stub that sends no such header shows `Request ID`.
- `devices-release-retry` (#1049): a release that answers 503 `DEVICE_TWIN_UPDATE_FAILED` leaves the Device in the list with the alert `MeatGeek could not reach the device, so it is still yours. Retry to release it.` and `button "Retry"` (`Retrying…`), which resends the DELETE with no confirm step. A rename never answers 503: a twin failure on rename is only logged. Seen on dev 2026-12-27 with the 409 and 503 answered by `page.route` (dev cannot fail a twin on demand), `dist/.verify/20261227T091946Z-19045`.

## iOS

The Devices tab (`tab.devices`; the app opens on Cooks) is a list, not a table. A row shows the name, `model · location`, the same Status text as the web (`device.connection.<id>`) and, during a Cook, a `Cooking: <name>` button. Start cook is a leading swipe. Rename and Release are a trailing swipe (`device.rename.<id>`, `device.release.<id>`), also in the context menu and on the Device screen. Rename opens the sheet `Rename device` (`rename.name`, `rename.save`). Release asks `Release <name>?` (`release.confirm`); a refusal is the alert `Could not release <name>`. Pull to refresh reads the list again. The Device screen also has the iOS-only **Temperature unit** picker (#547). No `ios.sh drive` covers rename, release or the unit picker; the stubbed `MeatGeekUITests.testDevicesClaimRenameRelease` does.

- After a release the Device makes a new claim code; the old one no longer works.
