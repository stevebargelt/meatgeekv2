# The API runs on Flex Consumption (FC1) in West US 2, in dev and in prod

The Function App runs on one hosting model in every environment: a Flex Consumption plan (`azurerm_service_plan` with SKU `FC1`), Node 24, in West US 2. Dev scales to zero (`always_ready = 0`); prod keeps one instance warm (`always_ready = 1`). The deployment package is a zip in a blob container on the Functions storage account, read by the app's system-assigned identity, so the account keeps shared-key access off.

The inherited split (Consumption `Y1` in dev, Elastic Premium `EP1` in prod) could not work with shared keys disabled: `Y1` keeps its content on an Azure Files share that needs the account key, and nothing required `EP1`'s cost. Flex Consumption has no content share, so the hosting model and the key-free storage posture stop conflicting ([0005](0005-data-service-keys-in-state-are-inert.md)).

## Considered Options

- **Re-enable shared keys so `Y1` works.** Rejected: it puts a live storage credential in Terraform state.
- **Keep `Y1` in dev and `EP1` in prod.** Rejected: there is no fix for `Y1` without shared keys, and `EP1` had no requirement behind it.

## Consequences

- Flex Consumption is offered in few regions, and `location` feeds every module, so the region applies to the whole stack, not only the Function App. Changing it replaces the Cosmos account and the IoT Hub and loses their data. Nothing in the Terraform prevents that; on the CI apply the destroy guard blocks it ([0018](0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md)).
- A Flex site declares its runtime in `functionAppConfig`; `FUNCTIONS_WORKER_RUNTIME` and the `WEBSITE_CONTENT*` settings are refused.
- The storage account and its deployment container are created over the ARM control plane by azapi, so the first apply needs no storage data-plane grant ([0004](0004-azapi-is-the-only-writer-of-the-function-app.md)).

History: MG-24.
