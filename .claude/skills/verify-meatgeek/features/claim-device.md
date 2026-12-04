# Claim a Device

A User adds a Device to their account by its Device ID and the claim code the Device shows;
a wrong code is refused with a message and nothing is claimed.

## Sub-features

- `claim-form` the Claim page's form: Device ID, Claim code (upper-cased and grouped `XXXX-XXXX-XXXX` as typed), Name, Location (optional). Empty or too-long fields are refused inline before anything is sent.
- `claim-prefill` `/devices/claim?deviceId=<id>` fills the Device ID.
- `claim-wrong-code` a wrong code shows `That code doesn't match this device, or it has expired or been used. Run the setup command on the device again to get a fresh code.` in an alert. Every 403 shows this text: expired, used, unenrolled and another User's Device included.
- `claim-ok` a right code claims the Device, returns to Devices, and lists it.

## How to get to it (user POV)

- `link "Claim a device"` on the Devices page (always shown).
- `/devices/claim`, or `/devices/claim?deviceId=<id>` (what a Device's QR code opens).

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes.
- The Verification Device is enrolled and **not** claimed by anyone (`simdevice --twin --count 0`, then `simdevice claim-code` reports a code). If it is claimed, release it first (devices.md) or report `precondition unmet: meatgeek-dev-verify is claimed`.

- **Open.** `page.goto('/devices/claim?deviceId=meatgeek-dev-verify')`. `form "Claim a device"` has `textbox "Device ID"` = `meatgeek-dev-verify`.
- **Wrong code.** Fill `Claim code` with `0000-0000-0000`, `Name` (exact) with `Verify smoker`, choose `button "Claim device"`. `alert` contains `That code doesn't match this device`; `api('GET', '/devices')` does not list it.
- **Right code.** Read the code with `simdevice claim-code --state-dir …` inside the journey (child_process, never logged); type it with `pressSequentially` (spaces and lower case are accepted); choose `button "Claim device"`. URL returns to `/`; the row `Verify smoker` contains `meatgeek-dev-verify`.
- **Read-back.** `api('GET', '/devices')` lists `meatgeek-dev-verify` with name `Verify smoker`.
- **Proof.** Shots of the error and of the claimed row; the claim code never appears in `steps.log`, a shot or an ARIA file (type it after the `wrong-code` shot, and shoot after submit).

- **Proven by** `journeys/claim-device.mjs` (wrong code, right code, read-back). It
  claims the Verification Device as `Verify smoker`; to run it again, release the Device
  first (devices.md) and run `simdevice --twin --count 0` for a fresh code.
- **Fails when** the wrong-code refusal loses its text (`claim-device-page.tsx`): it fails at the alert check. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- The claim code is a secret: it is in the form field while typing. Never shoot or snapshot between typing it and submitting.
- The Device must have read its twin since its last release, or it has no current code (`simdevice claim-code` exits 3: no claim yet). Run `simdevice --twin --count 0` first.
- Claim codes expire (`expiresAt` in `claim-code`'s JSON); read a fresh one per run.
- A Device claimed by another User gets the same 403 text as a wrong code; the UI cannot tell the two apart. Other answers: 409 `You already have a device with that name.`, 503 `The device service is busy — try again.`
