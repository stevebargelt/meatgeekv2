# azapi is the only writer of the Function App site and its storage; host storage uses the managed identity

The Function App site (`Microsoft.Web/sites`), its Easy Auth settings (`config/authsettingsV2`), the Functions storage account and its deployment container are all `azapi_resource`s in `modules/functions`. No azurerm resource writes the site or any of its `config/*` children. `tf-static-checks.sh` check 9b refuses an azurerm site-writing resource, a second azapi writer of a `Microsoft.Web/sites` type, and a declared scalar `AzureWebJobsStorage` or `DEPLOYMENT_STORAGE_CONNECTION_STRING`.

The site's PUT carries the complete app-settings collection, and a site PUT replaces that collection whole, so what Terraform declares is exactly what the site holds. Host storage is reached through the identity-based, credential-free `AzureWebJobsStorage__accountName` setting. The app's identity holds Storage Blob Data Owner on the account, the documented minimum for host storage.

Why: the azurerm Flex resource wrote a scalar `AzureWebJobsStorage` connection string with an empty key on every create and update, whatever its authentication type said, and hid it again on read. The host reads that form before the identity form, so every update killed host storage, and no HCL on that resource could stop it. Separately, the azurerm storage-account resource makes its own key-authenticated data-plane reads, which fail on an account with shared keys off.

## Considered Options

- **Declare the scalar key in azurerm's `app_settings`.** Rejected: a permanent diff on every plan.
- **A second writer on `config/appsettings` while azurerm owns the site.** Rejected: two writers of a replace-whole collection delete each other's settings.
- **The service-URI forms (`AzureWebJobsStorage__blobServiceUri` and the rest).** Not needed: the account is reached by standard public DNS. If the app moves behind private endpoints, switch to them.

## Consequences

- `infra-apply-dev.yml` still runs a live host-storage gate on the deployed site after each apply. With azapi as the only writer it is a regression fence.
- The Easy Auth azapi resource ignores only the `tags` ARM echoes back (check 9d), and the site's identity declares `identity_ids = []` (check 9c).
- Dev's site was adopted from the old azurerm address with `removed { destroy = false }` and `import` blocks (`adopt_existing_function_app = true`), so its identity, and every role assignment's principal, was kept.

History: MG-58, HAR-15.
