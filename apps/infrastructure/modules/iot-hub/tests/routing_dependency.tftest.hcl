# Dependency wiring of the identity-based Cosmos routing endpoint (mocked
# provider, plan only):
#   * terraform_data.cosmos_role_ready carries the role-assignment id, so the
#     endpoint (depends_on) is created after its identity holds the data-plane role.
#   * terraform_data.cosmos_target_ready carries the database and container IDS on
#     triggers_replace, so the endpoint is ordered after the target exists and
#     replaced with it. Names would survive a replacement; `input` would update the
#     handle in place and keep its id (docs/adr/0014-replacement-triggers-name-the-parents-id.md).
# These pin the wiring, not the replacement itself, which a plan-only test cannot
# observe; tf-static-checks.sh guards that.
#
# Run:  terraform -chdir=apps/infrastructure/modules/iot-hub test
# (init the module dir with `terraform init -backend=false` first).

mock_provider "azurerm" {}

variables {
  resource_prefix           = "meatgeek-v2-dev"
  global_suffix             = "abc123def456"
  resource_group_name       = "meatgeek-v2-dev-rg"
  location                  = "westus2"
  cosmos_account_endpoint   = "https://mgv2dev.documents.azure.com/"
  cosmos_database_name      = "meatgeek"
  cosmos_container_name     = "temperatures"
  cosmos_database_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlDatabases/meatgeek"
  cosmos_container_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlDatabases/meatgeek/containers/temperatures"
  cosmos_role_assignment_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meatgeek-v2-dev-rg/providers/Microsoft.DocumentDB/databaseAccounts/mgv2dev/sqlRoleAssignments/11111111-1111-1111-1111-111111111111"
}

# The Cosmos routing endpoint's role-ready handle carries the exact role-assignment
# id passed from root. Because the endpoint depends_on this handle and the handle is
# fed by the role id, the endpoint is ordered strictly after the role assignment.
run "cosmos_endpoint_gated_on_role_assignment" {
  command = plan

  assert {
    condition     = terraform_data.cosmos_role_ready.input == var.cosmos_role_assignment_id
    error_message = "cosmos_role_ready handle must carry the Cosmos data-plane role-assignment id so the endpoint can order after it"
  }

  # The endpoint is identity-based — it is exactly the resource that requires the
  # role to exist first.
  assert {
    condition     = azurerm_iothub_endpoint_cosmosdb_account.cosmos_storage.authentication_type == "identityBased"
    error_message = "Cosmos routing endpoint must use identity-based auth (the reason the role must precede it)"
  }
}

# The target handle carries the database and container ids on triggers_replace.
# Repointing it at the name variables, or moving the payload to `input`, fails here.
run "cosmos_endpoint_gated_on_target_existing" {
  command = plan

  assert {
    condition     = terraform_data.cosmos_target_ready.triggers_replace.database_id == var.cosmos_database_id
    error_message = "cosmos_target_ready must carry the Cosmos SQL DATABASE id on triggers_replace — the computed value that changes on replacement, on the argument that actually forces this handle to be replaced — so the endpoint depends on the database existing, not merely on what it is called"
  }

  assert {
    condition     = terraform_data.cosmos_target_ready.triggers_replace.container_id == var.cosmos_container_id
    error_message = "cosmos_target_ready must carry the Cosmos CONTAINER id on triggers_replace for the same reason as the database id — var.cosmos_container_name is a configured literal and cannot express whether the container still exists"
  }

  # The two handles stay separate: feeding cosmos_role_ready (already in state) a
  # plan-time-unknown value would plan its replacement, which the destroy guard refuses.
  assert {
    condition     = terraform_data.cosmos_role_ready.input == var.cosmos_role_assignment_id
    error_message = "cosmos_role_ready's input must remain exactly var.cosmos_role_assignment_id — the Cosmos target ids belong on the separate cosmos_target_ready handle, because cosmos_role_ready is in live state and an unknown input would plan it for replacement"
  }
}
