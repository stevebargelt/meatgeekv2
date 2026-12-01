# A resource that must be replaced with its parent triggers on the parent's `.id`, never on the bare resource

A reference to a parent's computed attribute (`.id`, an endpoint URI) carries replacement: it is unknown until a new parent exists, so Terraform plans the child for replacement too. A reference to the parent's configured `name` carries ordering only: the name is the same before and after, so Terraform never replaces the child, while Azure deletes it along with the parent. State then lists a resource that no longer exists, and the next apply fails on it. This took dev down once, when replacing the Cosmos account deleted its database and containers.

So every child that reaches a parent by name carries `lifecycle { replace_triggered_by = [<parent>.id] }`. It names the `.id` and never the bare resource: a bare reference also fires when the parent is **updated in place**, so a tag on the Cosmos account would destroy and recreate the database and every container under it. An `.id` changes only when the parent is replaced. Both behaviours were measured on Terraform 1.9.

`replace_triggered_by` can only name a managed resource in the same module. A dependency on another module's resource goes through a `terraform_data` handle whose `triggers_replace` carries the other module's ids, for example `terraform_data.cosmos_target_ready` in `modules/iot-hub`. It uses `triggers_replace`, not `input`, because a changed `input` keeps the handle's id and so would not fire a trigger.

## Considered Options

- **`depends_on`.** It orders; it never replaces.
- **A bare resource in `replace_triggered_by`.** Replaces children on every in-place edit of the parent, and loses their data.

## Consequences

- `tf-static-checks.sh` check 18 derives every name reference from the code and fails when its child has no matching `.id` trigger. Hand-maintained lists of these pairs are not needed.
- Adding or rewriting a trigger on a resource already in state plans as "No changes": a lifecycle block is not part of resource state.
- A trigger whose parent is planned for create does not fire, under either form, so adding a trigger next to a new parent adds no replacement to that plan.
- `terraform_data` keeps its `id` across an in-place update and regenerates it only on replacement, which is why a handle carries its payload in `triggers_replace`.
- `replace_triggered_by` cannot reach across a module boundary, and an `output` block cannot carry a `lifecycle` block; check 18's header lists those exclusions.

History: MG-48.
