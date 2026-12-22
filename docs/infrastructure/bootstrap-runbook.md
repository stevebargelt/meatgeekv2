# MeatGeek V2 Infrastructure — Bootstrap & Greenfield Acceptance Runbook

> **Scope (MG-24).** MeatGeek **V2 is greenfield** — there is no V2 Azure
> infrastructure and no V2 Terraform state to recover. `meatgeek-dev-rg` was
> deliberately deleted. Every remaining MeatGeek Azure resource belongs to the
> legacy **V1** system and is **out of scope**: never import, adopt, modify,
> rename, or delete a V1 resource. This runbook takes an operator from an empty
> subscription to a fully-created V2 environment, then reconciles incrementally.

This is the authoritative procedure for two operator-run activities that live
**outside** the CI pipeline:

1. The **run-once bootstrap** — stand up remote state + the OIDC identities that
   everything else depends on.
2. The **greenfield DEV plan/apply proof** (MG-24's 10-step acceptance) — create
   the complete V2 dev stack from empty state and capture the evidence.

> **Where the steady-state apply lives (read this before applying by hand).**
> This runbook is the **first-creation and recovery** path, not the day-to-day
> one. Once the dev stack exists, **dev infrastructure reconciles through CI**:
> **MG-23** (_automated dev GitOps reconciliation_, CI-run) validates every
> infrastructure PR **credentiallessly** in `ci.yml`'s `validate-infrastructure`
> job — no Azure identity, no GitHub Environment, no remote state — and applies
> automatically on merge to `main` via
> `.github/workflows/infra-apply-dev.yml`. Do **not** run
> a steady-state dev apply from a workstation — you would be racing CI, and the
> next CI run's drift plan will fail on whatever you left behind. **MG-24**
> (_Terraform reconciliation_, operator-run) is what this runbook proves, and it
> remains the path for the greenfield creation below, for prod (until **MG-25**
> activates CI-run prod reconciliation), and for recovery.
>
> Bootstrap, creation of `meatgeek-v2-dev-rg` itself, subscription-scoped
> configuration and disaster recovery stay **operator** actions in every
> environment. Activation of the dev GitOps loop — including its blocking
> pre-activation checks and the live acceptance tests — is in
> **[MG-23 live acceptance & activation](./mg23-live-acceptance.md)**.

---

## Hard safety rules

These are non-negotiable (MG-24 safety constraints):

- **Never touch a V1 resource.** No import, adopt, modify, rename, or delete.
- **Never `terraform apply` against ephemeral local state.** An apply against
  empty local state would try to create/recreate live infrastructure. V2 always
  uses the `azurerm` remote backend with a per-environment state key.
- **Never create V2 Azure resources by hand.** Terraform (and the one bootstrap
  script) own resource creation.
- **Never use `terraform init -migrate-state`** on the first init. Migrating
  would pull any stale, V1-bound local state into the V2 remote backend. Always
  do a **clean** init after deleting local state (Step 2 below).

---

## Function App hosting — Flex Consumption (MG-24, 2026-07-23)

The Function App runs on **Azure Functions Flex Consumption**, a **single**
hosting model for **both** dev and prod. This **supersedes** the inherited
Y1(dev)/EP1(prod) split (operator-directed hosting revision, 2026-07-23). Flex is
viable on the pinned `azurerm` v4.81.0 — **no** provider upgrade — and resolves
the Y1 MI-storage apply failure because Flex deploys from an **MI-authenticated
BLOB container**, not an Azure Files content share that requires a shared key.
The full decision record is the
[Flex Consumption ADR](../../docs/adr/0003-functions-run-on-flex-consumption-in-west-us-2.md).

What this changes for an operator:

- **Region is `West US 2`** (a Flex-supported region), set via `var.location` in
  both `environments/dev.tfvars` and `environments/prod.tfvars`.
  > **⚠ `location` relocates the WHOLE stack, not just the Function App.**
  > `var.location` fans out `var.location → local.location →
azurerm_resource_group.main.location` and every module reads the RG location,
  > so changing it destroys **and recreates the entire V2 stack** — Cosmos, IoT
  > Hub, SignalR, App Insights, Log Analytics, storage — **with Cosmos DATA
  > LOSS**. On an already-applied environment this is **not** an in-place move:
  > it is an **operator-gated destroy+recreate that requires a Cosmos-migration
  > plan** before the live re-apply. The greenfield proof below starts from empty
  > state, so there is nothing to migrate on first create; the caveat matters for
  > any environment that already holds data.
  >
  > **There is NO destroy guard in the shared modules — by design.** Do not read
  > the caveat above as "prod is protected." A location change is `ForceNew` on
  > Cosmos (and IoT Hub), and the modules deliberately set **no**
  > `prevent_destroy` / destroy guard: `prevent_destroy` is a static literal that
  > cannot be env-gated (dev must stay freely re-creatable), and MG-24 is
  > greenfield with no data to protect yet. The only protection at the live
  > re-apply is the **operator human gate** (plan review + this runbook's
  > Cosmos-migration step) — not any code guard. **Real prod data-loss protection
  > (`prevent_destroy` / backup policy / approval gate for the prod Cosmos + IoT
  > Hub) is tracked in MG-35**, not delivered here.
- **Runtime is Node 24** (`runtime_name = "node"`, `runtime_version = "24"`) —
  matches the API's `engines.node` and the CI `NODE_VERSION`.
- **A service plan is still present — SKU `FC1`, not `Y1`/`EP1`.** Flex requires a
  plan (the site's `serverFarmId`; since HAR-15 the site is the azapi
  `Microsoft.Web/sites` resource `azapi_resource.function_app`), so `azurerm_service_plan.functions` is
  **retained and repurposed to the Flex `FC1` SKU** — it is **not** removed. There
  is no standalone `Y1`/`EP1` consumption/premium plan anymore; billing is the
  per-execution GB-s / always-ready model below.
- **The plan change forces destroy+recreate of the Function App resources.**
  There is **no in-place migration** from the old plan/region to Flex — the
  operator handles the destroy+recreate at the live re-apply (out of scope for
  the deterministic pipeline that lands this code).
- **Deployment is Flex OneDeploy to the MI blob container** — `func azure
functionapp publish` / `nx deploy api` (via azure-functions-core-tools) writes
  the package ZIP to the **`deployment-package` blob container** on the functions
  storage account, authenticated by managed identity. There is **NO** Kudu
  zip-deploy, **NO** `WEBSITE_RUN_FROM_PACKAGE`, and **NO** Azure Files content
  share (the Flex-deprecated `WEBSITE_NODE_DEFAULT_VERSION` / `WEBSITE_CONTENT*` /
  `WEBSITE_TIME_ZONE` settings are pruned). `function_app_name` (Terraform
  output, carrying the global-uniqueness suffix) **stays the single source of
  truth** the deploy consumes — unchanged by the hosting move.

### Storage identities on the one functions account

The functions storage account is created via **azapi over the ARM control plane**
(`Microsoft.Storage/storageAccounts`) and keeps shared key disabled via the azapi
body's **`allowSharedKeyAccess = false`** — Flex does not need a shared key, so the
no-shared-key posture (MG-24 point 5) is preserved. Three DISTINCT principals touch
the deployment blob container, each least-privilege:

- **Function App managed identity** — reads the deployment package at runtime.
  Terraform grants it `Storage Blob Data Owner` on the functions storage account
  (same apply that creates the app). It holds no queue role: Microsoft documents
  Blob Data Owner as the host's minimum, and queue access only for Blob triggers,
  Queue bindings and Durable Functions, none of which the app uses (#228).
- **App-deploy principal** (`var.app_deploy_principal_object_id`) — **writes** the
  package ZIP during Flex OneDeploy. Terraform grants it a **`Storage Blob Data
Contributor` role on the `deployment-package` container** (in ADDITION to its
  `Website Contributor` on the Function App), guarded by `count` on the var so a
  bare `validate`/plan with an empty var still validates.
- **Apply/CI principal** — CREATES **both** the storage **account**
  (`Microsoft.Storage/storageAccounts`) **and** the `deployment-package` container
  (`Microsoft.Storage/.../blobServices/containers`) over the ARM **control plane**
  (the module uses `azapi_resource` for both, not `azurerm_storage_account` /
  `azurerm_storage_container`). It needs only its existing **resource-management**
  role (Contributor on the RG) — **NO storage data-plane role and NO pre-apply
  grant**. The provider does **not** set `storage_use_azuread` (MG-24 reds 2f5154 /
  b08ced, then the live-apply 403): the `azurerm_storage_account` resource performs
  its OWN key-auth storage **data-plane** reads that **403** on a shared-key-disabled
  account with `storage_use_azuread` unset, and a data-plane container create against
  an account **this same apply creates** would be a chicken-and-egg 403; creating
  both the account and the container over the control plane sidesteps every storage
  data-plane op, so the **first Flex apply is executable with no manual pre-grant**.

### Cost expectations (Flex billing)

- **dev — scale-to-zero.** `always_ready = 0`, so idle cost is **~$0** (no
  always-ready instances; you pay only per-execution GB-s). Comfortably inside the
  **$50 dev RG budget**.
- **prod — always-ready baseline.** `always_ready ≥ 1` keeps a warm HTTP instance
  so the first request after idle is not cold. The always-ready baseline GB-s is
  **materially below the EP1 floor** the old split billed 24/7, while still paying
  per-execution GB-s above the warm baseline.

---

## Prerequisites

- **Terraform** ≥ 1.9
- **Azure CLI** (`az`), authenticated as a subscription **Owner** /
  **User Access Administrator** for the bootstrap (it creates an AAD app,
  a role assignment, and storage). Day-to-day plan/apply needs less.
- **GitHub CLI** (`gh`), installed **and** authenticated — run `gh auth login`
  _before_ `./bootstrap.sh`. Authentication is now a **hard precondition**, not
  a nicety: bootstrap reads the repository's live OIDC sub-claim customization
  before it provisions anything, and aborts if it cannot. See
  [Preconditions that abort before anything is provisioned](#preconditions-that-abort-before-anything-is-provisioned).
- **`jq`**, and a **sha1** tool: `sha1sum` on Linux, `shasum` on macOS.
  Bootstrap accepts **either** and derives the **same** scope id from both, so a
  Linux and a macOS operator re-running bootstrap do not mint duplicate
  delegated-permission scopes.
- **`mktemp`** and the coreutils bootstrap uses: `awk`, `sed`, `sort`, `tr`,
  `cut`, `grep`, `wc`, `paste`, `rm`.
- The V2 Azure **subscription id** (obtained from `az account show`, never
  hardcoded in Terraform).
- Repo checked out; `apps/infrastructure` is the Terraform root.

> **Bootstrap fails fast on a missing tool, before mutating anything.**
> `require_tools` is the first statement in `main()` and checks **every** command
> above in one pass, reporting **all** missing tools together rather than one
> re-run at a time. This matters because the tools are not all used up front: the
> sha1 tool, for example, is first needed by the dev API registration, which runs
> _after_ every RBAC grant and _before_ the deployment environments are created.
> Discovering it missing there would abort the run exactly mid-mutation — every
> grant live, zero protected environments. macOS is the case that actually bites,
> since it ships `shasum` but **not** `sha1sum`.

> **Bootstrap now EXITS NON-ZERO unless both deployment environments verify as
> `PROTECTED`.** `development-infra-apply` and
> `development-infra-apply-recovery` are checked at the end of the run, and the
> `Bootstrap complete` line is printed **only after** that check passes — so a
> **green bootstrap is the signal that activation is safe**, rather than
> something a reader has to notice the absence of. **Do not set
> `DEV_TF_BACKEND_READY` true until bootstrap exits zero.** See
> [MG-23 live acceptance](mg23-live-acceptance.md).

### Preconditions that abort before anything is provisioned

Every federated subject is composed from the repository's **live** sub-claim
prefix (MG-42), and `resolve_oidc_subject_prefix()` runs in `main()` **before**
the state backend or any identity is created. So each failure below aborts with
**nothing provisioned and nothing rewritten** — a re-run after remediation is a
clean first run, not a resumption. The four abort classes are distinct and their
remediations are _different_; matching the message to the right one matters,
because chasing the wrong cause here is how the credentials end up
hand-"corrected" into the broken form.

| Abort                                                                                                             | What bootstrap saw                                                                                                                                                                                                                                                                                                                                                                              | Remediation                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`gh` not authenticated**                                                                                        | `gh auth status` fails. Previously only the _binary_ had to exist; an unauthenticated `gh` 404s on a private repo's endpoints exactly like a repo with no customization, so it would have been read as "use the default prefix" and rewritten every credential.                                                                                                                                 | `gh auth login`, then re-run.                                                                                                                                                                               |
| **GitHub API failure** — 403, 429/rate limit, 5xx, DNS, proxy                                                     | The response status line was something **other** than an exact `404` — or there was no parseable status line at all (a proxy that swallowed the response, a DNS failure), which is no authoritative status for the request and is read the same way. The response says nothing about the repo's configuration, so falling back to the default prefix would be a guess that rewrites live trust. | **Retry / check GitHub status.** This is _not_ an auth problem — `gh auth login` will not fix it, and running it here wastes the outage window.                                                             |
| **Customization unreadable** — `use_default: false` with no readable prefix, an empty body, or an unparseable one | GitHub returned 200 but the answer cannot be used: it positively states a customization exists (`use_default: false`) while carrying no usable `sub_claim_prefix`, or the body is empty, or it is not parseable JSON. Epistemically identical to a 403/5xx — unreadable, not absent.                                                                                                            | Same class as above — re-read the customization (`gh api …/oidc/customization/sub`) and resolve why the prefix is missing or malformed. Do **not** fall back to the default.                                |
| **Trust-root mismatch**                                                                                           | The resolved prefix does not name `stevebargelt/meatgeekv2` (after stripping GitHub's optional `@<digits>` owner-id/repo-id). Every identity — including the dev infra-apply one holding `Contributor` on the dev RG — would be federated to another repository's workflows.                                                                                                                    | A **reviewed edit to `GITHUB_REPO`** in `bootstrap.sh`, in a commit. If you forked the repo, that is the change to make; there is no environment-variable override and there is deliberately no workaround. |

Only one non-200 answer is read as a _fact_ rather than an outage: **an exact
`404`**, which is GitHub's "no sub-claim customization is configured". Bootstrap
then warns and federates the default `repo:<owner>/<repo>` prefix. Two things
make that safe to trust. The auth gate above rules out the other common meaning
of a 404 on a private repo. And the status is taken from the **response status
line** — bootstrap calls `gh api -i` and matches the first line anchored — not
from `gh`'s exit code or a substring of its stderr: a proxy error page or an
unrelated nested 404 can both _contain_ the text `HTTP 404` while saying nothing
about this endpoint, and reading one as the fallback signal is what deletes and
recreates three live credentials on a subject no token carries. **If you check
the customization by hand, discriminate the 404 the same way** — the procedure
is [B10](mg23-live-acceptance.md#b10--do-the-live-federated-subjects-match-the-prefix-the-repo-actually-presents).

**Classifying the response is only the first half.** Whichever branch produced a
prefix — the API's `sub_claim_prefix` or the default the `404`/`use_default=true`
paths fall back to — `assert_oidc_subject_prefix()` then proves it structurally
names `stevebargelt/meatgeekv2` before it is allowed to become
`OIDC_SUBJECT_PREFIX`; that is the trust-root row below, and it is the check a
hand-rolled one-liner most often omits. A perfectly well-formed 200 from a
misrouted or proxied request can carry another repository's prefix, and a read
that _succeeded_ is not the same fact as an answer that is _about this
repository_. B10's helper mirrors both halves for exactly that reason.

> **An unauthenticated `gh` no longer gets as far as the Azure work.** Earlier
> revisions of this runbook said the Azure side still completed and only the
> environment protection was left `UNVERIFIED`; that is no longer true, because
> the sub-claim read happens first. The environments' `UNVERIFIED` path still
> exists for a `gh` that stops working part-way through a run, and bootstrap
> then prints the manual `gh api` procedure — but the ordinary
> "forgot to log in" case now aborts up front with nothing changed.

> **Export `ARM_SUBSCRIPTION_ID` before any Terraform command.** AzureRM
> **provider v4 requires an explicit subscription id** — selecting it with
> `az account set --subscription <id>` alone is **not** sufficient for
> `terraform init/plan/apply` (they read `ARM_SUBSCRIPTION_ID`, not the `az`
> CLI's active-subscription state). Set it once per shell:
>
> ```bash
> export ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
> ```
>
> The same value is also what `scripts/state-account-name.sh` uses to derive the
> remote-state storage-account name (below), so exporting it up front makes the
> init command copy-pasteable.

---

## Part 1 — Run-once bootstrap (per subscription)

The main Terraform stack cannot create the two things it depends on at
`terraform init` time — the remote-state storage and the deployment identity.
`apps/infrastructure/bootstrap/bootstrap.sh` stands both up. It keeps **no**
long-lived Terraform state of its own; it is an idempotent Azure CLI procedure
(create-if-absent everywhere), so re-running it is safe.

```bash
az login                                        # as Owner / User Access Administrator
az account set --subscription <V2-subscription-id>

cd apps/infrastructure/bootstrap
./bootstrap.sh                                  # idempotent; safe to re-run
```

What it creates (and nothing else):

1. **Durable remote-state storage** — a dedicated V2 state resource group,
   storage account, and **two per-environment containers**:

   | Resource        | Name                                                                          |
   | --------------- | ----------------------------------------------------------------------------- |
   | Resource group  | `meatgeek-v2-tfstate-rg`                                                      |
   | Storage account | derived — `meatgeekv2tf` + first 12 hex of `sha1(subscription-id)` (24 chars) |
   | dev container   | `tfstate-dev`                                                                 |
   | prod container  | `tfstate-prod`                                                                |

   The storage-account name is **not** a hardcoded literal — it is derived from
   the subscription id by the single sourced helper
   `scripts/state-account-name.sh`, so it is globally unique per subscription and
   identical everywhere it is used (bootstrap, CI, this runbook). It is
   **deliberately absent** from `backend-dev.hcl` / `backend-prod.hcl` (those
   files pin only `resource_group_name`, `container_name`, `key`,
   `use_azuread_auth`); the name is injected at `terraform init` as an extra
   `-backend-config` (see Step 3). dev and prod use **distinct containers**
   (`tfstate-dev` / `tfstate-prod`) so their state can never collide and each
   identity's state access is RBAC-scoped to its own container. The account is
   hardened (TLS 1.2 floor, no public blob access, HTTPS-only, blob versioning +
   30-day soft delete). The RG / storage location are overridable via
   `STATE_RG` / `STATE_LOCATION`. The state-account **name** is **not** an
   operator override — it is **derived** from the subscription id by the single
   sourced helper `scripts/state-account-name.sh` (the single source of truth),
   so the bootstrap, the `backend-*.hcl` init, and every workflow all resolve the
   **same** account and the single-derivation guarantee (item 9) cannot drift.
   Likewise **`STATE_CONTAINER` is not a supported override** — the
   per-environment container names (`tfstate-dev` / `tfstate-prod`) are fixed to
   match the committed `backend-*.hcl` files and the container-scoped RBAC grants.

2. **The GitHub Actions OIDC identities (two roles per environment)** — SEPARATE
   Azure AD applications + service principals, each with a **federated credential
   scoped per GitHub Environment**, **not** per branch. Because trust is bound to
   the GitHub Environment (and its protection rules), the dev CI identity can
   never mint a token accepted by the prod federated credential. **No client
   secret is ever created** — OIDC issues short-lived tokens at run time.

   MG-24 item 4 separates the two jobs a pipeline actually does — _plan_ and
   _publish_ — into **two least-privilege identities**, because they need
   different, non-overlapping permissions:
   - **Terraform PLAN / read identity — PROD ONLY under MG-23** — `Reader` at
     subscription scope + **`Storage Blob Data Reader`** on its **own state
     container only** (`tfstate-prod`). It can read every resource and read its
     tfstate blob, but has **no** write/apply role. This is emitted as
     `AZURE_CLIENT_ID`, scoped to the `production` GitHub Environment. (It is a
     _plan/read_ identity — the earlier "deployment identity" label was a
     misnomer; a `Reader` cannot deploy anything.) **The dev half of this
     identity is gone**: MG-23 made dev PR validation credentialless, so nothing
     reachable from a pull request reads `tfstate-dev`.
   - **APP DEPLOYMENT identity** — a **distinct** SP granted least-privilege
     publish (`Website Contributor`) scoped to **its Function App only**, plus a
     **`Storage Blob Data Contributor` on the Flex `deployment-package`
     container** (Flex OneDeploy writes the package ZIP there — see the Flex
     hosting-model section), plus `Storage Blob Data Reader` on the state
     container (to read the `function_app_name` output). A `Reader` **cannot**
     publish a Function App, which is exactly why this is a separate identity.
     Emitted as `AZURE_APP_DEPLOY_CLIENT_ID`; `app-deploy-prod.yml`'s
     func-publish `azure/login` uses it, not `AZURE_CLIENT_ID`.

     > **The `Website Contributor` role is created by Terraform, in the same
     > apply that creates the Function App** (MG-24 item 4). The Function App
     > only exists **after** the greenfield apply, so the bootstrap (which runs
     > **before** the apply) cannot grant a role on it — instead it **emits this
     > SP's OBJECT ID** as `AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID`. The operator
     > sets that value into `environments/dev.tfvars`
     > (`app_deploy_principal_object_id`) **before Step 4/6**, and the single
     > apply provisions the Function App **and** grants it `Website Contributor`
     > scoped to that Function App alone (root `azurerm_role_assignment`
     > `functions_app_deploy_publisher`, guarded by `count` on the var) **and** —
     > for Flex OneDeploy — grants it `Storage Blob Data Contributor` on the
     > `deployment-package` blob container (module `azurerm_role_assignment`
     > `deploy_principal_deployment_container`, same `count`/var guard) so it can
     > write the package ZIP the Flex runtime then reads. That
     > makes the **automated/CI** publish path — `app-deploy-prod.yml` (and, when
     > MG-23 lands, the dev `app-deploy` workflow) authenticating **as this OIDC
     > SP** — work immediately, with **no** separate post-apply grant step and
     > **no** bootstrap re-run. This SP is **OIDC-only** (no client secret, no
     > local `az login`), so it is **not** used to publish from an operator's
     > machine — the manual MG-21 dev proof publishes as the operator's own dev
     > identity instead (Step 6a). Leaving the var empty still
     > validates/plans (the assignment is skipped); it is **required** for any
     > environment you deploy code to via CI. The bootstrap still grants this identity's
     > read-only `Storage Blob Data Reader` on the state container directly (that
     > container exists before the apply and is not Terraform-managed).

   > The **prod** app-deployment identity + its Function-App-scoped role
   > assignment are an **MG-25** deliverable and are out of scope for MG-24 —
   > flagged, not created here.

   **Canonical subject scheme (must not drift):**

   ```
   subject = <the repository's live sub-claim prefix>:environment:<github-env>
   ```

   **The `repo:…` head is not a constant (MG-42).** This account's GitHub org
   customizes the OIDC `sub` claim to inject the numeric owner-id and repo-id,
   so the prefix is a **fact about the repository, read at run time** —
   `resolve_oidc_subject_prefix()` fetches it before anything is provisioned and
   `federated_environment_subject()` composes every subject from it. Read the
   current value the same way the script does:

   ```bash
   gh api repos/stevebargelt/meatgeekv2/actions/oidc/customization/sub
   ```

   Observed on this account (2026-07-28):

   ```json
   {
     "use_default": true,
     "use_immutable_subject": false,
     "sub_claim_prefix": "repo:stevebargelt@4857343/meatgeekv2@1304558512"
   }
   ```

   **`use_default: true` coexists with a custom prefix — they are not mutually
   exclusive.** `use_default` describes the claim-KEY list (`include_claim_keys`)
   — "this repo has not customized WHICH claims appear" — while the enterprise
   policy injects the id-bearing prefix independently of it. `sub_claim_prefix`
   is the authority: where it is present and non-empty it decides the subject
   whatever `use_default` says. Reading those two as mutually exclusive is the
   defect that produced the MG-42 outage; do not "simplify" this back.

   `<github-env>` is the EXACT `environment:` value the job declares, so the
   credential the bootstrap creates equals the OIDC subject GitHub presents.
   The environments, their identities, and their (short) Terraform/state names:

   | GitHub Environment (workflow `environment:` + OIDC subject) | Identity it federates                | Federated subject                              | tf env / state container |
   | ----------------------------------------------------------- | ------------------------------------ | ---------------------------------------------- | ------------------------ |
   | `development-infra-apply` (infra-apply-dev.yml `apply`)     | dev **infra-apply**                  | `<prefix>:environment:development-infra-apply` | `dev` / `tfstate-dev`    |
   | `development` (app publish)                                 | dev **app-deploy**                   | `<prefix>:environment:development`             | `dev` / `tfstate-dev`    |
   | `production` (infra-deploy-prod / app-deploy-prod)          | prod plan/read                       | `<prefix>:environment:production`              | `prod` / `tfstate-prod`  |
   | `development` (shared, HAR-61)                              | dev **acceptance peer** (zero roles) | `<prefix>:environment:development`             | none (no state access)   |

   The last row is the one deliberate exception to one-identity-per-environment.
   See [Dev acceptance peer identity](#dev-acceptance-peer-identity--zero-roles-second-caller-for-har-55-har-61)
   below for why it is allowed and how bootstrap keeps it narrow.

   One identity federates no environment: the zero-role **agent-verify**
   identity takes `<prefix>:ref:refs/heads/main` and `<prefix>:pull_request`
   and nothing else. See
   [Dev agent-verify identity](#dev-agent-verify-identity--zero-roles-the-pipeline-agents-dev-api-caller-723).

   The bare `gh api` above is for **reading** the current value. If you are
   about to _act_ on a prefix — compare a live credential, or create one —
   resolve it through B10's `oidc_subject_prefix` helper instead: it discriminates
   the abort classes above and proves the answer names this repository, which a
   raw read does not.

   `<prefix>` is whatever the `gh api` call above returns **today**. With the
   value observed on this account, the three live subjects resolve to:

   ```
   repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:development-infra-apply
   repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:development
   repo:stevebargelt@4857343/meatgeekv2@1304558512:environment:production
   ```

   Those strings are **an observation, not a constant**. Verify against the API
   before treating a live credential as wrong — a credential that does not match
   the _hardcoded old form_ `repo:stevebargelt/meatgeekv2:environment:<env>` is
   almost certainly correct, and "correcting" it back to that form is the
   outage (`AADSTS700213` on every `azure/login`). Bootstrap composes subjects
   in exactly one place and never interpolates the repo name directly.

   **The count, stated both ways so the two numbers never read as a
   contradiction: there are FOUR GitHub Environments — the THREE FEDERATED ones
   in the table above, PLUS one APPROVAL-ONLY, deliberately unfederated recovery
   environment (`development-infra-apply-recovery`, below). Three federated +
   one approval-only recovery = four total.** The table is the complete set of
   _federated_ environments — every environment an identity can log into Azure
   under — and is deliberately not the complete set of environments. The table
   has four rows for those three environments because two identities share
   `development` (app-deploy and the zero-role acceptance peer, HAR-61).

   There is no PR-reachable environment and no PR-reachable identity: under MG-23 the
   pull-request infrastructure job (`ci.yml` → `validate-infrastructure`) binds
   **no** environment at all, so nothing in the table above is reachable from a
   pull request.

   The full-word GitHub-Environment names are what the workflows declare — a job
   with `environment: development-infra-apply` presents the subject
   `…:environment:development-infra-apply`, so the bootstrap federates that exact
   subject (never a bare `…:environment:dev`, which would silently never match).
   A jest guard (`oidc-subject-consistency.spec.ts`, in CI) and the bootstrap
   tests (`bootstrap.test.sh`) assert this alignment so it cannot drift.

   **Why the dev environments split (MG-23 F8).** Before MG-23, every dev
   identity federated the _identical_ `…:environment:development` subject and
   was selected only by which client id a job happened to pass — so a one-line
   client-id edit merged to `main` would have silently upgraded a low-privilege
   job to full apply. Now the **environment**, not the client id, selects
   the identity: an edited client id simply stops matching the subject and the
   login fails closed. The state **containers** deliberately do _not_ follow this
   split — they are derived from a separate list, so there is exactly one
   container per Terraform environment (`tfstate-dev` / `tfstate-prod`) no matter
   how many GitHub Environments exist.

   **The fourth environment** — the approval-only one already counted above —
   is `development-infra-apply-recovery`, which gates the recovery
   `workflow_dispatch` path in `infra-apply-dev.yml`. It is deliberately **not
   federated**: it appears in no subject table because no identity is bound to
   it and nothing logs into Azure under it. The `recovery_approval` job binds it
   purely to pick up its protection rules — it is a human gate, not a
   credential.

   **The bootstrap explicitly creates and verifies TWO of those four
   environments** — the dev apply pair — do not let GitHub create either for
   you. (`development` and `production` predate MG-23 and already exist.) GitHub auto-creates an environment on a
   workflow's first reference to it, and an auto-created environment has **no
   protection rules at all**:

   | Environment                        | Protection the bootstrap creates and verifies                                                                                                                  | What an unprotected one would mean                                                                                                            |
   | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
   | `development-infra-apply`          | deployment branch policy: **`main` only**. **NO required reviewer** — the automatic path must not park on a human                                              | any ref reaching the workflow could mint a token for an identity holding Contributor + conditioned RBAC Administrator on `meatgeek-v2-dev-rg` |
   | `development-infra-apply-recovery` | deployment branch policy: **`main` only**, **PLUS required reviewers** (`prevent_self_review: false`, so a solo maintainer can approve their own recovery run) | a recovery dispatch would sail straight through the "approval" gate guarding a _destructive_, `authorized_changes`-bearing apply              |

   > For each, the bootstrap PUTs the configuration and then **reads the
   > protection rules back** to decide `PROTECTED` / `UNPROTECTED` — a successful
   > PUT is not evidence. This is create-or-update, so it also **repairs** an
   > environment GitHub already auto-created unprotected. If `gh` is unavailable
   > or unauthenticated the status is recorded `UNVERIFIED` (never silently
   > passed) and the run's final summary prints the exact commands to run.
   >
   > This is a **blocking pre-activation check**: do **not** set
   > `DEV_TF_BACKEND_READY=true` until **BOTH** environments verify as
   > `PROTECTED` — `development-infra-apply` with its `main`-only branch policy
   > and no reviewer, `development-infra-apply-recovery` with its `main`-only
   > policy and a non-empty `required_reviewers` rule. See
   > [MG-23 live acceptance & activation](./mg23-live-acceptance.md).

   The **prod** plan/read identity is granted least-privilege **`Reader`** at
   subscription scope plus **`Storage Blob Data Reader` on its own state
   container only** (`tfstate-prod`) — **container-scoped, not account-scoped**,
   so it cannot read `tfstate-dev` or anything else in the account. It has **no**
   apply role — an accidental apply under that identity fails closed. It is
   reached only from `infra-deploy-prod.yml`, which is `workflow_dispatch`-only
   behind the `production` environment and is **not** pull-request-reachable.

   > **There is no dev plan/read identity (MG-23).** The earlier design ran a
   > PR-time `terraform plan` against live dev state, which forced a
   > pull-request-reachable principal to hold read on `tfstate-dev` — and dev
   > state carries live IoT Hub SAS keys. MG-23 deleted that identity and its
   > environment outright: PR validation is credentialless, so the disclosure
   > path is closed **by construction** rather than by a reviewer gate. Retiring
   > the _live_ Azure and GitHub objects is a separate operator action —
   > **re-running this bootstrap does not remove them** — see the DECOMMISSION
   > section of
   > [MG-23 live acceptance & activation](./mg23-live-acceptance.md).

   Applying dev infrastructure is the separate, dedicated **infra-apply**
   identity's job (Contributor and a conditioned Role Based Access Control
   Administrator scoped **only** to `meatgeek-v2-dev-rg`, plus Storage Blob Data
   Contributor on `tfstate-dev`); publishing the app is the separate
   `AZURE_APP_DEPLOY_CLIENT_ID` identity's job (above). Three identities, three
   environments, three privilege levels. The fourth, the dev acceptance peer
   (HAR-61), holds no privilege at all and is described in its own section below.

3. **The dev web SPA registration and the acceptance test user (HAR-82)** — the
   Entra app the browser app signs in with (SPA platform, no secret) and a
   TOTP-enrolled member user for the live browser proof, whose password and
   TOTP key go to GitHub `development` secrets. The first run needs a person at
   a terminal for one browser sign-in. See
   [Dev web SPA registration and acceptance test user](#dev-web-spa-registration-and-acceptance-test-user-har-82).

4. **The dev iOS public-client registration (HAR-159)** — the Entra app the
   native iOS app signs in with (MSAL for iOS, public client, custom-scheme
   redirect, no secret). It publishes `DEV_IOS_CLIENT_ID` as a GitHub
   `development` variable. See
   [Dev iOS public-client registration](#dev-ios-public-client-registration-har-159).

5. **The dev Device telemetry app (#580)** — the one Entra app every Device's
   collector signs in as to send telemetry to Azure Monitor, and its service
   principal. No secret, no certificate, no role, no Graph permission:
   onboarding adds each Device's certificate. It publishes
   `DEV_DEVICE_TELEMETRY_CLIENT_ID` and `DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID`
   as GitHub `development` variables. See
   [Dev Device telemetry app](#dev-device-telemetry-app-580).

A **V1-safety guard** (`assert_v2_name`) refuses to operate on any name that is
not unambiguously `meatgeek-v2` / `meatgeekv2`, and explicitly rejects the known
V1 identifiers (`meatgeek-shared`, `meatgeekterraformstate`). This is the last
line of defense against a mistyped override pointing the bootstrap at V1.

### Wire the OIDC coordinates into GitHub

The script prints the non-secret coordinates to register as **GitHub
Environment** variables/secrets (one set per environment — the GitHub
Environments named `development` and `production`):

```
AZURE_CLIENT_ID             = <plan/read appId>        # `production` environment ONLY (MG-23)
AZURE_APP_DEPLOY_CLIENT_ID  = <app-deployment appId>   # distinct SP; CI/OIDC func-publish only
AZURE_INFRA_APPLY_CLIENT_ID = <infra-apply appId>      # `development-infra-apply` ONLY (MG-23)
AZURE_ACCEPTANCE_PEER_CLIENT_ID = <acceptance-peer appId> # `development` ONLY; zero Azure roles (HAR-61)
AZURE_TENANT_ID             = <tenantId>
AZURE_SUBSCRIPTION_ID       = <subscriptionId>
```

Three more are **repository** variables, which bootstrap sets itself for the
zero-role agent-verify identity (#723):

```text
AZURE_AGENT_VERIFY_CLIENT_ID = <agent-verify appId>
AZURE_AGENT_VERIFY_TENANT_ID = <tenantId>
AZURE_AGENT_VERIFY_SCOPE     = api://<dev API appId>/.default
```

These are identifiers, not secrets. The prod-activation wiring (enabling the
`production` environment secret + `PROD_DEPLOY_ENABLED`, and the **prod**
app-deployment identity) is tracked under **MG-25** and is out of scope for
MG-24.

### Wire the app-deploy SP object id into `dev.tfvars` (publish role)

The bootstrap also prints the app-deployment identity's **service principal
OBJECT ID** (distinct from its `appId`/client id above):

```
AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID = <app-deploy SP object id>
```

Set it in `environments/dev.tfvars` **before Step 4 (plan) / Step 6 (apply)**:

```hcl
app_deploy_principal_object_id = "<AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID>"
```

This is what lets the **single** greenfield apply create the Function App **and**
grant that identity `Website Contributor` scoped to the Function App alone **and**
`Storage Blob Data Contributor` on the Flex `deployment-package` blob container
(the write target for Flex OneDeploy), so `func publish` works immediately after
Step 6 — no post-apply grant, no bootstrap re-run. Leaving it empty still
validates and plans (both role assignments are skipped via `count`), but the
resulting Function App has nothing that can publish to it, so it is **required**
for a deployable dev environment. It is an identifier, not a secret.

### Simulated device registry grant — re-run bootstrap BEFORE setting `simulated_device_id` (HAR-39)

`main.tf` declares `azurerm_role_assignment.simulated_device_registry_contributor`:
`IoT Hub Registry Contributor` for the same app-deploy identity, scoped to the
IoT Hub alone. The dev live acceptance job runs as that identity, creates the
standing simulated device if it is missing, and fetches the device's connection
string at run time (masked, never stored). The grant is `count`-guarded on
**both** `simulated_device_id` and `app_deploy_principal_object_id`. It shipped
**off** in HAR-41; dev turned it on in HAR-42 (below), and `prod.tfvars` still
does not set `simulated_device_id`.

`IoT Hub Registry Contributor` is in
[`tf-managed-role-allowlist.tsv`](../../apps/infrastructure/bootstrap/tf-managed-role-allowlist.tsv)
(shipped with GUID `PENDING`), but the infra-apply identity's live ABAC condition
only learns a role when `bootstrap.sh` is re-run. So, in this order:

1. Re-run `./bootstrap.sh` as the operator. It resolves the role's GUID live and
   reconciles the condition in place. Commit the resolved allowlist it prints.
2. Only then set `simulated_device_id = "<device id>"` in
   `environments/dev.tfvars`.

Setting `simulated_device_id` before step 1 makes every `Apply Dev
Infrastructure` run on `main` fail with `AuthorizationFailed` on the role
assignment create.

**Done for dev (HAR-42).** The owner re-ran `bootstrap.sh` from `main`
(`e24e764`) on 2026-11-19. It resolved `IoT Hub Registry Contributor` to
`4ea46cd5-c1b2-4a8e-910b-273211f9ce47`, which is now committed in the allowlist,
and `dev.tfvars` sets `simulated_device_id = "meatgeek-dev-simulated-smoker"`, so
the dev grant is on. Prod still does not set it.

### Metrics workspace reader grant — re-run bootstrap BEFORE merging it (#881)

`main.tf` declares `azurerm_role_assignment.app_deploy_metrics_reader`:
`Monitoring Data Reader` for the app-deploy identity, scoped to the Azure Monitor
workspace (`<prefix>-amw`) alone. The iOS Live Proof workflow, logged in as that
identity, queries the workspace after the proof with the iOS alert rules' PromQL
(`apps/ios/scripts/sign-in-metrics.mjs`) to see its own sign-in counted. The
grant is `count`-guarded on `device_metrics_enabled` and
`app_deploy_principal_object_id`, which `dev.tfvars` already sets both of, so it
is on in dev from its merge; prod has no workspace.

`Monitoring Data Reader` is in
[`tf-managed-role-allowlist.tsv`](../../apps/infrastructure/bootstrap/tf-managed-role-allowlist.tsv)
(shipped with GUID `PENDING`). So, before the pull request that adds it merges,
re-run `./bootstrap.sh` as the operator from that branch: it resolves the role's
GUID live and reconciles the condition in place. Merging first makes `Apply Dev
Infrastructure` fail with `AuthorizationFailed` on the role assignment create.

### API device-twin writer grant — re-run bootstrap BEFORE setting `api_device_twin_writer_enabled` (HAR-56)

`main.tf` declares `azurerm_role_assignment.functions_iothub_twin_contributor`:
`IoT Hub Twin Contributor` for the Function App's system-assigned identity,
scoped to the IoT Hub alone. The API writes the active cook into device twin
desired properties under that identity, at the host published as
`IOTHUB_SERVICE_HOSTNAME`. The grant is `count`-guarded on the bool
`api_device_twin_writer_enabled`, which defaults to `false`. It shipped **off**
in HAR-56; dev turned it on in HAR-64 (below), and `prod.tfvars` still does not
set it.

`IoT Hub Twin Contributor` is in
[`tf-managed-role-allowlist.tsv`](../../apps/infrastructure/bootstrap/tf-managed-role-allowlist.tsv)
(shipped with GUID `PENDING`). As with the simulated device grant above, in this
order:

1. Re-run `./bootstrap.sh` as the operator. It resolves the role's GUID live and
   reconciles the condition in place. Commit the resolved allowlist it prints.
2. Only then set `api_device_twin_writer_enabled = true` in
   `environments/dev.tfvars`.

Setting it before step 1 makes every `Apply Dev Infrastructure` run on `main`
fail with `AuthorizationFailed` on the role assignment create.

**Done for dev (HAR-64).** The owner re-ran `bootstrap.sh` from `main` on
2026-11-20 for HAR-55. It resolved `IoT Hub Twin Contributor` to
`494bdba2-168f-4f31-a0a1-191d2f7c028c`, which is now committed in the allowlist,
and `dev.tfvars` sets `api_device_twin_writer_enabled = true`, so the dev grant
is on. Prod still does not set it.

### DPS CI enroller grant — re-run bootstrap BEFORE setting `dps_ci_enroller_enabled` (HAR-131)

`main.tf` declares `azurerm_role_assignment.dps_ci_enroller`: `Device
Provisioning Service Data Contributor` for the app-deploy identity, scoped to
the IoT Hub Device Provisioning Service alone, so CI can manage enrollments. The
grant is `count`-guarded on `dps_ci_enroller_enabled` (default `false`) **and**
`dps_enabled` **and** a non-empty `app_deploy_principal_object_id`. It shipped
**off** in HAR-131, in every tfvars.

`Device Provisioning Service Data Contributor` is in
[`tf-managed-role-allowlist.tsv`](../../apps/infrastructure/bootstrap/tf-managed-role-allowlist.tsv)
with GUID `dfce44e4-17b7-4bd1-a6d1-04996ec95633` (Microsoft's built-in roles
list; bootstrap still resolves it live and refuses a mismatch). In this order:

1. Re-run `./bootstrap.sh` as the operator, so the live ABAC condition learns
   the role.
2. Only then set `dps_ci_enroller_enabled = true` in `environments/dev.tfvars`.

Setting it before step 1 makes every `Apply Dev Infrastructure` run on `main`
fail with `AuthorizationFailed` on the role assignment create.

The DPS's own grant, `IoT Hub Registry Contributor` for the DPS identity on the
hub (`azurerm_role_assignment.dps_hub_registry_contributor`, on with
`dps_enabled`), needs no re-run: that role is already in the live condition
(HAR-42).

**Done for dev (HAR-137).** The owner re-ran `bootstrap.sh` from `main` on
2026-11-22. It finished with "Bootstrap complete" and printed no allowlist
change, so the committed GUID `dfce44e4-17b7-4bd1-a6d1-04996ec95633` stands, and
`dev.tfvars` now sets `dps_ci_enroller_enabled = true`, so the dev grant is on.
Prod still does not set it.

### APNs key signer grant — re-run bootstrap BEFORE setting `apns_key_signer_enabled` (#241)

`modules/apns-key-vault` declares `azurerm_role_assignment.signer`: `Key Vault
Crypto User` for the Function App's system-assigned identity, scoped to the
APNs Key Vault alone, so the API can sign its APNs provider token and can never
read or export the private key. The grant is `count`-guarded on
`apns_key_signer_enabled` (default `false`) and exists only where the vault does
(`apns_key_vault_enabled`, on in dev). It shipped **off** in #241, in every
tfvars.

`Key Vault Crypto User` is in
[`tf-managed-role-allowlist.tsv`](../../apps/infrastructure/bootstrap/tf-managed-role-allowlist.tsv)
with GUID `12338af0-0e69-4776-bea7-57ae8d297424` (Microsoft's built-in roles
list; bootstrap still resolves it live and refuses a mismatch). In this order:

1. Re-run `./bootstrap.sh` as the operator, from `main`, so the live ABAC
   condition learns the role.
2. Only then set `apns_key_signer_enabled = true` in `environments/dev.tfvars`.

Setting it before step 1 makes every `Apply Dev Infrastructure` run on `main`
fail with `AuthorizationFailed` on the role assignment create. The owner's own
one-off `Key Vault Crypto Officer` grant for importing the key is made by hand
and removed after the import; it is not Terraform's and needs no re-run. See
[APNs key: the Apple account and the dev Key Vault](./apns-key-vault.md).

### Dev acceptance peer identity — zero roles, second caller for HAR-55 (HAR-61)

**What it is.** A dedicated Entra app registration and service principal,
`meatgeek-v2-dev-acceptance-peer`, created by `bootstrap_acceptance_peer_identity`
in `bootstrap.sh`. It has no client secret. Its only credential is one GitHub
OIDC federated credential, `github-acceptance-peer-development`, on the
`<prefix>:environment:development` subject. That is the same subject the
app-deploy identity uses, because the dev acceptance job in
`.github/workflows/app-deploy-dev.yml` runs in the `development` environment.

**Why it exists.** Goal HAR-55 needs a live proof that a second caller, one that
does not own the simulated device, receives nothing from it over SignalR. Until
now CI had only one identity the dev API accepts (the app-deploy service
principal), so there was no second caller. The owner chose this option on the
HAR-55 card.

**Why it holds no roles.** Sharing one OIDC subject between two identities is
the MG-23 F8 defect: the identity a job gets is then decided only by the client
id it passes, so a one-line edit could swap a low-privilege identity for a
high-privilege one. The peer is safe to share `development` only because it has
no Azure privilege at all. Swapping app-deploy for the peer can only _reduce_
what the job can do. Bootstrap enforces both halves on every run:

- `assert_federated_environment_map` allows the peer to share
  `$APP_DEPLOY_ENVIRONMENT` and nothing else (the named constant
  `ACCEPTANCE_PEER_ENVIRONMENT`). A peer configured for any other environment,
  or any other identity sharing an environment, still aborts the run.
- `bootstrap_acceptance_peer_identity` lists the peer's role assignments across
  the subscription (`az role assignment list --assignee <sp object id> --all`)
  before it touches the federated credential, and aborts if there is even one.
  It never grants a role. If you ever see that abort, remove the assignments it
  names; do not work around the check.

The dev API admits the peer through Easy Auth's allowed client applications
list, not through any Azure role.

**After the bootstrap run** (the owner re-runs bootstrap once for this and for
the HAR-56 `IoT Hub Twin Contributor` allowlist row together):

1. The run prints a block headed `dev ACCEPTANCE PEER identity` containing:

   ```
   AZURE_ACCEPTANCE_PEER_CLIENT_ID = <appId>
   ```

   Set it as a **variable** (not a secret) on the GitHub `development`
   environment:

   ```bash
   gh variable set AZURE_ACCEPTANCE_PEER_CLIENT_ID --env development --body "<appId>"
   ```

2. Paste the emitted block (the client id and the federated subject line) into
   the HAR-55 card, so the follow-up issue can wire it up.

The follow-up issue, not bootstrap, then adds the same appId to
`functions_auth_allowed_client_app_ids` in `environments/dev.tfvars` and teaches
the acceptance job to sign in as the peer.

**Done for dev (HAR-64).** The 2026-11-20 run created the peer with appId
`62d55e23-b8e8-412f-bcd5-147674ec53bd`, and `dev.tfvars` now lists it in
`functions_auth_allowed_client_app_ids`, so Easy Auth accepts its app-only
token. Teaching the acceptance job to mint that token is a separate issue.

### Dev agent-verify identity — zero roles, the pipeline agents' dev API caller (#723)

**What it is.** A dedicated Entra app registration and service principal,
`meatgeek-v2-dev-agent-verify`, created by `bootstrap_agent_verify_identity` in
`bootstrap.sh`. It has no client secret. Its only credentials are two GitHub
OIDC federated credentials on the repository's own claims, not on any
environment:

| Credential                         | Federated subject              | Who can sign in as it                                   |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------- |
| `github-agent-verify-main`         | `<prefix>:ref:refs/heads/main` | a workflow run on `main` with no `environment:`         |
| `github-agent-verify-pull-request` | `<prefix>:pull_request`        | a workflow run on a pull request with no `environment:` |

Agent runs declare no environment, so these are what they present: an
`agent.yml` run (started by an issue or by hand, on `main`) presents the `main`
subject, and a run started by a pull request presents `pull_request`.
Bootstrap sets three **repository** variables (not environment variables: agent
runs have none), the names the agent runner reads to mint its token:
`AZURE_AGENT_VERIFY_CLIENT_ID` (its appId), `AZURE_AGENT_VERIFY_TENANT_ID` (the
tenant) and `AZURE_AGENT_VERIFY_SCOPE` (`api://<dev API appId>/.default`). The
scope needs the dev API registration, so this step runs after it.

**What it may do.** Call the dev API as itself, with an app-only token, once its
appId is in `functions_auth_allowed_client_app_ids`. It owns only the Devices
and Cooks it makes, so agent-made data stays apart from acceptance's and the
owner's. That is how the `verify-meatgeek` skill drives the real app from a
pipeline run.

**What it may not do.** Hold any Azure role, at any scope, or any Graph
permission. Either claim is reachable by any workflow on `main` and by any pull
request, so a role here would be that role for every pull request. Bootstrap
enforces this on every run:

- `assert_federated_environment_map` (via `assert_agent_verify_claims`) aborts
  with `ENVIRONMENT MAP COLLISION` unless `AGENT_VERIFY_CLAIMS` is exactly
  `ref:refs/heads/main pull_request`. `federated_agent_verify_subject` refuses to
  compose any other claim, an `environment:` one included. It never federates
  `development`, so the acceptance peer's federation rule is untouched.
- `bootstrap_agent_verify_identity` lists the identity's role assignments across
  the subscription (`az role assignment list --assignee <sp object id> --all`)
  before it touches the federated credentials, and aborts with
  `ENVIRONMENT MAP COLLISION` if there is even one. It never grants a role. Any
  other credential on the app is deleted.

**After the bootstrap run** (once, for dev):

1. The run prints a block headed `dev AGENT-VERIFY identity` with the three
   variables, and has already set them. Check them with
   `gh variable list --repo stevebargelt/meatgeekv2 | grep AZURE_AGENT_VERIFY_`
   (three lines).
2. A follow-up pull request adds the same appId to
   `functions_auth_allowed_client_app_ids` in
   `apps/infrastructure/environments/dev.tfvars`, so Easy Auth accepts its token.
   Until then the dev API rejects it.

### Dev app / API authentication registration (item 3)

To unblock the MG-21 **authenticated** smoke test, the bootstrap also provisions
a **separate dev Entra API auth registration** — distinct from the OIDC
plan/deploy apps above (do **not** reuse the deployment OIDC registration as the
app's user/API identity). It exposes the delegated scope `access_as_user`,
pre-authorizes the **calling** smoke-test client(s), lives in the single dev
tenant, and has **no client secret**. The script prints its coordinates:

```
DEV_API_CLIENT_ID   = <api appId>
DEV_API_TENANT_ID   = <tenantId>
DEV_API_APP_ID_URI  = api://<api appId>   # the audience Easy Auth validates
functions_auth_allowed_client_app_ids = ["04b07795-8ddb-461a-bbee-02f9e1bf7b46"]   # calling client(s) — allowed_applications, QUOTED HCL
```

`DEV_API_APP_ID_URI` is the value the Step 6a token-acquisition scope needs. It is
**not** a Terraform output — the dev API registration is created by `bootstrap.sh`
(Azure CLI), not by Terraform — so for an already-bootstrapped environment
re-derive it directly from the registration rather than re-running the bootstrap:

```bash
az ad app show --id <DEV_API_CLIENT_ID> --query 'identifierUris[0]' -o tsv
#   → api://<DEV_API_CLIENT_ID>
```

Populate `functions_auth_client_id` / `functions_auth_tenant_id` /
`functions_auth_allowed_audiences` in `environments/dev.tfvars` with these
values post-bootstrap so Easy Auth activates a **real** Entra identity provider
(until then the Function App stays default-deny). The operator
token-acquisition + authenticated-invocation procedure is in **Step 6a** below.

**Caller vs. callee — the corrected `allowed_applications` model (item 1).**
Easy Auth pins two DIFFERENT things:

- `client_id` + `allowed_audiences` identify the **API registration** (the
  callee) — the App ID URI a valid token's `aud` must match.
- `allowed_applications` validates the **CALLING client's** `appid`/`azp` claim —
  i.e. _which app minted the token_, never the API.

For the operator token flow below,
`az account get-access-token --scope "<App ID URI>/access_as_user"`, the caller
is the **Azure CLI public client** `04b07795-8ddb-461a-bbee-02f9e1bf7b46`. So
`functions_auth_allowed_client_app_ids` **defaults to that client** (override with
a dedicated dev client's app id), and the bootstrap **pre-authorizes** those
client id(s) for `access_as_user` (`SMOKE_TEST_CLIENT_IDS` →
`preAuthorizedApplications`) so acquisition needs no consent prompt. A token
minted by **any other client** — even with the correct audience — is **rejected**
by `allowed_applications`. Keep the tfvars list and `SMOKE_TEST_CLIENT_IDS` in
sync: the allowed caller and the pre-authorized caller must be the same set.

**Pre-authorization is merged, never replaced (HAR-82).** Three steps write
`api.preAuthorizedApplications`: this one (`SMOKE_TEST_CLIENT_IDS`), the dev
web SPA step below (the SPA's own appId) and the dev iOS step (the iOS app's
appId, HAR-159). Each reads the list already on the app, adds what it needs,
and PATCHes only if something changed, so a re-run of any step, in any order,
keeps the others' entries. Bootstrap never
**removes** a pre-authorized client. To drop one, edit the API registration's
_Expose an API → Authorized client applications_ in the portal.

### Dev web SPA registration and acceptance test user (HAR-82)

The web app (`https://meatgeekv2-web.vercel.app`) signs people in with Entra,
and the live acceptance proof signs in from Playwright as a test user.
`bootstrap_dev_web_registration` creates both, right after the API registration.

**What it creates (create-if-absent, converged on every run):**

| Object                                                                | Shape                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App registration `meatgeek-v2-dev-web` (override: `DEV_WEB_APP_NAME`) | Single tenant (`AzureADMyOrg`). **SPA** platform only, redirect URIs exactly `https://meatgeekv2-web.vercel.app` and `http://localhost:3000`, plus each with `/silent-renew.html` for MSAL's silent-renew iframe (auth code + PKCE). No `web`/`publicClient` redirect URIs, implicit grant off. **No client secret, no certificate**: a read-back on every run aborts if one has been added. |
| Its permissions                                                       | The dev API's `access_as_user` (pre-authorized on `meatgeek-v2-dev-api`, so no consent) and Microsoft Graph `openid`, `profile`, `offline_access`, admin-consented tenant-wide by an `AllPrincipals` grant. Neither the owner nor the test user sees a consent prompt.                                                                                                                       |
| Its service principal                                                 | Needed for the consent grant.                                                                                                                                                                                                                                                                                                                                                                |
| User `meatgeek-dev-acceptance@<default domain>`                       | Member, display name `MeatGeek dev acceptance`, no forced password change. The domain is the tenant's default verified domain, read from Graph. Bootstrap aborts if the user holds **any** Azure role assignment or Entra directory role: its credentials live in GitHub secrets.                                                                                                            |

**What it writes to the GitHub `development` environment:**

| Name                          | Kind     | When                                                                                                                                                                                     |
| ----------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCEPTANCE_USER_PASSWORD`    | secret   | When the user is created, or with `RESET_ACCEPTANCE_USER_PASSWORD=1`. A random 32-character password, piped to `gh secret set` on stdin. It is never in a command line and never logged. |
| `ACCEPTANCE_USER_TOTP_SECRET` | secret   | During the one-time enrolment below.                                                                                                                                                     |
| `DEV_WEB_CLIENT_ID`           | variable | Every run, if it differs. The SPA's appId.                                                                                                                                               |
| `ACCEPTANCE_USER_UPN`         | variable | Every run, if it differs.                                                                                                                                                                |

**With them, for the iOS live proof (#1093):** in the run that writes both a
new password and a new TOTP key (the create path at a terminal, or both reset
flags below), bootstrap also makes the iOS device `<simulated_device_id>-ios`
(from `environments/dev.tfvars`) a new identity with `simdevice identity init`,
built with Go, and writes:

| Name                         | Kind                                                    | Holds                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LIVE_PROOF_ENV`             | secret on `live-proof` (created if missing, any branch) | `ACCEPTANCE_USER_UPN`, `ACCEPTANCE_USER_PASSWORD`, `ACCEPTANCE_USER_TOTP_SECRET`, `IOS_DEVICE_KEY_B64` as `KEY=value` lines, on stdin. No value of it is printed. |
| `LIVE_PROOF_DEVICE_CERT_B64` | variable on `development`                               | The device's certificate (base64 of the PEM), which the live proof's resolve step enrols.                                                                         |

A run that writes a new password but no TOTP key (a password reset of a user
that already has one, or any run with no terminal) still writes the password,
but leaves `LIVE_PROOF_ENV` and the certificate as they were and warns that a
reset of both is needed. A run at a terminal that is about to generate a
password (creating the user, or `RESET_ACCEPTANCE_USER_PASSWORD=1`) with no Go
on `PATH` (and no `LIVE_PROOF_SIMDEVICE` binary) stops before it writes the
acceptance user's secrets.

`gh` must be authenticated for this step; it aborts before creating anything
otherwise, so there is never a user whose password nobody holds.

**One-time TOTP enrolment (interactive).** The tenant has security defaults on,
so the user must register MFA, and Playwright needs the TOTP key to produce
codes. Bootstrap runs the enrolment when the `development` environment has no
`ACCEPTANCE_USER_TOTP_SECRET`, when the user was just created, or with
`RESET_ACCEPTANCE_USER_TOTP=1`. Run bootstrap **from a terminal** for this:

1. Bootstrap prints the steps and the user's password. **The password is shown
   once**, and only in this step. GitHub secrets cannot be read back.
2. Open a **private** browser window at
   `https://mysignins.microsoft.com/security-info` and sign in as the UPN.
3. When asked to set up Microsoft Authenticator, choose **I want to use a
   different authenticator app**, then **Next**, then **Can't scan image?**.
4. Copy the **secret key** and paste it at bootstrap's prompt. The input is
   hidden (`read -rs`). Bootstrap strips spaces, upper-cases it, checks it is
   base32 (A–Z, 2–7) of at least 16 characters, and writes it to
   `ACCEPTANCE_USER_TOTP_SECRET` on stdin. You get three attempts.
5. Finish the browser wizard: add the same key to any authenticator app (or run
   `oathtool --totp -b '<key>'`) and enter the 6-digit code it shows.

With no TTY (CI, a piped run), bootstrap skips the enrolment with a warning
naming `ACCEPTANCE_USER_TOTP_SECRET` and still exits 0. If enrolment is needed
but this run did not generate the password (the user already existed), it shows
nothing and asks you to re-run with `RESET_ACCEPTANCE_USER_PASSWORD=1`.

**Reset flags.**

```bash
# New password: sets it on the user and rewrites ACCEPTANCE_USER_PASSWORD, nothing else.
RESET_ACCEPTANCE_USER_PASSWORD=1 ./bootstrap.sh

# Re-enrol TOTP (e.g. the authenticator was removed). The enrolment sign-in needs
# the password, so reset both together:
RESET_ACCEPTANCE_USER_PASSWORD=1 RESET_ACCEPTANCE_USER_TOTP=1 ./bootstrap.sh
```

Before re-enrolling, delete the old authenticator method from the user
(_Entra admin center → Users → MeatGeek dev acceptance → Authentication methods_),
otherwise the sign-in asks for a code from it.

**After the run.** The summary block headed `dev WEB SPA registration` prints
`DEV_WEB_CLIENT_ID`, `ACCEPTANCE_USER_UPN`, and the line for
`apps/web/public/config.json`:

```
"clientId": "<DEV_WEB_CLIENT_ID>"
```

Bootstrap does not edit that file. A follow-up issue sets it, together with the
Easy Auth `functions_auth_allowed_client_app_ids` entry in
`environments/dev.tfvars` and CORS for the web origin.

### Dev iOS public-client registration (HAR-159)

The native iOS app signs people in with MSAL for iOS in the system browser
(authorization code + PKCE). A native app is a public client with a
custom-scheme redirect, so it gets its own registration.
`bootstrap_dev_ios_registration` creates it, right after the web SPA step (and
so after the API registration it depends on).

**What it creates (create-if-absent, converged on every run):**

| Object                                                                | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App registration `meatgeek-v2-dev-ios` (override: `DEV_IOS_APP_NAME`) | Single tenant (`AzureADMyOrg`). **Public client** platform only, exactly one redirect URI, `msauth.com.meatgeek.ios://auth` (the constant `DEV_IOS_REDIRECT_URIS`; not overridable, a redirect URI is a security decision made in a reviewed commit). No `spa`/`web` redirect URIs, implicit grant off, `isFallbackPublicClient: true`. **No client secret, no certificate**: a read-back on every run aborts if one has been added. Two registrations with the name abort the run before anything changes. |
| Its permissions                                                       | The same as the web SPA: the dev API's `access_as_user` (pre-authorized on `meatgeek-v2-dev-api`, merged with the other callers) and Microsoft Graph `openid`, `profile`, `offline_access`, admin-consented tenant-wide by its own `AllPrincipals` grant.                                                                                                                                                                                                                                                   |
| Its service principal                                                 | Needed for the consent grant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**What it writes to the GitHub `development` environment:**

| Name                | Kind     | When                                           |
| ------------------- | -------- | ---------------------------------------------- |
| `DEV_IOS_CLIENT_ID` | variable | Every run, if it differs. The iOS app's appId. |

`gh` must be authenticated for this step; it aborts before creating anything
otherwise.

**After the run.** The summary block headed `dev iOS public-client
registration` prints `DEV_IOS_CLIENT_ID` beside `DEV_WEB_CLIENT_ID`. The
Function App's Easy Auth `allowed_applications`
(`functions_auth_allowed_client_app_ids` in `environments/dev.tfvars`) must
include `DEV_IOS_CLIENT_ID`, or the API rejects the app's tokens. Bootstrap
does not edit that file; the dev id (`b422c945-cb04-4d97-a816-3f20eb54176b`)
is in `environments/dev.tfvars` as caller 5 (HAR-163).

### Dev Device telemetry app (#580)

Every Device runs an OpenTelemetry Collector that exports traces, metrics and
logs straight to Azure Monitor, signed in to Entra as one shared app with a
certificate of its own ([ADR 0022](../adr/0022-edge-telemetry-reaches-azure-monitor-through-native-otlp.md)).
`bootstrap_dev_device_telemetry_registration` creates that app, right after the
iOS step.

**What it creates (create-if-absent):**

| Object                                                                                                                                                     | Shape                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App registration `meatgeek-v2-dev-device-telemetry` (the constant `DEV_DEVICE_TELEMETRY_APP_NAME`; not overridable, onboarding finds the app by this name) | Single tenant (`AzureADMyOrg`). No redirect URI, no API permission, no federated credential. **No client secret**: a read-back on every run aborts if one has been added, naming its keyId. Two apps with the name abort the run before anything changes. |
| Its service principal                                                                                                                                      | The principal Terraform grants Monitoring Metrics Publisher on the DCR. Bootstrap grants it no role.                                                                                                                                                      |

**What it never creates.** No certificate: onboarding (operator-run, has
Graph) adds one per Device, named by Device id, and `revoke-device.sh` removes
it. Bootstrap never lists them for removal, so a re-run keeps every Device's
certificate. CI's apply identity gets no Graph permission for this app
([ADR 0017](../adr/0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md)):
Terraform reads the object id from `dev.tfvars`, never from Graph.

**What it writes to the GitHub `development` environment:**

| Name                                       | Kind     | When                                                                          |
| ------------------------------------------ | -------- | ----------------------------------------------------------------------------- |
| `DEV_DEVICE_TELEMETRY_CLIENT_ID`           | variable | Every run, if it differs. The app's appId, which the collector signs in with. |
| `DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID` | variable | Every run, if it differs. The service principal's object id.                  |

`gh` must be authenticated for this step; it aborts before creating anything
otherwise.

**After the run.** The summary block headed `dev Device telemetry app` prints
both ids and the line for `environments/dev.tfvars`:

```hcl
device_telemetry_principal_object_id = "<DEV_DEVICE_TELEMETRY_PRINCIPAL_OBJECT_ID>"
```

The variable accepts only an empty string or a bare GUID. Bootstrap does not
edit `dev.tfvars`: put the printed id on that line there (dev's is set; change
it only if bootstrap recreates the app). While it is empty, `modules/native-otlp` skips the app's Monitoring Metrics Publisher grant
on the DCR, and every Device's telemetry is rejected (#581).

---

## Part 2 — Greenfield DEV plan/apply proof (MG-24 10-step acceptance)

This is the operator's out-of-pipeline acceptance for MG-24. It creates the
complete V2 dev stack from empty state and captures evidence. Run it once the
bootstrap (Part 1) has completed.

Set up a directory to collect evidence:

```bash
cd apps/infrastructure
mkdir -p /tmp/mg24-evidence
```

### Step 1 — Start from nothing

Confirm there are **no** V2 dev resources and the remote dev state is empty
(a fresh `meatgeek-v2/dev.tfstate` blob, or none yet). Do not proceed if a prior
V2 dev environment already exists — this proof is for greenfield creation.

### Step 2 — Delete any local state (MANDATORY pre-init)

Stale on-disk state is V1-bound and must never reach the V2 remote backend.
Delete it **before** the first init:

```bash
rm -f terraform.tfstate terraform.tfstate.backup
rm -rf .terraform
```

> **No `terraform.tfstate` is tracked or present in the repo** — the tree is
> clean of local state, and `tf-static-checks.sh` check 5 fails CI on **any**
> `*.tfstate` on disk (tracked, untracked, or git-ignored). This step is a
> defensive pre-init hygiene step: if a prior local run left an on-disk state
> file, it is V1-bound and must be removed **before** the first init so it can
> never reach the V2 remote backend. There is no committed legacy state to
> delete.

### Step 3 — Clean init against the per-environment remote backend

The state-account name is **not** in `backend-dev.hcl`; derive it from the
subscription id and inject it as an extra `-backend-config` (single source of
truth: `scripts/state-account-name.sh`). `ARM_SUBSCRIPTION_ID` must already be
exported (see Prerequisites):

```bash
terraform init -reconfigure \
  -backend-config=environments/backend-dev.hcl \
  -backend-config="storage_account_name=$(scripts/state-account-name.sh "$ARM_SUBSCRIPTION_ID")"
```

- **Never add `-migrate-state`.** A clean init binds the empty
  `meatgeek-v2/dev.tfstate` key (in the `tfstate-dev` container) with no
  migration of local state.
- `-reconfigure` is required when switching environments (dev ↔ prod) so the
  backend is re-bound to the new state key/container rather than reusing a
  cached one.
- The injected `storage_account_name` matches the account the bootstrap created
  from the **same** derivation, so init can never bind a divergent account name.
- **Do not substitute `nx run infrastructure:init --args="--env=dev"` here.** The Nx `init`
  wrapper runs `terraform init -reconfigure -backend-config=environments/backend-dev.hcl`
  **without** the derived `storage_account_name`, so it cannot bind the remote
  backend on its own — run the `terraform init` above (both `-backend-config`
  flags) directly. Once the backend is bound, `nx plan` / `nx apply` operate
  against it normally.

### Step 4 — Plan the complete stack

> **First set `app_deploy_principal_object_id` in `environments/dev.tfvars`**
> (the bootstrap-emitted `AZURE_APP_DEPLOY_PRINCIPAL_OBJECT_ID` — see "Wire the
> app-deploy SP object id into `dev.tfvars`" above). With it set, this plan
> includes the `Website Contributor` role assignment on the Function App, so the
> single apply below leaves the app immediately publishable. Left empty the plan
> still succeeds (the assignment is skipped) but the resulting app cannot be
> published to.

```bash
terraform plan -var-file=environments/dev.tfvars -out=tfplan \
  | tee /tmp/mg24-evidence/dev-plan-1.txt
```

The plan must propose the **complete** V2 dev stack — resource group,
Log Analytics + Application Insights, IoT Hub, the **V2-owned** Cosmos account
(not the V1 shared account), Azure Functions (including the Function App
`meatgeek-v2-dev-func`), SignalR, and monitoring. With
`app_deploy_principal_object_id` set, it also includes the app-deploy identity's
`Website Contributor` role assignment scoped to that Function App. Nothing should
reference V1.

### Step 5 — Human plan review

A human reviews the plan for **scope** (only expected V2 resources), **security**
(no V1 adoption, no hardcoded subscription id, connection strings handled
sanely), and **cost** (SKUs/throughput/retention match `dev.tfvars`). Do not
apply without this review.

### Step 5a — REQUIRED fail-closed secret inspection (pre-apply gate)

**This is a hard gate — do NOT apply until it exits 0.** Before any apply, run
the fail-closed plan/state inspection over the **binary plan** produced in
Step 4. It parses `terraform show -json`, walks every resource across the root
and all child modules plus every root output, and **EXITS NONZERO** if any
prohibited credential VALUE reached a Function App `app_setting` or an output
(connection string / SAS / account|access|primary key / a bare instrumentation
key). It also inspects the **inherent computed key attributes** of the data
services and accepts a residual only when auth cannot use it: the full AI
connection string in a Function App telemetry sink — its `app_settings` map or
its Flex `site_config` block (the AI string is wired via the native
`site_config.application_insights_connection_string` field, not an app setting) —
**only** when `azurerm_application_insights` sets
`local_authentication_enabled = false`; the
inherent key of a Cosmos / SignalR / Event Hubs namespace resource
**only** when that resource disables local/key auth
(`local_authentication_enabled = false` / `local_auth_enabled = false` /
`local_authentication_enabled = false`); for the **azapi-managed** Functions storage
account (`Microsoft.Storage/storageAccounts`) it makes a **positive assertion that
the azapi body sets `allowSharedKeyAccess = false`** — otherwise it is a
**VIOLATION** (a live in-state key); and `azurerm_iothub` keys
as the **acknowledged exception** (accepted with a note — device SAS auth kept).
It also
fails closed on any operational failure (no `jq`, unparseable JSON, no input) —
an inspection that cannot run must not report success.

```bash
scripts/tf-plan-secret-inspection.sh tfplan \
  | tee /tmp/mg24-evidence/dev-secret-inspection-plan.txt
echo "inspection exit: ${PIPESTATUS[0]}"   # MUST be 0 before proceeding
#   equivalently:  terraform show -json tfplan | scripts/tf-plan-secret-inspection.sh
```

The gate unions every sink across `.planned_values`, `.resource_changes[].change.after`
(the per-resource plan deltas — where a **computed / known-after-config** secret
VALUE can first appear, which a `planned_values`-only scan would miss), and outputs.

**Run it TWICE — plan AND post-apply state (REQUIRED).** A pre-apply plan cannot
inspect `after_unknown` values (unknown until apply), so those are a blind spot at
plan time. After the apply (Step 6) re-run the SAME gate against the concrete
`terraform show -json` STATE, where every value is materialized:

```bash
# Post-apply (after Step 6): inspect the real STATE — after_unknown is now concrete.
terraform show -json | scripts/tf-plan-secret-inspection.sh \
  | tee /tmp/mg24-evidence/dev-secret-inspection-state.txt
echo "state inspection exit: ${PIPESTATUS[0]}"   # MUST also be 0
```

Both runs **must exit 0**. This **replaces** the old always-green README one-liner
(a `terraform show -json` result fed into `grep` and neutralized with a trailing
`or-echo` — which swallowed its own failure and could never block an apply). If
either inspection reports a violation, **stop**: a runtime credential is
materializing into state. `tf-static-checks.sh` check 12 fails the build if this
runbook/README stops documenting it as the required pre-apply step, and under
MG-23 the script itself is an **executed** CI gate rather than a documented
intention, in **both** workflows and in two different ways:

- **`infra-apply-dev.yml`** runs the real gate **twice** on the real apply — on
  the **saved plan** before the apply, and on the resulting **state** after it.
  This is the load-bearing execution: it is the only place the script sees an
  actual dev plan, because there is no PR-time plan any more.
- **`ci.yml` (`lint-and-test`, the `api-interfaces` leg)** runs it only as
  **fixture regressions** — the credentialless PR path has no plan and no state
  to inspect, so what it proves is that the gate still fails **closed** on the
  crafted fixtures (missing tools, invalid JSON, unexpected schema, temp-file
  failure) and still **passes** a valid empty `resource_changes` array. A gate
  that silently started exiting 0 would be caught here, pre-merge, without any
  credential. Note the job: the Jest suite shells out to
  `scripts/fixtures/run-flex-secret-gate-fixtures.sh` (bash _and_ dash), so the
  secret-gate regression lives in `lint-and-test`, **not** in
  `validate-infrastructure` — that job runs the _destroy-guard_ fixtures
  (`run-destroy-guard-fixtures.sh`). Both jobs gate the merge through `check`.

### Step 6 — Apply (greenfield creation — operator-run)

> This step creates the dev stack for the first time, which is an operator
> action by design. **Steady-state** dev applies are CI-run under MG-23; once
> the stack exists, changes go through a PR and merge to `main`, not through
> this command. See [MG-23 live acceptance & activation](./mg23-live-acceptance.md).

```bash
terraform apply tfplan | tee /tmp/mg24-evidence/dev-apply.txt
```

Apply must successfully **create** the complete V2 dev infrastructure, including
the Function App. Confirm the Function App name equals the Terraform output —
this is the single source of truth the deploy consumes:

```bash
terraform output -raw function_app_name   # → meatgeek-v2-dev-func-<suffix>
```

The Function App name now carries the global-uniqueness suffix (item 9); it is
still the single source of truth the app deploy consumes.

Because `app_deploy_principal_object_id` was set (Step 4), this **same** apply
also granted the app-deployment identity `Website Contributor` on that Function
App. This is the **automated/CI publish path** — the OIDC
`AZURE_APP_DEPLOY_CLIENT_ID` SP that `app-deploy-prod.yml` (and, when MG-23 lands,
the dev `app-deploy` workflow) uses to `nx deploy api` / `func publish`. That SP
is **OIDC-only** (no client secret, no local `az login`), so you do **not**
publish as it from your machine — the manual MG-21 dev proof publishes as your own
dev identity (Step 6a). Confirm the CI-path assignments exist — both the
Function-App `Website Contributor` and the Flex deployment-container `Storage Blob
Data Contributor`:

```bash
# These two are read-only, but an EMPTY id here still buys a false green: the
# listing falls back to a broader scope and can print the same SP object id from
# an unrelated assignment, which reads exactly like the grant you were checking
# for. Assert the id, then look.
FUNC_ID="$(terraform state show module.azure_functions.azapi_resource.function_app | awk '/^ *id /{print $3; exit}')"
[ -n "$FUNC_ID" ] || echo "UNVERIFIED: FUNC_ID unresolved — the listing below would not be scoped to the Function App." >&2
if [ -n "$FUNC_ID" ]; then
  az role assignment list --scope "$FUNC_ID" \
    --query "[?roleDefinitionName=='Website Contributor'].principalId" -o tsv
fi
#   → the app-deploy SP object id (== app_deploy_principal_object_id)

# Flex OneDeploy write-path: the same SP on the deployment-package container.
# The functions storage account is the azapi control-plane resource, not azurerm.
STORAGE_ID="$(terraform state show module.azure_functions.azapi_resource.functions_storage | awk '/^ *id /{print $3; exit}')"
if [ -n "$STORAGE_ID" ]; then
  az role assignment list \
    --scope "${STORAGE_ID}/blobServices/default/containers/deployment-package" \
    --query "[?roleDefinitionName=='Storage Blob Data Contributor'].principalId" -o tsv
else
  echo "UNVERIFIED: STORAGE_ID unresolved — this check did not run." >&2
fi
#   → the app-deploy SP object id (== app_deploy_principal_object_id)
```

### Step 6a — Publish the app, then run the authenticated smoke test (unblocks MG-21)

The MG-21 dev integration proof has two parts, **both run manually by the operator
using the operator's own authenticated dev session** — _not_ the app-deploy OIDC
service principal: first **publish** the packaged Functions artifact to the dev
Function App, then run an **authenticated smoke test** against it.

> **Why not the app-deploy SP?** The `AZURE_APP_DEPLOY_CLIENT_ID` identity is
> **OIDC-only** — it has **no client secret and no local `az login` path**, so
> there is no way to run `func publish` / `nx deploy api` **as it** from a local
> machine. It is the **automated/CI** publish identity (exercised for real when
> MG-23's dev `app-deploy` workflow lands); the `Website Contributor` grant
> confirmed in Step 6 is what enables **that** path. Do **not** try to "publish as
> the app-deploy SP" locally — the manual proof publishes as **you**.

**Publish as your own dev identity.** You are already `az login`-ed as your dev
identity from the bootstrap/apply. That identity needs publish rights on the dev
Function App — either you already have them (e.g. Contributor/Owner on the dev
resource group), **or** temporarily assign yourself `Website Contributor` scoped
to the dev Function App:

```bash
FUNC="$(terraform output -raw function_app_name)"
FUNC_ID="$(terraform state show module.azure_functions.azapi_resource.function_app | awk '/^ *id /{print $3; exit}')"

# Only if you don't already have publish rights on the dev FA:
ME="$(az ad signed-in-user show --query id -o tsv)"

# NEVER let an empty id reach `--scope`. `terraform state show` fails — wrong
# directory, backend not initialised, resource not yet applied — and `awk` still
# exits 0, so $FUNC_ID is silently empty. An empty `--scope` is not "no scope" to
# the CLI: it is absent, and the scope then falls back to a broader default. At
# best the command errors; at worst you have granted yourself Website
# Contributor across the whole subscription instead of one Function App. The
# check is the branch, not a warning above it.
if [ -n "$ME" ] && [ -n "$FUNC_ID" ]; then
  az role assignment create --assignee-object-id "$ME" \
    --assignee-principal-type User \
    --role "Website Contributor" --scope "$FUNC_ID"
else
  echo "REFUSING: ME='$ME' FUNC_ID='$FUNC_ID' — resolve both before granting anything." >&2
fi

# Flex OneDeploy writes the package ZIP to the deployment-package blob container
# under YOUR identity, so you also need Blob Data write there (Contributor/Owner
# on the RG does NOT include the storage data plane). Grant it if you lack it
# (the functions storage account is the azapi control-plane resource, not azurerm):
STORAGE_ID="$(terraform state show module.azure_functions.azapi_resource.functions_storage | awk '/^ *id /{print $3; exit}')"
# Same rule, and the interpolation hides it better: an empty $STORAGE_ID still
# produces a NON-empty scope string ("/blobServices/default/containers/…") that
# names no account at all.
if [ -n "$ME" ] && [ -n "$STORAGE_ID" ]; then
  az role assignment create --assignee-object-id "$ME" \
    --assignee-principal-type User \
    --role "Storage Blob Data Contributor" \
    --scope "${STORAGE_ID}/blobServices/default/containers/deployment-package"
else
  echo "REFUSING: ME='$ME' STORAGE_ID='$STORAGE_ID' — resolve both before granting anything." >&2
fi
```

Then publish the packaged artifact to the dev Function App **as yourself**. On
Flex this is **OneDeploy** — Core Tools uploads the package ZIP to the
`deployment-package` blob container (MI-authenticated); there is no Kudu
zip-deploy and no `WEBSITE_RUN_FROM_PACKAGE`:

```bash
# Build + publish the API package — the Nx target CI runs, invoked locally under
# your own dev session (NOT the app-deploy OIDC SP):
npx nx deploy api --functionApp="$FUNC"
#   … or the raw Core Tools publish against the built package:
#   func azure functionapp publish "$FUNC"
```

This proves the packaged artifact deploys to the MG-24-created dev Function App
(Flex, Node 24, West US 2). Capture the publish output as evidence.

**Then run the authenticated smoke test.** The Function App is **default-deny**
with Easy Auth bound to the dev Entra API registration (Step "Dev app / API
authentication registration"). Once `environments/dev.tfvars` carries the
`functions_auth_*` values and the apply has activated the provider, acquire a
delegated user token for the API's audience — with the **same** dev session — and
invoke the app. **Never log or paste the raw token** — capture only the HTTP
status.

```bash
FUNC="$(terraform output -raw function_app_name)"

# The dev API App ID URI is the audience Easy Auth validates. It is emitted by
# the bootstrap as DEV_API_APP_ID_URI, but the dev API registration is NOT
# Terraform-managed (it is created by bootstrap.sh via the Azure CLI), so there
# is NO `terraform output` for it. Re-derive it straight from the registration —
# no bootstrap re-run, no hand-typed placeholder:
API_APP_ID="$(az ad app list --display-name meatgeek-v2-dev-api --query '[0].appId' -o tsv)"
APP_ID_URI="$(az ad app show --id "$API_APP_ID" --query 'identifierUris[0]' -o tsv)"
#   → api://<DEV_API_CLIENT_ID>  (equals the emitted DEV_API_APP_ID_URI)

# `/api/devices` is a real, idempotent GET route (function getDevices in
# apps/api/src/main.ts). A GET health/cosmos route also exists (MG-51,
# apps/api/src/functions/health/cosmos-health.ts) but sits behind the SAME
# platform-layer Easy Auth gate as every other route — there is still no
# anonymous carve-out on this Function App — so it does not change the
# no-token / wrong-audience behaviour under test here; devices is used below
# because it is the route this procedure was already written against.
# getDevices lists the CALLER's devices: the owner comes only from the Easy Auth
# principal, never from a query parameter or header (HAR-20 / MG-80). A valid
# token therefore gets 200 with `{ "devices": [...] }` (possibly empty). All
# three calls hit the same URL so the only variable is the token.
DEVICES_URL="https://${FUNC}.azurewebsites.net/api/devices"

# 1. No token → MUST be rejected (default-deny proven). Easy Auth rejects at the
#    platform layer BEFORE the function runs — the rejection is purely the
#    missing token:
curl -s -o /dev/null -w '%{http_code}\n' "$DEVICES_URL"
#   → 401/403

# 2. Acquire a delegated user token for the API audience (interactive az user):
TOKEN="$(az account get-access-token \
  --scope "$APP_ID_URI/access_as_user" \
  --query accessToken -o tsv)"

# 3. Valid token, correct audience → MUST be 2xx:
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ${TOKEN}" \
  "$DEVICES_URL"
#   → 200

# 4. Wrong audience → MUST be rejected (401/403). Acquire a token for a DIFFERENT
#    scope (e.g. ARM) and confirm Easy Auth rejects it BEFORE the function runs
#    (exactly like step 1):
WRONG="$(az account get-access-token --resource https://management.azure.com/ --query accessToken -o tsv)"
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer ${WRONG}" \
  "$DEVICES_URL"
#   → 401/403
```

Capture the three status codes (no-token 401, valid-token 2xx, wrong-audience
rejected) — plus the Function **invocation log** entry for the authenticated call
(e.g. `az webapp log tail --name "$FUNC" --resource-group meatgeek-v2-dev-rg`, or
the invocation from the portal/Application Insights) — as the MG-21
authenticated-smoke evidence — **redact the token from every log**. Actual token acquisition and invocation require the live dev tenant,
the populated `functions_auth_*` values, and a deployed app, so this step is
**static-validated, operationally-unverified (operator live run)**.

> **Wrong CALLING CLIENT is also rejected (item 1).** `allowed_applications`
> validates the token's `appid`/`azp` (the caller), so a token minted by a client
> NOT in `functions_auth_allowed_client_app_ids` — even with the correct
> `access_as_user` audience — is rejected at the platform layer. Step 3 succeeds
> only because the Azure CLI public client
> (`04b07795-8ddb-461a-bbee-02f9e1bf7b46`) is both allowed and pre-authorized. To
> demonstrate caller-pinning, acquire the same-scope token from a client that is
> NOT in the allowlist (e.g. a second app registration) and confirm a 401/403.

> **Cosmos health check (MG-51, re-platformed onto the shared adapter by
> MG-59) — not yet run live.** `GET health/cosmos`
> (`apps/api/src/functions/health/cosmos-health.ts`) reaches Cosmos through the
> SAME shared adapter every cooks handler uses (`getCosmosAdapter`) — it no
> longer builds its own client or hand-rolls a managed-identity token fetch —
> and performs a metadata read of BOTH the `COSMOSDB_DATABASE_NAME` database
> AND the `COSMOSDB_COOKS_CONTAINER_NAME` cooks container this bootstrap wires
> above: 200 when the account is reachable, the identity holds its data-plane
> role, **and** the configured database and cooks container both exist; 503
> otherwise. It exists because the IoT Hub ingest path and this API path share
> no code — a receiver-side check driven through IoT telemetry can read green
> while the API is pointed at a database that does not exist, which is exactly
> the defect MG-51 fixed, and MG-59 removed the last way this probe could still
> drift from the handlers by routing both through one adapter. Treat it the
> same way as the rest of this step: it has unit and integration coverage
> against a stubbed Cosmos client, but **no live 200 has been observed** —
> there is no automated dev app-deploy workflow yet (**MG-36**, still open), so
> nothing has published this build to a live Function App to call it against.
> Once MG-36 (or a manual publish, as above) lands a build, `curl` this route
> with the same delegated token as the devices call and record the status code
> as the check to run **after** the next dev apply and deploy — not as a
> result already in hand. The response body deliberately carries neither the
> account endpoint, the database name, nor the container name, healthy or
> not: a 503 reports one of four fixed codes
> (`cosmos_database_name_not_configured`, `cosmos_account_endpoint_not_configured`,
> `cosmos_cooks_container_not_configured`, `cosmos_probe_failed`) plus, only
> for a probe failure, the dependency's numeric status — 404 the configured
> database or cooks container is absent, 403 the identity lacks its
> data-plane role, 401 its token was refused — never the dependency's error text.
> The Function App log line carries the same two fields and nothing more. Do not
> read an empty body as a broken check; that redaction is the fix a prior
> review round of MG-51 hardened it with.

### Step 6b — Subscription spend alert (operator, after the first apply; #225)

The stack cannot create the subscription budget: the CI apply identity is scoped
to `meatgeek-v2-dev-rg` (`manage_subscription_budget = false`). This script owns
it instead. Run it as a subscription Owner once the dev action group
`meatgeek-v2-dev-alerts` exists, and again whenever the monthly credit changes:

```bash
MONTHLY_CREDIT=<the subscription's monthly credit> \
  bash apps/infrastructure/scripts/subscription-spend-alert.sh ensure
bash apps/infrastructure/scripts/subscription-spend-alert.sh check-state   # live state, exit 0 = Enabled
```

What it creates, how to prove it fires, and what to do when it does:
[observability, Budgets](../monitoring/observability.md#budgets).

### Step 7 — Second plan is a NO-OP

```bash
terraform plan -var-file=environments/dev.tfvars \
  | tee /tmp/mg24-evidence/dev-plan-2-noop.txt
```

This **must** report `No changes. Your infrastructure matches the
configuration.` A non-empty second plan means non-deterministic config (e.g.
`timestamp()`-driven drift) — investigate before continuing. The known cause was
the monitoring module's budget `start_date`, which used
`formatdate("YYYY-MM-01…", timestamp())` and silently recomputed to the current
month on every plan — so a second plan **across a month boundary** was not a
no-op. That is fixed (MG-24 item 7): the start date is now anchored to a
persisted `time_static` resource, fixed at first apply. `tf-static-checks.sh`
check 2 fails CI on **any** `timestamp()` call (including wrapped in
`formatdate()`), so the drift cannot creep back. The cross-month no-op holds by
construction; the live proof is **operationally-unverified (operator live run)**.

### Step 8 — Representative incremental change

Make a small, representative infrastructure change in Git (e.g. adjust a
retention value or a tag in `dev.tfvars`/`main.tf`), commit it, then:

```bash
terraform plan -var-file=environments/dev.tfvars \
  | tee /tmp/mg24-evidence/dev-plan-3-incremental.txt
```

The plan must propose **only** that incremental change.

### Step 9 — Apply the change, then confirm NO-OP again

```bash
terraform apply -var-file=environments/dev.tfvars \
  | tee /tmp/mg24-evidence/dev-apply-incremental.txt

terraform plan -var-file=environments/dev.tfvars \
  | tee /tmp/mg24-evidence/dev-plan-4-noop.txt   # must be No changes.
```

### Step 10 — Capture evidence

Collect and attach to the MG-24 ticket:

- The **state key** in use (`meatgeek-v2/dev.tfstate`), the **container**
  (`tfstate-dev`), and the state account — the **subscription-derived** name
  `scripts/state-account-name.sh "$ARM_SUBSCRIPTION_ID"` (RG
  `meatgeek-v2-tfstate-rg`).
- The **plan/apply logs** captured above (`/tmp/mg24-evidence/*.txt`).
- The **MG-21 dev proof** evidence from Step 6a: the operator-run publish output
  and the authenticated-smoke result (no-token 401, valid-token 2xx,
  wrong-audience rejected, plus the invocation log) — token redacted.
- The **resource inventory**:

  ```bash
  terraform state list | tee /tmp/mg24-evidence/dev-resource-inventory.txt
  az resource list --resource-group meatgeek-v2-dev-rg -o table \
    | tee /tmp/mg24-evidence/dev-azure-inventory.txt
  ```

Prod (MG-25) follows the same procedure with `backend-prod.hcl` /
`prod.tfvars` and the `meatgeek-v2/prod.tfstate` key, but is a separate,
gated activation.

---

## What CI does (and does not) do

- `.github/workflows/ci.yml` (`validate-infrastructure`) is the **only**
  infrastructure job reachable from a pull request, and it is **credentialless**:
  `permissions: contents: read` only (no `id-token: write`), no `environment:`,
  no `azure/login`, and an `env:` block pinning `ARM_USE_OIDC` / `ARM_USE_CLI` /
  `ARM_USE_MSI` / `ARM_USE_AKS_WORKLOAD_IDENTITY` to `'false'`. On every push and
  pull request it runs, in order: `scripts/assert-credentialless.sh` →
  `terraform fmt -check -recursive` →
  `terraform init -backend=false -input=false -lockfile=readonly` →
  `terraform validate` → `terraform test` (root) → `scripts/tf-static-checks.sh`
  → `bootstrap/bootstrap.test.sh` → the destroy-guard fixtures → per-module
  `terraform test` (`modules/cosmos-db`, `modules/dps`, `modules/functions`, `modules/iot-hub`, `modules/monitoring`)
  → the pinned OTel collector config validate. It takes **no** `terraform plan`,
  binds **no** backend, and never touches `meatgeek-v2/dev.tfstate`. PR jobs
  **never** apply, and now never authenticate either.
- `.github/workflows/infra-apply-dev.yml` **applies dev automatically** after CI
  goes green on a push to `main` — this is MG-23, automated dev GitOps
  reconciliation. It checks out the exact CI'd SHA, plans to a file, runs the
  pre-apply secret gate and the destructive-change circuit-breaker on that file
  (which blocks destroys **and** `forget`/state-orphaning changes), applies
  **that saved plan**, runs the post-apply state gate, and ends with a final
  plan that **fails the run on drift**. Every job skips cleanly unless
  `DEV_TF_BACKEND_READY == 'true'`.
- `.github/workflows/infra-deploy-prod.yml` authenticates via **OIDC**, binds
  the prod remote state (`terraform init -reconfigure -backend-config=environments/backend-prod.hcl`
  plus `-backend-config="storage_account_name=$(scripts/state-account-name.sh "$ARM_SUBSCRIPTION_ID")"`),
  runs under the `production` GitHub Environment gate, and **ends at
  `terraform plan`** — prod has **no** CI apply yet.

**CI-run reconciliation is the intended steady state.** Dev is active under
MG-23; prod activates under **MG-25**, and until then the prod apply is an
operator action per this runbook. What stays operator-run in **every**
environment, permanently: this bootstrap, creation of the resource groups
themselves, subscription-scoped configuration, and disaster recovery. The dev
apply identity is scoped to `meatgeek-v2-dev-rg`, so Terraform can only _adopt_
that resource group — if dev state or the RG is lost, the GitOps loop cannot
rebuild it and you come back here.

Activating the dev loop has prerequisites — a least-privilege apply identity,
the four GitHub Environments and their protection rules (three federated —
`development-infra-apply`, `development`, `production` — plus the approval-only,
deliberately unfederated `development-infra-apply-recovery`), three empirical checks
against Azure's ABAC behaviour, the T1–T7 live acceptance tests, and tightened
branch protection on `main` — all in
**[MG-23 live acceptance & activation](./mg23-live-acceptance.md)**. Do not set
`DEV_TF_BACKEND_READY` before working through it.

---

## Deferred / out of scope (flagged, not fixed here)

- **Prod alert-email + budget wiring** — the production activation (enabling the
  `production` environment secret and `PROD_DEPLOY_ENABLED`, plus prod-specific
  alert/budget values) is tracked under **MG-25**, not MG-24.
- **Prod app-deployment identity** — the prod counterpart of the dev
  `AZURE_APP_DEPLOY_CLIENT_ID` identity (a distinct SP) is an **MG-25**
  deliverable, out of scope for MG-24. The role-assignment **mechanism** is
  already environment-agnostic: once that identity exists, MG-25 sets
  `app_deploy_principal_object_id` in `prod.tfvars` and the prod apply grants it
  `Website Contributor` scoped to the prod Function App (via the same guarded
  `functions_app_deploy_publisher` assignment) **and** `Storage Blob Data
Contributor` on the prod Flex `deployment-package` container (via the guarded
  `deploy_principal_deployment_container` assignment) — no new Terraform is needed.
- **Function-App runtime credentials** — resolved by MG-24: the Functions
  module accesses Cosmos, host Storage, the IoT-telemetry Event Hub, and
  SignalR **identity-based** (system-assigned managed identity + RBAC over
  non-secret endpoints), so **no connection-string or primary-key VALUE is USED,
  placed in `app_settings`, or surfaced as a Terraform output**. (Accurate state
  posture: each data service's key still exists as an inherent _computed
  attribute_ in state — as for any TF-managed resource; the control is to make it
  non-authenticating by disabling local/key auth where safe —
  `local_authentication_enabled = false` on Cosmos, `local_auth_enabled = false`
  on SignalR, `allowSharedKeyAccess = false` in the azapi body on the
  control-plane-managed host storage account, `local_authentication_enabled = false`
  on the Event Hubs namespace. **IoT Hub is
  the SOLE documented exception:** device/data-pusher/device-controller SAS auth is
  intentionally kept, mitigated by restricted state access. The
  `tf-plan-secret-inspection.sh` gate flags Cosmos/SignalR/Storage/Event Hubs
  namespace as a VIOLATION if local auth is re-enabled, and accepts the IoT Hub
  keys with a note.) The
  former "route plaintext secrets through Key Vault references" question is
  therefore moot — there are no such runtime secrets to route. Application
  Insights is wired via the **full**
  TF-managed connection string (InstrumentationKey included — Microsoft requires
  it as the destination-resource identifier even under Entra) in the Flex
  resource's native `site_config.application_insights_connection_string` field
  (not an app setting; Azure surfaces it to the host unchanged as the
  `APPLICATIONINSIGHTS_CONNECTION_STRING` runtime env var, so `apps/api` telemetry
  is unaffected), but the embedded
  ikey **cannot authenticate**: `local_authentication_enabled = false` on the
  App Insights resource forces AAD-only ingestion (`Monitoring Metrics
Publisher` + `APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD`).
  The connection string is a **present-but-non-authenticating** residual, safe
  ONLY while local auth is disabled — a coupled invariant enforced by
  `tf-static-checks.sh` check 9 and the fail-closed
  `scripts/tf-plan-secret-inspection.sh` gate. See the
  [ADR](../../docs/adr/0005-data-service-keys-in-state-are-inert.md).

---

## Troubleshooting

- **`Backend initialization required, please run "terraform init"`** after
  switching env — you skipped `-reconfigure`. Re-run Step 3 with it.
- **A second plan is not a NO-OP** — look for a non-deterministic value
  (a `timestamp()`, a `random_*` without keepers). `scripts/tf-static-checks.sh`
  catches `timestamp()` tag drift; run it locally:
  `apps/infrastructure/scripts/tf-static-checks.sh`.
- **`init` wants to migrate state** — you still have local state. Go back to
  Step 2 and delete it; never accept `-migrate-state`.
- **State lock stuck** — `terraform force-unlock <lock-id>` (verify no other
  apply is running first).
