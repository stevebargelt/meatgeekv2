# CI applies dev infrastructure after a green merge to main; pull requests hold no Azure identity

Dev infrastructure changes only through CI. A pull request is validated **without any credential**: CI/CD Pipeline's `validate-infrastructure` job runs `terraform fmt`, `init -backend=false`, `validate`, the module tests, the static checks and the gate fixtures, and `scripts/assert-credentialless.sh` proves at run time that the job has no Azure identity, no GitHub Environment and no OIDC token. After the merge, once CI/CD Pipeline is green on that push, `infra-apply-dev.yml` plans against real dev state, runs the gates on that saved plan, applies exactly that plan, and fails the run if a final plan still shows drift. It is the only plan in the system that reads live state.

The pull request gives up a real plan in exchange for a stronger property: no pull request can reach dev state. That state holds the IoT Hub's live SAS keys ([0005](0005-data-service-keys-in-state-are-inert.md)), so they are unreachable from a pull request by construction, not because a gate stands in the way.

## Considered Options

- **A plan against remote state on every pull request, as a read-only identity.** Built first. It needed a reviewer gate on its environment to contain disclosure of the state, then a read-only/write split of the state role, then verification of the protected environment. Removing the identity removed the whole chain.
- **An operator applying from a workstation.** That is how dev was first built. It needs a person to read every plan, and it leaves dev drifting between applies.

## Consequences

- What a merge will do to dev is visible only after the merge. The gates on the post-merge plan stand in for review: the secret inspection, the destroy guard ([0018](0018-destroys-need-an-exact-set-of-reviewed-change-tokens.md)) and the drift check.
- The apply never applies a superseded commit: a run whose SHA is no longer main's tip skips (automatic) or fails (recovery).
- Bootstrap, creating the resource group, subscription-scoped settings and disaster recovery stay operator actions ([0017](0017-the-dev-apply-identity-is-bounded-by-its-resource-group.md)).
- Prod is plan-only and run by hand (`infra-deploy-prod.yml`) until its own apply is turned on.

History: MG-23.
