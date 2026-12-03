# Proofs run as an owner-approved dev identity with Website Contributor and Monitoring Reader

An owner check that is only commands (break a setting, send traffic, wait for an alert, put it back) is a proof script in `tools/proofs/`, run by the Proof workflow (`proof.yml`) in the `dev-proof` GitHub Environment. Hand runs were fragile: on 2026-12-02 the owner's run of 433.11 sent no traffic (an empty host, so every `curl` failed instantly) and its restore left a Function App instance on the broken Cosmos endpoint until the app was stopped and started.

The job signs in as its own identity, `meatgeek-v2-github-dev-proof` (`DEV_PROOF_CLIENT_ID`), federated on `<prefix>:environment:dev-proof` only ([0016](0016-one-azure-identity-per-github-environment.md)). `dev-proof` has a required reviewer and a main-only branch policy, both created and read back by `bootstrap.sh`, so nothing changes on dev until the owner clicks **Approve**. The identity holds two stock roles, both on `meatgeek-v2-dev-rg` only:

- **Website Contributor**: change a Function App setting, stop and start the app. Besides `Microsoft.Web/sites/*` the stock role also writes App Insights components (`Microsoft.Insights/components/*`), classic alert rules, web certificates and ARM deployments, and joins App Service plans. That is wider than a proof needs, but narrower than any other stock role that can change app settings; a custom role would be a second thing for bootstrap to keep in step with Azure. It cannot touch Cosmos, IoT Hub, storage or the scheduled query rules.
- **Monitoring Reader**: read alert state, scheduled query rules, metrics and App Insights logs (`*/read` plus log search). It reads, among the rest, the Cosmos account's endpoint, which the preflight checks the setting against; it cannot list keys.

A third grant came with the first proof about a Terraform output (433.16, #682: `browser_rum_connection_string` carries the browser RUM resource's own key):

- **Storage Blob Data Reader** on the `tfstate-dev` container of the state account only, the role the app-deploy identity already holds there. `terraform output` reads the state blob, and no role on `meatgeek-v2-dev-rg` reaches the separate `meatgeek-v2-tfstate-rg`. Reader, never Contributor: a proof never writes state. The cost: dev state holds the IoT Hub's shared-access keys, which still authenticate ([0005](0005-data-service-keys-in-state-are-inert.md)), so a proof run can read them. Every run is still the owner's click on **Approve**, and the proof that reads state downloads it to a private temporary file, reads one output and deletes it.

A fourth came with the first proof that needs a Cook with Readings (433.12, #683: the lock-screen-activity-updates alert fires when Apple refuses every Live Activity update):

- **Device Provisioning Service Data Contributor** on `meatgeek-v2-dev-rg`, the role the app-deploy identity holds on the DPS for the acceptance job's simulated Device. A proof runs on a fresh runner, so its simulated Device (`proof-sim-1`) makes a new key each run, the way a Pi does, and its certificate must be enrolled in DPS (`enrol-device.sh --auth-type login`) before it can send Readings. Data plane only: it reads and writes enrollments, and cannot change the DPS resource, list its keys, or touch IoT Hub. The cost: a proof run could enrol or disable any Device's enrollment in dev. Every run is still the owner's click on **Approve**, and the proof only touches `proof-sim-1`'s.

Not Contributor: a proof changes settings of resources that exist and never creates, deletes or re-keys one, so Contributor would add every write and delete in the group (Cosmos, IoT Hub, storage) that no proof needs. Not the apply identity ([0017](0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md)): that one holds a conditioned RBAC administrator grant and runs unattended. It has no secret and no Microsoft Graph permission. Its traffic reaches the API once its appId is in the dev Easy Auth allow-list (`functions_auth_allowed_client_app_ids`), like the acceptance peer's; bootstrap prints the line to add. Whether Monitoring Reader on the group lets it list the rule's alerts through the subscription-level Alerts Management API is not yet shown, so the preflight reads that list once: a role that cannot see it stops the proof before anything changes.

## Consequences

- A proof whose break needs another resource type (an IoT Hub route, a Cosmos setting) needs a new decision here and a new role in `DEV_PROOF_ROLES`; the bootstrap test pins them, and the state read (`DEV_PROOF_STATE_ROLE`) beside them.
- Every proof restores what it changes, on any exit (docs/development/proofs.md). A restore that fails turns the result into FAIL and prints the command to put it back by hand.
- Owner checks that need the owner's eyes or hands (phone, browser, device) are not proofs.

History: #660; the state read, #682; the DPS enrollments, #683.
