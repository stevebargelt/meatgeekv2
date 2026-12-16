# The shared table of Device state cases

`cases.json` is the one table of Device state cases (#967, part of #951). The
API, the web and the iOS app each test their Device state judgement over it, so
they agree by test rather than by comment. A rule change that one side does not
follow fails that side's tests.

## Format

JSON, so that Jest and Swift's `JSONDecoder` both read it with nothing added.

| Key                   | What it is                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `liveWindowIntervals` | The Live window the badge texts were written for. `contract-tests/device-state-cases.spec.ts` fails when it is not the contract's `LiveWindowIntervals` |
| `cases`               | The rows, below                                                                                                                                         |

Each row:

| Key                | What it is                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`             | What the row is; unique. Tests use it as the test name                                                                                                                               |
| `connected`        | What IoT Hub says: `true` connected, `false` not                                                                                                                                     |
| `readingIntervalS` | The Device's reading interval, in seconds (`configuration.pollingInterval`)                                                                                                          |
| `readingAge`       | The latest Reading's age when the state is judged, or `null` for no Reading at all. `{ "liveWindows": n, "seconds": s }`, both optional whole numbers: n Live windows plus s seconds |
| `state`            | The expected Device state: `live`, `online` or `offline`                                                                                                                             |
| `badge`            | The expected badge text, as a device row and the live panel show it: `Live · last Reading 2 s ago`, `Online · no Readings yet`                                                       |

An age near the window's edge is written in Live windows, so its state follows
the contract's `LiveWindowIntervals`: the age in seconds is
`liveWindows × LiveWindowIntervals × readingIntervalS + seconds`. Its badge
spells the age out, so when the window changes, rewrite the badges and the
`liveWindowIntervals` stamp together.

## Who loads it, and how

| Side              | Loads it with                                                                                                                                                                                                                                                                                                                                                           | Tests the columns                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `apps/api`        | `deviceStateCases()` from `@meatgeekv2/api-specs/device-state-cases` (`src/device-state-cases.ts`): reads the file, checks every row and works out each age in seconds. `apps/api/src/functions/devices/device-state.spec.ts` runs `deviceState()` over every row                                                                                                       | `state` only; the badge is a client's |
| `apps/web` (#956) | The same `deviceStateCases()`: web's Jest resolves the same tsconfig path. The web live panel model's spec runs over every row                                                                                                                                                                                                                                          | `state` and `badge`                   |
| `apps/ios` (#957) | `MeatGeekKitTests` reads the file from the checkout by path: `URL(fileURLWithPath: #filePath)`, up to the repository root, then `libs/api-specs/device-state/cases.json` (simulator tests run on the Mac and read its files). It decodes the rows with `JSONDecoder` and works out each age the same way, with the window from the bundled spec's `LiveWindowIntervals` | `state` and `badge`                   |

`src/device-state-cases.ts` is for tests only: it reads the file by its path in
the repository, so nothing built imports it, and the package's entry point does
not export it.

## Adding a row

Add it to `cases`, then run `npx nx test api-specs` (the table's own checks) and
`npx nx test api` (the API over every row). iOS's
`MeatGeekKitTests` (`DeviceStateCasesTests.swift`) run every row through the
live panel model with no change; the web's tests pick it up too once they read
the table (#956).
