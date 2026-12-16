# live-proofs

Shared code for the TypeScript live proofs: the API acceptance suite (`apps/api/acceptance/`) and the web live
proof (`apps/web-e2e/live/`). Import it as `@meatgeekv2/live-proofs`.

## The bounded poll (#949)

Every wait in those proofs goes through `poll` (it throws at its deadline) or `pollFor` (it returns how the wait
ended, for a wait whose give-up is not a failure). A wait supplies only:

- `look`: one look, sync or async;
- `done`: whether a look's result is the thing awaited;
- `capMs` and `paceMs`;
- optionally `firstLookGraceMs`, `render`, `fail` and `clock`.

The deadline rule is the one #949 sets:

- every look that starts before the deadline runs to completion and is judged;
- no look starts at or after the deadline;
- between looks, the poll waits the pace, cut short to the deadline.

A wait therefore never gives up before its cap, and never overruns it by more than one look. When the cap is a whole
number of paces, the last look is one pace before the cap, and the poll waits out that last pace before it fails.

This differs from the iOS live proof's `LivePoll` (`apps/ios/MeatGeekLiveUITests/LiveDriver.swift`). `LivePoll`
sleeps a full pace and takes one more look after the deadline, and it fails only after a look that started at or
after the deadline. Here, no look starts at the deadline. Neither gives up before its cap, and that is what "cap" means in
every live proof.
`firstLookGraceMs` lets the first look's own duration, up to that much, not count against the cap. Use it for a
cold start. The failure message is `<awaiting>: not done within the <cap> s cap; last saw <last result>`.

The clock is injected; with none passed, the poll uses the real one (`Date.now`, `setTimeout`), which only live runs do. The acceptance suite passes
`pollClock()` from `apps/api/acceptance/lib/clock.ts`, which reads whatever clock is in force, and its self-test
installs a fake one. The web proof's helpers take a `PollClock` argument.

```sh
npx nx test live-proofs
npx nx lint live-proofs
```
