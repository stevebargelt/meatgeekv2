# Each Azure identity federates its own GitHub Environment, and the OIDC subject is read from GitHub and proven against a committed repository

Each workflow identity trusts exactly one GitHub Environment, through a federated credential whose subject is `<prefix>:environment:<env>`:

| Environment | Identity | Used by |
|---|---|---|
| `development-infra-apply` | dev infrastructure apply | `infra-apply-dev.yml` |
| `development` | dev app deploy | `app-deploy-dev.yml` |
| `production` | prod plan and read | `infra-deploy-prod.yml`, `app-deploy-prod.yml` |
| `dev-proof` | dev proofs, owner-approved ([0023](0023-proofs-run-as-an-owner-approved-identity-with-two-roles.md)) | `proof.yml` |

So a GitHub Environment's protection rules (branch policy, required reviewers) decide who may assume which privilege. When several identities shared one subject, which one a job got was decided only by the client id it passed to `azure/login`, and a one-line edit could turn a read-only job into an apply. Subjects are always `environment:` scopes, never a branch ref.

The repository in every subject is the committed constant `GITHUB_REPO` in `bootstrap/bootstrap.sh`, and it cannot be overridden from the environment, because it is the trust root: a wrong value would point every identity's trust at another repository. This repository's organization customizes the OIDC `sub` claim, so tokens carry `repo:<owner>@<owner-id>/<repo>@<repo-id>`, not `repo:<owner>/<repo>`. Bootstrap therefore reads the live prefix from GitHub and uses it only after proving it names exactly `GITHUB_REPO`, and it composes every subject in one function.

## Consequences

- One sanctioned exception: the dev acceptance peer, a second caller for the cross-User SignalR proof, shares `development` with the app-deploy identity. It holds no Azure role, and bootstrap fails if it ever holds one, so sharing the subject can only lower privilege.
- `oidc-subject-consistency.spec.ts` checks that every Azure-authenticating job's `environment:` gives a subject bootstrap federates.

History: MG-23 (F8, F16), MG-42, HAR-61.
