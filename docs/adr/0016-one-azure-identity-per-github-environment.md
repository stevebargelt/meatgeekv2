# Each Azure identity federates its own GitHub Environment, and the OIDC subject is read from GitHub and proven against a committed repository

Each workflow identity trusts exactly one GitHub Environment, through a federated credential whose subject is `<prefix>:environment:<env>`:

| Environment               | Identity                 | Used by                                        |
| ------------------------- | ------------------------ | ---------------------------------------------- |
| `development-infra-apply` | dev infrastructure apply | `infra-apply-dev.yml`                          |
| `development`             | dev app deploy           | `app-deploy-dev.yml`                           |
| `production`              | prod plan and read       | `infra-deploy-prod.yml`, `app-deploy-prod.yml` |

So a GitHub Environment's protection rules (branch policy, required reviewers) decide who may assume which privilege. When several identities shared one subject, which one a job got was decided only by the client id it passed to `azure/login`, and a one-line edit could turn a read-only job into an apply. Subjects are `environment:` scopes, never a branch ref, for every identity that holds a role (the zero-role exception is below).

The repository in every subject is the committed constant `GITHUB_REPO` in `bootstrap/bootstrap.sh`, and it cannot be overridden from the environment, because it is the trust root: a wrong value would point every identity's trust at another repository. This repository's organization customizes the OIDC `sub` claim, so tokens carry `repo:<owner>@<owner-id>/<repo>@<repo-id>`, not `repo:<owner>/<repo>`. Bootstrap therefore reads the live prefix from GitHub and uses it only after proving it names exactly `GITHUB_REPO`, and it composes every environment subject in one function (the agent-verify identity's two claims in a second one, which accepts only those two).

## Consequences

- One sanctioned exception: the dev acceptance peer, a second caller for the cross-User SignalR proof, shares `development` with the app-deploy identity. It holds no Azure role, and bootstrap fails if it ever holds one, so sharing the subject can only lower privilege.
- One identity federates no environment: the dev agent-verify identity, the caller pipeline agents use for the dev API, federates exactly `ref:refs/heads/main` and `pull_request`. It holds no Azure role and no Graph permission, bootstrap fails if it holds a role or is configured for any other claim, and deletes any other credential found on it, so any run on `main` or any pull request can sign in as it without gaining an Azure privilege. Every identity that holds a role still federates only an `environment:` scope.
- `oidc-subject-consistency.spec.ts` checks that every Azure-authenticating job's `environment:` gives a subject bootstrap federates.

History: MG-23 (F8, F16), MG-42, HAR-61, #723.
