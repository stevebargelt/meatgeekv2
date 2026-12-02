# Proofs

A proof is a script that proves an owner check on dev by breaking something on purpose, watching for what should
happen, and putting it back. An owner check that is only commands (change a setting, send traffic, wait for an alert,
restore) is a proof, not a list of steps for the owner: the owner's whole part is clicking **Approve**.

| Check | Script | What it proves |
|---|---|---|
| 433.11 | `tools/proofs/api-success.sh` | The `meatgeek-v2-dev-api-success` alert fires when `/api/devices` answers 5xx, and resolves when it recovers |
| 433.16 | `tools/proofs/rum-output-key.sh` | The Terraform output `browser_rum_connection_string` (read from dev state) carries the `InstrumentationKey` of `meatgeek-v2-dev-web-rum` itself. Read-only: nothing to put back |

## Running one

- **Actions → Proof → Run workflow**, pick the check. The job waits in the `dev-proof` environment; open the run and
  **Review deployments → Approve**. It signs in as the dev proof identity
  ([ADR 0023](../adr/0023-proofs-run-as-an-owner-approved-identity-with-two-roles.md)), runs the script, and posts its
  `PASS`/`FAIL` line and the log's tail on the Owner checks issue. On `PASS` it marks the check done there; on `FAIL` it
  only comments. A proof runs for up to two hours, longer than an OIDC sign-in lasts, so the job signs in again every
  4 minutes (`tools/proofs/oidc-login.sh`). The proof's traffic reaches the API only once the identity's appId
  (`DEV_PROOF_CLIENT_ID`) is in `functions_auth_allowed_client_app_ids` in `apps/infrastructure/environments/dev.tfvars`
  and dev is applied; until then the preflight stops at "could not get a token" or a `401`.
- Locally, signed in as the owner (`az login`, on the dev subscription): `tools/proofs/api-success.sh --dry-run` runs
  the preflight only and changes nothing. Without `--dry-run` it runs the whole proof (about an hour). Ctrl-C restores
  dev before it exits. `--restore` only puts dev back (the dev Cosmos account's endpoint, stop, start, wait until
  healthy), for after a run that was killed before its own restore finished.
- A proof that only reads, like 433.16, changes nothing, registers no restore and so leaves nothing for **Put dev
  back**; its `--restore` says so and exits. 433.16 reads dev state, so it needs the proof identity's Storage Blob
  Data Reader on `tfstate-dev` (ADR 0023); locally the owner's own state access is enough.

## The rule: a proof restores what it changes

- Register the restore with `proof_on_restore` **before** the first change. `lib.sh` runs it exactly once: when the
  proof calls `proof_restore_now`, or on any exit before that (a failed command under `set -e`, `proof_fail`, Ctrl-C,
  or the signals of a cancelled run). A second signal while the restore runs does not stop it.
- A cancelled or timed-out workflow run kills the proof seconds after its signal, too soon for a restore that waits
  for dev to be healthy. So `lib.sh` keeps `PROOF_PENDING_FILE` from `proof_on_restore` until the restore succeeds, and
  when it is still there the workflow's **Put dev back** step runs the script with `--restore`.
- The restore runs with errexit off: it tries every step, checks each one, and returns non-zero if any failed. A failed
  restore turns the result into `FAIL` and logs the command that puts dev back by hand.
- A restore waits until dev is healthy, not until a command returned. For 433.11 that is: the setting read back, the
  app stopped and started (a restart left an old instance on the broken endpoint), five `200`s in a row from
  `/api/devices`, and 3 minutes in which App Insights shows no 5xx and no `ENOTFOUND` from any `cloud_RoleInstance`.

## Adding one

1. `tools/proofs/<name>.sh`, under `set -euo pipefail`, sourcing `lib.sh`:
   - `proof_begin <check id> "<title>"`, then a read-only preflight: every value it derives goes through
     `proof_require <label> <value> <regex>` (non-empty, one value, the expected shape), and it stops with
     `proof_fail` when dev is not healthy or what it needs does not exist. Give it `--dry-run`, which stops after the
     preflight.
   - Every external call through `proof_call <seconds> <command>`, and every `curl` with `-sS --max-time`, so a hang
     prints "timed out" and a connection failure prints its reason.
   - Waits through `proof_wait_until <seconds> <interval> <what> <function>`; read state from Azure (alert state,
     logs), never from an email.
   - End with `proof_pass "<the times and values that show it>"`; `lib.sh` prints the one `PASS`/`FAIL` line.
   - A `--restore` mode that puts dev back without the proof's earlier state, for the workflow's **Put dev back** step.
2. Tests in `tools/proofs/proofs.test.sh`, against the fake `az` and `curl` and the fake clock (`PROOF_FAKE_CLOCK`):
   the dry run changes nothing, a failure midway still restores, a bad preflight value stops before any change, and
   `--restore` puts dev back on its own.
3. A `case` line in `.github/workflows/proof.yml`'s **Pick the proof script** step and an option for its `check` input.
4. If the break needs a resource type the proof identity cannot change, that is a new role: a change to
   `DEV_PROOF_ROLES` in `bootstrap.sh`, its test, and ADR 0023. A role on another scope gets its own variable and
   grant beside them, like `DEV_PROOF_STATE_ROLE` (Storage Blob Data Reader on the `tfstate-dev` container, for a
   proof that reads dev state).
