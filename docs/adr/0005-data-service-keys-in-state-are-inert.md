# Data-service keys stay in Terraform state but cannot authenticate; IoT Hub is the exception

Every data service Terraform creates exposes its keys as computed attributes, so they land in state whatever the configuration says. Instead of moving those resources to another stack, local (key) authentication is turned off on each one, so the key in state cannot authenticate:

| Service | Control |
|---|---|
| Cosmos DB | `local_authentication_enabled = false` |
| SignalR | `local_auth_enabled = false` |
| Event Hubs namespace | `local_authentication_enabled = false` |
| Functions storage account | `allowSharedKeyAccess = false` in the azapi body |
| Application Insights | `local_authentication_enabled = false` |

Every caller uses a managed identity and a data-plane role instead. Application Insights still needs its full connection string as the destination identifier, so `APPLICATIONINSIGHTS_CONNECTION_STRING` sits in the Function App's settings and in state, next to `APPLICATIONINSIGHTS_AUTHENTICATION_STRING = Authorization=AAD`. With local auth off, its instrumentation key cannot write telemetry.

The acceptance holds only while local auth stays off. `tf-plan-secret-inspection.sh` enforces that on every plan and on state: it accepts a key residual only when that resource's disable flag is set, and fails otherwise.

**IoT Hub keeps local (SAS) authentication on**, so its shared-access-policy keys in state are live credentials, protected only by container-scoped RBAC on the state blob. It was kept for Devices that connected with SAS keys. Devices now connect with their own X.509 certificate through DPS ([0011](0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md)), and the DPS link to the hub is identity-based, so this exception should be revisited.

## Considered Options

- **Move Application Insights to a separate platform stack** so its key lives in another state file. Rejected: a second state, cross-stack wiring and split ownership, to protect a value that cannot authenticate.

History: MG-24.
