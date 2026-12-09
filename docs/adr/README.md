# Architecture decisions

One file per decision, numbered in the order recorded. The format is in the domain-modeling skill: a title that states the decision, one to three paragraphs on why, and optional Considered Options and Consequences.

| ADR                                                                             | Decision                                                                                                                      |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-readings-are-short-lived-charts-are-permanent.md)                   | Readings are short-lived; a Cook's chart is permanent                                                                         |
| [0002](0002-device-board-keeps-the-mcp3008-divider-probe-grounded.md)           | The Device board keeps the MCP3008 divider, with the Probe on the grounded side                                               |
| [0003](0003-functions-run-on-flex-consumption-in-west-us-2.md)                  | The API runs on Flex Consumption (FC1) in West US 2, in dev and in prod                                                       |
| [0004](0004-azapi-is-the-only-writer-of-the-function-app.md)                    | azapi is the only writer of the Function App site and its storage; host storage uses the managed identity                     |
| [0005](0005-data-service-keys-in-state-are-inert.md)                            | Data-service keys stay in Terraform state but cannot authenticate; IoT Hub and the browser RUM resource are the exceptions    |
| [0006](0006-every-container-shares-one-database-offer.md)                       | Every Cosmos container shares one manual database offer, sized per environment                                                |
| [0007](0007-readings-are-partitioned-by-the-authenticated-device.md)            | A Reading is partitioned by the Device IoT Hub authenticated, never by the payload                                            |
| [0008](0008-a-user-is-the-entra-tenant-and-object-id.md)                        | A User is `<tid>:<oid>` from the Easy Auth principal; Cosmos only through one managed-identity adapter                        |
| [0009](0009-the-active-cook-reaches-the-device-through-its-twin.md)             | The Active Cook reaches the Device through its IoT Hub device twin                                                            |
| [0010](0010-live-readings-go-to-the-owner-not-device-groups.md)                 | Live Readings and Cook events go to the Owner's user id through SignalR Serverless                                            |
| [0011](0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md) | A Device provisions through DPS with its own key; an Owner Claims it only with its Claim Code                                 |
| [0012](0012-starting-a-cook-is-retry-safe.md)                                   | Starting a Cook is retry-safe: a client-supplied id plus a Device lock in one batch                                           |
| [0013](0013-azurerm-stays-on-4x-until-a-deliberate-upgrade.md)                  | azurerm stays on `~> 4.0`, with the committed lock enforced, until a deliberate v5 upgrade                                    |
| [0014](0014-replacement-triggers-name-the-parents-id.md)                        | A resource replaced with its parent triggers on the parent's `.id`, never the bare resource                                   |
| [0015](0015-ci-applies-dev-infrastructure-after-merge.md)                       | CI applies dev infrastructure after a green merge; pull requests hold no Azure identity                                       |
| [0016](0016-one-azure-identity-per-github-environment.md)                       | Each Azure identity federates its own GitHub Environment                                                                      |
| [0017](0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md)         | The dev apply identity is bounded by its resource group                                                                       |
| [0018](0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md)            | Destroys, replaces and forgets need an exact set of reviewed change tokens                                                    |
| [0019](0019-lists-page-by-continuation-token.md)                                | Lists and Reading history page by continuation token, with no offset and no total                                             |
| [0020](0020-one-apns-broadcast-channel-per-cook.md)                             | Lock-screen Activities update through one APNs broadcast channel per Cook                                                     |
| [0021](0021-chart-rollups-are-folded-at-least-once.md)                          | Chart rollups are folded at least once, and double counts are accepted                                                        |
| [0022](0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md)        | Device telemetry goes through a collector on the Pi, signed in to Azure Monitor with its own RSA certificate on one Entra app |
| [0023](0023-proofs-run-as-an-owner-approved-identity-with-two-roles.md)         | Superseded 2026-12-03: proofs ran as an owner-approved dev identity with Website Contributor and Monitoring Reader            |
