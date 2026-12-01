# A Device provisions through DPS with a key it generates, and an Owner Claims it only with the Claim Code it publishes as a hash

**Provisioning.** A Device generates an ECDSA P-256 key and a self-signed certificate (CN = its device id) on itself; only the certificate leaves it. An individual DPS enrollment carries that certificate. The Device registers with DPS over mutual TLS, DPS creates its IoT Hub identity, and the Device connects to the hub with its client certificate. No Device holds a SAS key. DPS reaches the hub with its own managed identity, not a connection string. DPS also means the Device is never told which hub to use, and disabling the enrollment is the one place to stop a Device re-registering.

**Claim.** The Device mints a Claim Code (12 Crockford base32 symbols, 60 random bits, valid 24 hours, single use), keeps the plaintext, and reports only `claimCodeHash` (SHA-256 of `meatgeek-claim-v1:<deviceId>:<normalized code>`) in its twin's reported properties. Only the Device, authenticated as itself, can write reported properties, so a match proves the claimant had the Device in hand. `POST /devices/claim` checks the hash, the claim generation and the expiry, then patches the twin's desired `claimConsumedCodeHash` and `claimClaimantHash` under `If-Match`. That conditional patch is what makes a Claim Code single-use when two people race. Only then does it create the device document with `claimedAt`. The API never stores the code. Every refusal is the same `403 CLAIM_REFUSED`, so the answer does not reveal which check failed. Claiming is the only way to own a Device: there is no `POST /devices`.

**Release.** `DELETE /devices/{id}` (Owner only; `409 COOK_ACTIVE` while a Cook is Active) bumps desired `claimGeneration`, clears the claimant and deletes the document. The consumed hash stays, so the old code can never Claim again, and the Device mints a new one.

**Revoke.** `apps/data-pusher/deploy/revoke-device.sh` disables the Device's DPS enrollment and its hub identity, so the hub refuses it. It leaves ownership alone; re-enrolling a revoked Device needs `REINSTATE=1`.

**Readings across owners.** An Owner sees a Device's Readings only from their `claimedAt` onward: the temperature and chart routes bound their queries by it, inside the query. Readings from before the Claim, or from a previous Owner, never reach them.

## Considered Options

- **Symmetric-key enrollment (group or individual).** The Device key would be made off the Device and copied to it, a secret in transit; a leaked group key compromises every Device.
- **X.509 CA group enrollment.** Needs a CA private key held somewhere, for no benefit until there is a fleet.
- **First come, first served `POST /devices`.** Anyone who knew a device id could take the Device.

## Consequences

- The hash rules are shared by the API and the Device through `libs/api-interfaces/test-vectors/claim-code.json`. Change both with the file.
- The Claim Code, its hash and the claimant hash never appear in a log, an error body or a span.

History: HAR-130 to HAR-136, HAR-142, HAR-145.
