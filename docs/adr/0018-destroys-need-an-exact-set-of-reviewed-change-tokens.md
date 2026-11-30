# Destroys, replaces and forgets are authorized only as an exact set of reviewed change tokens

`scripts/tf-plan-destroy-guard.sh` runs on the saved plan before every dev apply. It blocks every **protected** change: a `delete`, a replace (which deletes the original), a `forget` (a `removed { destroy = false }`, which leaves the resource running but managed by nobody while every other gate stays green), and any action Terraform reports that the guard does not recognize.

A protected change goes through only when `TF_DESTROY_GUARD_AUTHORIZED_CHANGES` names exactly the set of protected changes in the plan, as action-qualified tokens: `<action>:<address>[#deposed=<key>]`. A superset, a subset or a different set of the same size fails. The guard prints the token list for the plan it read, so nobody writes one by hand. The value comes only from the `authorized_changes` input of a recovery `workflow_dispatch`, which a reviewer approves on the `development-infra-apply-recovery` environment. On the automatic path it is empty, so an unattended apply can never delete or forget anything.

## Considered Options

- **A count of allowed destroys.** A count authorizes a number, not the resources someone reviewed: a later plan with two different deletes passes the same count.
- **A bare address.** `delete:X` and `forget:X` are opposite outcomes, and approving one must not clear the other. A deposed object shares its address with the current one, so each needs its own token.
- **A repository or environment variable.** It stays set after the change it was meant for and clears a later plan nobody reviewed.
- **`prevent_destroy`.** A literal Terraform cannot vary per environment, so it would also block intended recreations.

## Consequences

- A custody transfer is the one allowed `forget`: exactly one forget and exactly one benign import of the same ARM id in the same plan ([0004](0004-azapi-is-the-only-writer-of-the-function-app.md)).
- Changing `location`, or any create-only attribute of Cosmos DB or the IoT Hub, cannot be applied without a recovery run.

History: MG-23.
