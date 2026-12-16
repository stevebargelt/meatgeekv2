# Equivalent Go mutants (fixture)

The shape of docs/development/mutation-testing.md's Go tables.

### `apps/data-pusher/internal/wire` (#975)

| File:line      | Mutator                                          | Why it survives                                        |
| -------------- | ------------------------------------------------ | ------------------------------------------------------ |
| `mapper.go:10` | `CONDITIONALS_BOUNDARY`, `CONDITIONALS_NEGATION` | A reading of exactly 0 maps the same either way.       |
| `mapper.go:21` | `ARITHMETIC_BASE`                                | Another mutator: does not suppress INVERT_ASSIGNMENTS. |
| `mapper.go:22` | `INCREMENT_DECREMENT`                            |                                                        |

## Some other section

| `mapper.go:21` | `INVERT_ASSIGNMENTS` | Not under a package heading: not a suppression. |
