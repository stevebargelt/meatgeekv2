# bounded-run

Runs a CI step's command with a time limit. If a run passes the limit, bounded-run prints every process in its group
as it was, kills the group and runs the command again, up to `--attempts` times. Only a timeout is retried. A
command that exits is never run again, whatever its exit code, so a lint error still fails the step on the first
attempt.

Written for `lint-and-test`'s Lint step, where `nx lint api-specs` sometimes stops making progress (#405; see
[A hung Lint step](../../docs/development/ci-cd.md#a-hung-lint-step-405)). `web-e2e`'s Chromium download uses
it too ([A hung Chromium install](../../docs/development/ci-cd.md#a-hung-chromium-install-730)). A command that runs
`sudo` inside needs bounded-run itself under `sudo`: a non-root bounded-run cannot kill the root processes it starts.
Node built-ins only. Nothing to install.

```sh
node tools/bounded-run/bounded-run.mjs --limit-seconds 180 --attempts 2 -- npx nx lint api-specs
node tools/bounded-run/run-tests.mjs   # its own tests (CI's no-real-time-guard job)
```

| Exit code     | Meaning                                                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the command's | It exited within the limit (128 + n when signal n ended it)                                                                                                                                                          |
| 124           | Every attempt passed the limit, or a timed-out run's processes outlived `SIGKILL` (it is not retried then). A command that exits 124 by itself also gives 124. Only a timeout writes a `::error::bounded-run:` line. |
| 127           | The command could not be started (not found, not executable); a `::error::bounded-run: could not start` line says why                                                                                                |
| 2             | A usage error                                                                                                                                                                                                        |

On a timeout it writes a `::warning::` annotation, or `::error::` on the last attempt, then one line per process
in the group and one line per thread:

```
pid 29288 ppid 29281 (MainThread) State: S  node -e require('net').createServer().listen(0)
  thread 29288 (MainThread) wchan=ep_poll syscall=281
  thread 29290 (V8Worker) wchan=futex_do_wait syscall=202
```

`State` is the process state from `/proc/<pid>/stat` (`S` sleeping, `R` running, `D` uninterruptible, `Z` exited
but not reaped). `wchan` is where the thread sleeps in the kernel. `syscall` is the number of the syscall it is in
(x86_64: 202 `futex`, 281 `epoll_pwait`, 7 `poll`, 0 `read`, 61 `wait4`), or `running` when it is in user space.
Where there is no `/proc` (macOS), the dump says so and the limit and retry still work.

The command runs in its own process group, so the kill reaches everything it started. bounded-run forwards
`SIGTERM` and `SIGINT` to that group.

## Files

| File              | What it is                                             |
| ----------------- | ------------------------------------------------------ |
| `bounded-run.mjs` | The CLI                                                |
| `lib.mjs`         | `parseArgs`, `boundedRun`, `describeProcessGroup`      |
| `run-tests.mjs`   | Runs `test/*.test.mjs` with file and test-count floors |
| `test/`           | Its tests: real processes, a fake timer for the limit  |
