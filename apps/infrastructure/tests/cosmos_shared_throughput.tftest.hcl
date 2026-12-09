# Plan-level test for the shared Cosmos database offer per environment (#844).
#
# Runs the ROOT module with MOCKED providers: no live Azure, no credentials, no
# apply (static check 15). Each run plans with the cosmos_shared_throughput that
# environments/<env>.tfvars sets, read from the file, so:
#
#   - dev's offer is 1000 RU/s, the free-tier grant, and plans: the cosmos-db
#     module refuses an offer over the account cap (1000), so a dev value over
#     its cap fails this run;
#   - prod's stays 400 RU/s;
#   - the root output destination_database_throughput, which the dev apply's
#     live shared-throughput gate passes as --expected-throughput, is that value.
#
# The module's validation (multiple of 100, at least 400, at most the cap) is
# pinned by modules/cosmos-db/tests/shared_throughput_destination.tftest.hcl.
#
# Run:  terraform -chdir=apps/infrastructure test
# (init with `terraform init -backend=false` first).

mock_provider "azurerm" {}
mock_provider "azapi" {}
mock_provider "time" {}

# Placeholder ids only, never the real dev coordinates. The functions_auth_*
# values are here because modules/functions refuses, by precondition, to plan a
# Function App without Easy Auth; they are not what this test is about.
variables {
  environment                      = "dev"
  functions_auth_client_id         = "11111111-1111-1111-1111-111111111111"
  functions_auth_tenant_id         = "00000000-0000-0000-0000-000000000000"
  functions_auth_allowed_audiences = ["api://11111111-1111-1111-1111-111111111111"]
}

run "dev_offer_is_the_free_tier_grant_within_the_account_cap" {
  command = plan

  variables {
    cosmos_shared_throughput = tonumber(regex("(?m)^cosmos_shared_throughput[[:space:]]*=[[:space:]]*([0-9]+)", file("environments/dev.tfvars"))[0])
  }

  assert {
    condition     = output.destination_database_throughput == 1000
    error_message = "dev.tfvars must set cosmos_shared_throughput = 1000, the free-tier grant (#844), and it must reach the shared database's offer and the destination_database_throughput output the dev apply's gate expects."
  }
}

run "prod_offer_stays_400" {
  command = plan

  variables {
    environment              = "prod"
    cosmos_shared_throughput = tonumber(regex("(?m)^cosmos_shared_throughput[[:space:]]*=[[:space:]]*([0-9]+)", file("environments/prod.tfvars"))[0])
  }

  assert {
    condition     = output.destination_database_throughput == 400
    error_message = "prod.tfvars must keep cosmos_shared_throughput = 400 until prod activation (#221) sizes it."
  }
}
