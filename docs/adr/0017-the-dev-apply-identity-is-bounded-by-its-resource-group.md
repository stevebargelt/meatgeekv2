# The dev apply identity is bounded by its resource group

The identity that applies dev infrastructure unattended ([0015](0015-ci-applies-dev-infrastructure-after-merge.md)) holds:

- **Contributor on `meatgeek-v2-dev-rg`**, and nothing at subscription scope.
- **Role Based Access Control Administrator on the same resource group, constrained by an ABAC condition** with two clauses. Writes: the role granted must be on the allowlist of Terraform-managed roles (`bootstrap/tf-managed-role-allowlist.tsv`) and the grantee must be a `ServicePrincipal`. Deletes: the role revoked must be on the allowlist. Without the write clause the identity could grant Owner inside the group; without the delete clause it could revoke the app's own roles and take dev down.
- **Storage Blob Data Contributor on the `tfstate-dev` container only**, in a separate resource group (`meatgeek-v2-tfstate-rg`), so it cannot change who can read or rewrite state.
- **No Microsoft Graph permission**, so it cannot create a new principal to grant roles to.

That bound is what makes an unattended apply with rights to write role assignments acceptable. Any change that adds Graph permissions, adds subscription scope, or moves the state account into the dev resource group needs a new threat model.

## Consequences

- Every `azurerm_role_assignment` declares `principal_type = "ServicePrincipal"`: the condition requires it, and without it the apply is denied. The fix for a denied grant is never to loosen the condition, for example with `!(Exists ...)`, which any caller satisfies by leaving the attribute out.
- The provider's subscription-scope resource-provider registration is turned off (`resource_provider_registrations = "none"`). The operator registers providers once (`az provider register --namespace Microsoft.<X>`); an unregistered provider fails the apply instead of being registered silently.
- Adding a role to the graph means adding it to the allowlist and re-running bootstrap as an operator.

History: MG-23 (F11, F18).
