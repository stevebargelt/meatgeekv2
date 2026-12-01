# Starting a Cook is retry-safe: a client-supplied id plus a Device lock in one transactional batch

`StartCookRequest.id` is a required UUID. The client makes it once per start and resends it, with the same body, on every retry. There is no server-made fallback, because a request without an id could not be retried safely.

- `201`: this call created the Cook; `cook_started` is sent once.
- `200`: a Cook with this id already exists with the same body (a retry, or a concurrent duplicate); nothing is sent again.
- `422 COOK_ID_REUSED`: the id exists with a different body.
- `409 COOK_ALREADY_ACTIVE`: another Cook is Active on this Device, named in `activeCookId`.

A Device has at most one Active Cook. That rule is held by a lock document, `active-device:<deviceId>` (`docType: 'activeDeviceLock'`), in the Owner's `/userId` partition, written in **one transactional batch** with the Cook. A stale lock, whose Cook has ended or is missing, is replaced under `If-Match`. Stopping a Cook replaces it and deletes its lock in one batch. Only the Device's Owner may start a Cook on it (`403 DEVICE_NOT_OWNED` otherwise), so one lock per Owner partition is one lock per Device.

## Considered Options

- **A separate lock container.** It cannot share a transactional batch with the Cook, so the check-then-write race comes back.
- **Query for an Active Cook, then create.** The same race.

## Consequences

- Lists exclude lock documents (`NOT IS_DEFINED(c.docType)`), and lock documents never reach a response.
- A failed batch does not throw: `@azure/cosmos` returns 207 with a status per operation, so the repository reads each one.
- The lock is what the twin sync reads to find the Device's Active Cook ([0009](0009-the-active-cook-reaches-the-device-through-its-twin.md)).

History: MG-84, MG-83.
