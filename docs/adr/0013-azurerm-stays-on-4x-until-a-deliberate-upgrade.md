# azurerm stays on `~> 4.0`, with the committed lock enforced, until a deliberate v5 upgrade

Every Terraform root and module that uses azurerm declares `version = "~> 4.0"`, and each has a committed `.terraform.lock.hcl`. Every `terraform init` in CI and in the dev apply runs with `-lockfile=readonly` and never `-upgrade`, so a provider change reaches the stack only as a reviewed change to a lock file.

A module without a constraint resolves the newest azurerm. When v5 was released, its breaking `azurerm_eventhub` schema failed every `terraform test` run in CI with nothing in this repository changed. v5 changes other schemas too, and it makes some arguments ForceNew that are not in 4.x, which changes what replaces what. So the upgrade is one deliberate change, not something that arrives with a release.

## Consequences

- Workarounds for 4.x behaviour are marked to revisit at v5. The main one: in 4.x `azurerm_eventhub.namespace_id` is not ForceNew, so the Event Hub carries a `replace_triggered_by` on the namespace's `.id` ([0014](0014-replacement-triggers-name-the-parents-id.md)), and `tf-static-checks.sh` lists such arguments in `NON_FORCENEW_ID_ARGS`.
- The azapi provider is pinned the same way (`~> 2.0`).

History: MG-39, #227.
