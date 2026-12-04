# Devices

The Devices page (`/`) lists the User's Devices with their connection state, and lets the
User rename a Device, start a Cook on it, or release it.

## Sub-features

- `devices-list` shows each Device's name, id, location and connection (`device-connection`, e.g. `Connected · last heard 12 s ago`). Since #722, `GET /devices` also carries each Device's `liveness` (`state` Live, Online or Offline, and the latest Reading's time); the web rows do not show it yet (#297 moves the row to it). Until then, check `liveness` through `api('GET', '/devices')`, not the row.
- `devices-empty` shows `You have no devices yet` and a `link "Claim a device"` when the User has none.
- `devices-rename` renames a Device in place.
- `devices-release` releases a Device after a confirm step; it leaves the list.

## How to get to it (user POV)

- Landing on the app after sign-in.
- The **Devices** link in `navigation "Main"`.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes.
- Rename and release: the Verification Device (`scripts/device.sh`) is claimed by this User with no Active Cook (features/README.md). Never the owner's Pi.

- **List.** After sign-in, `page.getByRole('row').filter({ hasText: <name> })` contains the Device id; `getByTestId('device-connection')` in that row reads `Connected · …` or `Offline · …`. Compare with `api('GET', '/devices')` (`connection.state`).
- **Connection follows the Device.** With the Verification Device: run `simdevice --count 5 --interval 2s`; reload; its row reads `Connected · last heard … ago`.
- **Rename.** In the Device's row choose `button "Rename"`; in `form "Rename <name>"` fill `textbox "New name"` and choose `button "Save"`. The row shows the new name; `api('GET', '/devices/<id>')` returns it. Rename it back the same way.
- **Release.** Choose `button "Release"` in the row; `group "Confirm release of <name>"` says `You'll need a new code from the device`; choose `button "Yes, release"`. The row is gone and `api('GET', '/devices')` no longer lists it. Re-claim it (claim-device.md) to leave the baseline as found.
- **Proof.** Shots before and after each change, plus the `api` read-back in `steps.log`.
- **Proven by** `journeys/rename-release.mjs` (rename and back, each read back; release through the confirm step, row gone, `GET /devices` no longer lists it). It then claims the Device back through the API (a new claim code from its twin), also when a step failed after the release, so the baseline is left as found.

## Gotchas

- The owner's real Pi `meatgeek-proto-1` is in this list. Read it, never rename, release or start a Cook on it.
- `Connected` comes from IoT Hub's last activity, which lags a few seconds behind a Reading.
- Release while the Device has an Active Cook is refused or stops the Cook first; stop the Cook in the journey before releasing.
- After a release the Device makes a new claim code; the old one no longer works.
