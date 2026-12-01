# SignalR Service Module for MeatGeek V2

# azurerm stays on ~> 4.0 (docs/adr/0013-azurerm-stays-on-4x-until-a-deliberate-upgrade.md).
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

resource "azurerm_signalr_service" "main" {
  name                = "${var.resource_prefix}-signalr-${var.global_suffix}"
  resource_group_name = var.resource_group_name
  location            = var.location

  sku {
    name     = var.signalr_sku_name
    capacity = var.signalr_sku_capacity
  }

  # Key auth off: the keys in state cannot authenticate. The Function App connects
  # by identity (AzureSignalRConnectionString__serviceUri, SignalR Service Owner);
  # the secret gate rejects the service if this flips (ADR 0005).
  local_auth_enabled = false

  # Serverless: no hub server. The API mints client tokens and sends Cook events
  # through the Functions output binding; "Default" mode would accept clients only
  # while a hub server is connected. No upstream: clients send nothing to the server.
  service_mode              = "Serverless"
  connectivity_logs_enabled = true
  messaging_logs_enabled    = true
  http_request_logs_enabled = true

  # CORS configuration for web clients — explicit per-environment origins
  # (no wildcard). Empty list => no cross-origin access permitted (S2).
  cors {
    allowed_origins = var.cors_allowed_origins
  }


  tags = var.tags
}