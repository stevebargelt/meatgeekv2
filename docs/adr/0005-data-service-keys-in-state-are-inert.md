# Data-service keys stay in Terraform state but cannot authenticate; IoT Hub and the browser RUM resource are the exceptions

Every data service Terraform creates exposes its keys as computed attributes, so they land in state whatever the configuration says. Instead of moving those resources to another stack, local (key) authentication is turned off on each one, so the key in state cannot authenticate:

| Service                   | Control                                          |
| ------------------------- | ------------------------------------------------ |
| Cosmos DB                 | `local_authentication_enabled = false`           |
| SignalR                   | `local_auth_enabled = false`                     |
| Event Hubs namespace      | `local_authentication_enabled = false`           |
| Functions storage account | `allowSharedKeyAccess = false` in the azapi body |
| Application Insights      | `local_authentication_enabled = false`           |

Every caller uses a managed identity and a data-plane role instead. Application Insights still needs its full connection string as the destination identifier, so `APPLICATIONINSIGHTS_CONNECTION_STRING` sits in the Function App's settings and in state, next to `APPLICATIONINSIGHTS_AUTHENTICATION_STRING = Authorization=AAD`. With local auth off, its instrumentation key cannot write telemetry.

The acceptance holds only while local auth stays off. `tf-plan-secret-inspection.sh` enforces that on every plan and on state: it accepts a key residual only when that resource's disable flag is set, and fails otherwise.

**IoT Hub keeps local (SAS) authentication on**, so its shared-access-policy keys in state are live credentials, protected only by container-scoped RBAC on the state blob. It was kept for Devices that connected with SAS keys. Devices now connect with their own X.509 certificate through DPS ([0011](0011-devices-provision-through-dps-and-are-claimed-with-a-claim-code.md)), and the DPS link to the hub is identity-based, so this exception should be revisited.

**The browser RUM resource is the second exception, scoped to one resource.** The web app's real-user monitoring uses the Application Insights JavaScript SDK, which cannot authenticate with Entra; Microsoft's documented way to do browser RUM when local auth is off is a separate resource with local auth on. So a second, browser-only Application Insights resource in the same workspace keeps `local_authentication_enabled = true`, and its connection string ships in the web bundle. Its key is public by design: anyone can read it from the browser, so it can add noise to that resource but never read data. Nothing else sends to it. The API's resource stays Entra-only, with local auth off. `tf-plan-secret-inspection.sh` accepts exactly that resource, the root module's `azurerm_application_insights.browser_rum` (dev only, `browser_rum_enabled`), with local auth on, and its own connection string, alone, as the `browser_rum_connection_string` output the web build reads; it keeps failing for any other Application Insights resource with local auth on, for that connection string in a Function App setting or under any other output name (the sinks it inspects), and for that output carrying any other key. Built in #592.

## Considered Options

- **The JavaScript SDK with Entra on the API's resource.** Not possible: the SDK has no Entra sign-in, and a browser holds no credential we could give it.
- **Turn local auth on for the API's resource**, so one resource serves both. Rejected: its key sits in the Function App's settings and in state, and would become a live credential for the API's telemetry.
- **Browser telemetry through an endpoint on the API**, the way iOS is to send it (#433, decision 9; not built yet). Rejected for the web: the JavaScript SDK gives sessions, page views, exceptions and fetch timing that a hand-built OpenTelemetry pipeline would have to rebuild.
- **Move Application Insights to a separate platform stack** so its key lives in another state file. Rejected: a second state, cross-stack wiring and split ownership, to protect a value that cannot authenticate.

History: MG-24; the browser RUM exception, #433.
