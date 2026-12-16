# Lint baseline

The type-aware lint rules (#674; listed in [CODING_STANDARDS.md](../../CODING_STANDARDS.md#enforced-by-lint) and set
in `.eslintrc.type-aware.json`) are errors in every TypeScript project. The violations that existed when they were
turned on are recorded per file and rule in `baseline.json`. The record only goes down.

```sh
node tools/lint-baseline/check.mjs                 # every TypeScript project (agent-precheck runs this)
node tools/lint-baseline/check.mjs apps/web        # one project: what `nx lint web` runs
node tools/lint-baseline/check.mjs --prune         # lower baseline.json to today's counts
node tools/lint-baseline/check.mjs apps/web --fix  # apply ESLint's fixes, then check
node tools/lint-baseline/run-tests.mjs             # its own tests (plain Node, no install)
```

`check.mjs` lints the projects with ESLint and fails (exit 1) when:

- any rule outside the baseline reports an error, or a file does not parse;
- a file holds more violations of a baseline rule than `baseline.json` records for it (a file or rule it does not
  name records 0). A violation an `eslint-disable` comment silences still counts. The message lists where that
  rule fires in the file;
- `baseline.json` records more than the file holds now, a deleted or now-clean file included. Run `--prune` and
  commit the lower baseline.

`--prune` only lowers counts and removes entries; it never raises one or adds a file. A new violation is fixed, not
recorded. Run with project roots, it judges only the baseline entries under those roots.

Each TypeScript project's `lint` target in `project.json` is `node tools/lint-baseline/check.mjs <project root>`, so
`nx lint <project>` locally and CI's `lint-and-test` Lint step both run it. A new TypeScript project adds its root to
`PROJECT_ROOTS` in `lib.mjs`, extends `.eslintrc.type-aware.json` in its `.eslintrc.json`, and gets the same `lint`
target. Type information comes from `parserOptions.projectService`, which finds each file's nearest `tsconfig.json`;
a file outside every tsconfig goes in `allowDefaultProject` in `.eslintrc.type-aware.json` (or, like `web-e2e`, the
project lists its tsconfigs in `parserOptions.project`).

In `api` and `web` the `lint` target then runs knip on the project's workspace in `knip.json`
(`npx knip --no-config-hints --workspace <root>`), which fails on an export no other file imports. In
`api-interfaces`, `api-specs` and `live-proofs` it runs knip over the whole repository (`npx knip --no-config-hints`), because the
apps import the libraries through tsconfig paths, not a `package.json` dependency, and a `--workspace` run does not
see those imports. Their `src/index.ts` exports count (`includeEntryExports`), so a library type no app, spec or
`web-e2e` file imports fails. `web-e2e` is in `knip.json` only as a consumer: every file is an entry, so its own
exports are not checked. Because the libraries' result depends on the apps, their `lint` inputs include the other
TypeScript projects' files, and a change in an app reruns it. See
[CODING_STANDARDS.md](../../CODING_STANDARDS.md#enforced-by-lint).
