# Destroys, replaces and forgets are authorized only as an exact set of reviewed change tokens

`scripts/tf-plan-destroy-guard.sh` runs on the saved plan before every dev apply. It blocks every **protected** change: a `delete`, a replace (which deletes the original), a `forget` (a `removed { destroy = false }`, which leaves the resource running but managed by nobody while every other gate stays green), and any action Terraform reports that the guard does not recognize.

A protected change goes through only when `TF_DESTROY_GUARD_AUTHORIZED_CHANGES` names exactly the set of protected changes in the plan, as action-qualified tokens: `<action>:<address>[#deposed=<key>]`. A superset, a subset or a different set of the same size fails. The guard prints the token list for the plan it read, so nobody writes one by hand. The set comes from one of two sources, never both:

- the `authorized_changes` input of a recovery `workflow_dispatch`, which a reviewer approves on the `development-infra-apply-recovery` environment;
- `apps/infrastructure/destroy-authorization.txt`, committed by the pull request whose plan destroys, and so reviewed with the change. The automatic apply passes it to the guard (`TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE`) only when the commit being applied changed the file's token set, compared with its first parent (`scripts/committed-destroy-authorization.sh`). Every later commit leaves the set as it was and gets no authorization from it, even one that edits the file's comments, so an unattended apply deletes or forgets only what the merge being applied reviewed.

## Considered Options

- **A count of allowed destroys.** A count authorizes a number, not the resources someone reviewed: a later plan with two different deletes passes the same count.
- **A bare address.** `delete:X` and `forget:X` are opposite outcomes, and approving one must not clear the other. A deposed object shares its address with the current one, so each needs its own token.
- **A repository or environment variable.** It stays set after the change it was meant for and clears a later plan nobody reviewed.
- **A committed file read on every apply.** The same flaw as a variable: it stays in the tree. Reading it only on the commit that changed its tokens scopes it to one change; a file naming the commit it is for cannot work, because the squash merge's SHA is not known before the merge.
- **`prevent_destroy`.** A literal Terraform cannot vary per environment, so it would also block intended recreations.

## Consequences

- A custody transfer is the one allowed `forget`: exactly one forget and exactly one benign import of the same ARM id in the same plan ([0004](0004-azapi-is-the-only-writer-of-the-function-app.md)).
- Changing `location`, or any create-only attribute of Cosmos DB or the IoT Hub, needs its tokens committed with the change or a recovery run.
- A merge superseded before its apply loses its committed authorization (the newer commit did not change the tokens); the destroy fails closed and is recovered by a recovery run, because committing the same tokens again changes no token.

History: MG-23; the committed source, #226.
