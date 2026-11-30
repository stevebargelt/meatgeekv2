# A User is `<tid>:<oid>` from the Easy Auth principal, and Cosmos is reached only through one managed-identity adapter

The Function App sits behind App Service Authentication (Easy Auth), which validates the Entra access token before any function runs and passes the validated principal in the `X-MS-CLIENT-PRINCIPAL` header. A **User**'s id is `"<tid>:<oid>"`: the Entra object id, which never changes for the life of the account, qualified by the tenant id, because an object id is unique only within its tenant. `apps/api/src/shared/auth/principal.ts` is the only place that id comes from. It never reads identity from a query string or a body, and a missing or incomplete header is `401`, never a default User.

That id is the partition key of the User's Cooks and Recipes (`/userId`). A request can therefore only reach its own partition: another User's Cook is not found, not forbidden.

All Cosmos access goes through one adapter, `apps/api/src/shared/cosmos/cosmos-adapter.ts`, so the health probe and the request handlers share one path. It authenticates only with `ManagedIdentityCredential`: no account key, no connection string, and not `DefaultAzureCredential`, whose chain could pick up some other credential. Its settings (`COSMOSDB__accountEndpoint`, `COSMOSDB_DATABASE_NAME` and the container names) are published by Terraform. A missing or blank one throws on the first call that needs Cosmos; nothing falls back to a default. The adapter is created lazily, so importing a handler never throws.

## Consequences

- Errors, logs and responses never carry claim text, object ids or tenant ids. Failures are fixed codes.

History: MG-59.
