# Monitoring module provider requirements. `time` is declared here, with the
# resource that needs it (time_static.budget_anchor). azurerm stays on ~> 4.0
# (docs/adr/0013-azurerm-stays-on-4x-until-a-deliberate-upgrade.md).
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.11"
    }
  }
}
