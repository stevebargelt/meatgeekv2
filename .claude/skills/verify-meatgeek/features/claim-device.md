# Claim a Device

A User adds a Device to their account by its Device ID and the claim code the Device shows;
a wrong code is refused with a message and nothing is claimed.

## Sub-features

- `claim-form` the Claim page's form: Device ID, Claim code (upper-cased and grouped `XXXX-XXXX-XXXX` as typed; spaces and hyphens dropped), Name, Location (optional). Checked inline before anything is sent: `Device ID must be 1-128 characters: letters, digits, and . _ : -`, `Claim code is required.`, `Name is required.`, `Name must be at most 100 characters.`, `Location must be at most 200 characters.` (text next to the field, not an alert). Only emptiness is checked for the code: a code that is not 12 symbols goes to the API, whose 400 message (`claimCode must be the 12-symbol code the device shows …`) the alert shows instead of the refusal text.
- `claim-prefill` `/devices/claim?deviceId=<id>` fills the Device ID.
- `claim-wrong-code` a wrong code shows `That code doesn't match this device, or it has expired or been used. Run the setup command on the device again to get a fresh code.` in an alert. Every 403 shows this text: expired, used, unenrolled and another User's Device included.
- `claim-ok` a right code claims the Device, returns to Devices, and lists it.

## How to get to it (user POV)

- `link "Claim a device"` on the Devices page (always shown).
- `/devices/claim`, or `/devices/claim?deviceId=<id>`: the URL `onboard-pi.sh` prints when it enrols a Pi (`Claim it at: …`). There is no QR code.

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
  first (devices.md) and run `simdevice --twin --count 0` for a fresh code. PASS on dev
  2026-12-07 at 154def76 (`dist/.verify/20261207T014805Z-17005`). The same run drove the link entry, the empty
  submit (three inline messages, no POST), code grouping (`abcd efgh-jk` → `ABCD-EFGH-JK`) and
  a 10-symbol code (the API's 400 message in the alert) as a one-off recipe.
- **Fails when** the wrong-code refusal loses its text (`claim-device-page.tsx`): it fails at the alert check. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- The claim code is a secret: it is in the form field while typing. Never shoot or snapshot between typing it and submitting.
- `simdevice claim-code` reports what the Device last read from its twin, so run `simdevice --twin --count 0` first. Without that, after a release it still says `claimed`, and after a claim it still says `unclaimed` with the spent code. It exits 3 only when the Device has never read its twin.
- Claim codes last 24 h. `expiresAt` and `claimCode` are present only while `state` is `unclaimed`; an expired code reports `state: "expired"` with neither field. A new code is minted when simdevice starts (`--twin --count 0` does it).
- A Device claimed by another User gets the same 403 text as a wrong code; the UI cannot tell the two apart. Other answers: 409 `You already have a device with that name.`; 503 `DEVICE_TWIN_UPDATE_FAILED` (#1049): `MeatGeek could not reach the device to finish claiming it. Retry.` with `button "Retry"` in the form, which resends the same claim. Seen on dev 2026-12-27 with the 503 answered by `page.route` (`dist/.verify/20261227T091946Z-19045`).
- On a fresh agent kit the Device has never read its twin, so `simdevice claim-code` exits 3 (`no claim file yet`) and `journeys/claim-device.mjs` fails before it opens the page: run `simdevice --twin --count 0` first. Seen on dev 2026-12-27.
- A 400 (malformed code) or 500 shows the API's own message in the alert, not the refusal text. A wrong but well-formed code, such as `0000-0000-0000`, gets the 403 refusal.
- An inline message is its field's accessible description, not part of its name (#816, for #814), so `getByRole('textbox', { name: 'Name', exact: true })` finds the field after a failed submit, and `toHaveAccessibleDescription('Name is required.')` checks the message. Seen on dev on 2026-12-07, on the Claim form and the Start a cook form. Before #816 the message joined the name (`NameName is required.`).

## iOS

The Devices tab's toolbar **+** (`devices.claim`, `Claim a device`) opens a sheet with the same fields and the same inline and refusal texts. Its button is **Claim** (`claim.submit`); errors are red text (`claim.problem`), not an alert. iOS clears the code after any answer, a refusal included; the web keeps a refused code in the field. There is no `?deviceId` prefill or deep link. `ios.sh drive start-stop` claims through this sheet when the Device is unclaimed, naming it `iOS acceptance smoker`; no iOS drive covers a wrong code.
