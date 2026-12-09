# Shape test for azurerm_cosmosdb_sql_container.temperatures_shared's indexing
# policy.
#
# The temperature queries (apps/api/src/shared/cosmos/temperatures-repository.ts)
# ORDER BY c.deviceId, then c.SystemProperties["iothub-enqueuedtime"]. Cosmos
# refuses a two-property ORDER BY that no composite index serves, so without the
# (/deviceId, enqueued time) composite index the history and current-reading
# queries fail. One ascending/ascending index serves both the ASC and the DESC
# order. This run fails if that index is removed or its paths change.
#
# Mock provider, `command = plan` only.
#
# Run:  terraform -chdir=apps/infrastructure/modules/cosmos-db test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}

variables {
  resource_prefix     = "meatgeek-v2-dev"
  environment         = "dev"
  cosmos_account_name = "mgv2-dev-f640e19ae7ab"
  resource_group_name = "meatgeek-v2-dev-rg"
  location            = "westus2"
  shared_throughput   = 400
}

run "temperatures_has_the_device_then_enqueued_time_composite_index" {
  command = plan

  assert {
    condition = contains(
      [
        for composite in azurerm_cosmosdb_sql_container.temperatures_shared.indexing_policy[0].composite_index :
        [for index in composite.index : { path = index.path, order = index.order }]
      ],
      [
        { path = "/deviceId", order = "ascending" },
        { path = "/SystemProperties/\"iothub-enqueuedtime\"", order = "ascending" },
      ]
    )
    error_message = "temperatures must have the (/deviceId ascending, /SystemProperties/\"iothub-enqueuedtime\" ascending) composite index: the temperature queries ORDER BY both, and Cosmos refuses that ORDER BY without it."
  }
}
