# Devices

The Devices page (`/`) lists the User's Devices with their connection state, and lets the
User rename a Device, start a Cook on it, or release it.

## Sub-features

- `devices-list` a table with Name, ID, Model, Location, Status and Cook columns. Status (`device-connection`) reads `Live|Online|Offline · last Reading <age> ago`, `… · no Readings yet`, or `Status unknown`, from `GET /devices`' `liveness` (#744). Live: the latest Reading is no older than 3 reading intervals; Online and Offline then follow IoT Hub's connected flag. The Cook column is `link "Cooking: <name>"` or `button "Start cook"` (start-stop-cook.md).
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

- **List.** After sign-in, `page.getByRole('row').filter({ hasText: <name> })` contains the Device id; `getByTestId('device-connection')` in that row reads `Live · …`, `Online · …`, `Offline · …` or `Status unknown`. Compare with `api('GET', '/devices')` (`liveness.state`).
- **Connection follows the Device.** With the Verification Device: run `simdevice --count 5 --interval 2s`; reload; its row reads `Live · last Reading … ago`.
- **Rename.** In the Device's row choose `button "Rename"`; in `form "Rename <name>"` fill `textbox "New name"` and choose `button "Save"`. The row shows the new name; `api('GET', '/devices/<id>')` returns it. Rename it back the same way.
- **Release.** Choose `button "Release"` in the row; `group "Confirm release of <name>"` says `You'll need a new code from the device`; choose `button "Yes, release"`. The row is gone and `api('GET', '/devices')` no longer lists it. Re-claim it (claim-device.md) to leave the baseline as found.
- **Proof.** Shots before and after each change, plus the `api` read-back in `steps.log`.
- **Proven by** `journeys/rename-release.mjs` (the Status cell's wording, and that it agrees with `GET /devices`' `liveness`; rename and back, each read back; release through the confirm step, row gone, `GET /devices` no longer lists it). It then claims the Device back through the API (a new claim code from its twin), also when a step failed after the release, so the baseline is left as found.
- **Fails when** the Status cell's words change (`connection.ts` made to say `Connected` for every state): it fails at the Status check, before it renames or releases anything. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- The owner's real Pi `meatgeek-proto-1` is in this list. Read it, never rename, release or start a Cook on it.
- The Status age is the latest Reading's own timestamp, not IoT Hub's last activity. Nothing on the page polls: reload to see a change.
- Release while the Device has an Active Cook is refused (409 `COOK_ACTIVE`: `Stop the active cook on this device before releasing it.`); stop the Cook first.
- After a release the Device makes a new claim code; the old one no longer works.
