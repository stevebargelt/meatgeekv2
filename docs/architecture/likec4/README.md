# MeatGeek V2 architecture model (LikeC4)

This directory holds the [LikeC4](https://likec4.dev) model of MeatGeek V2. It is
the source of truth for the architecture diagrams: change the model here, not a
hand-drawn picture.

The diagrams are the views of this model, published on every merge to `main` as
the [architecture site](https://stevebargelt.github.io/meatgeekv2/) by
`.github/workflows/architecture-site.yml`. The `.c4` files below are their only
source.

| File            | Holds                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| `spec.c4`       | Element kinds, tags, relationship kinds, deployment node kinds           |
| `model.c4`      | Elements and relationships: actors, the system, its parts, external deps |
| `views.c4`      | Static views, flows (dynamic views) and the shared view styles           |
| `deployment.c4` | Where things run (dev environment) and the deployment view               |

The toolchain is pinned: `likec4` (`1.61.0`) is the exact `devDependency` in this
directory's own `package.json` and `package-lock.json`. This package is not one
of the root npm workspaces, so it never touches the app monorepo's lockfile or Nx
project graph.

## Preview locally

From the repository root:

```sh
npm ci --prefix docs/architecture/likec4
npm --prefix docs/architecture/likec4 start
```

`start` runs `likec4 start .`, a local preview server that reloads as you edit
the `.c4` files. Open the URL it prints.

To build the static site instead (written to `dist/`, which is git-ignored):

```sh
npm --prefix docs/architecture/likec4 run build
```

The [LikeC4 VS Code extension](https://marketplace.visualstudio.com/items?itemName=likec4.likec4-vscode)
gives completion, go-to-definition and inline errors while editing.

## Validate

```sh
npm --prefix docs/architecture/likec4 run check
```

or, from inside this directory, `npm run check`. It runs, in order, and stops at
the first that exits `1`:

1. `likec4 validate .`, which fails on any model error (for example a
   relationship to an element that does not exist);
2. `scripts/check-honesty.mjs`, which enforces the honesty convention below and
   names every offender.
3. `scripts/selftest-complete.mjs`, the completeness check's own tests;
4. `scripts/check-complete.mjs`, which fails when something the API runs on its own
   (each non-HTTP function `apps/api/src/main.ts` registers: timers, Event Hub and
   Cosmos change-feed triggers), a SignalR message in `libs/api-specs/spec/openapi.yaml`
   (`x-signalr.messages`), or a workflow file in `.github/workflows/` is named nowhere in
   the model. Name a trigger or message on the element that runs or carries it, and a
   workflow by its file name (`ci.yml`) on its element in the Delivery pipeline
   (`delivery`); a file name counts only whole (`ios.yml` inside `agent-ios.yml` does
   not). A workflow staged in `.github/staged-workflows/` counts too, so the pull request
   that adds one fails, not `main` after the merge installs it. A glob in the model (a
   prefix, one `*`, then `.yml` or `.yaml`, such as `agent*.yml`) names every workflow
   file it matches: the Kit's installer adds and owns the `agent*.yml` files, and the
   model shows them as one element, the Agent runner (`delivery.agents`), so a new Kit
   workflow needs no model change (#945). It names each missing one;
   a missing workflow by its path. Something that does
   not belong in the model goes in `scripts/complete-allowlist.json` with the reason as
   its value (a workflow by its file name). It exits `2` when it finds no triggers, no
   messages or no workflow files, so a moved source cannot make it pass.
5. `scripts/selftest-operations.mjs`, the operations check's own tests;
6. `scripts/check-operations.mjs`, which names operations by their `operationId` and fails,
   naming each one and the file and line it was found at, when:
   - an operation in `libs/api-specs/spec/` is not named inside the `api = app` element
     (the app or one of its components; the components say `Operations: …`);
   - an operation the web client calls through its typed client (`api.GET('/cooks/{cookId}')`
     in `apps/web/src`) is not named on a relationship from `web` or one of its components to
     the API;
   - an operation the iOS app calls through its generated client (`api.getCook(` in
     `apps/ios`, tests left out) is not named on a relationship from `mobile` or one of its
     components to the API.

   A name counts only as a whole word (`getCook` inside `getCookChart` does not). Name a new
   operation in the edge's `description 'Operations: …'`. A deliberate omission goes in the
   same `scripts/complete-allowlist.json` as `"<scope>:<operationId>"`, scope `api`, `web` or
   `ios`, with the reason as its value. It exits `2` when it finds no operations, web calls or
   iOS calls at all, so a moved source cannot make it pass by finding nothing.

Run it before you push; CI's `architecture-model` job runs the same script.
Further checks will be appended to `check` over time, so always call the script
rather than `likec4 validate` directly.

`npm run check:selftest` proves the honesty check itself: it runs the checker on
each fixture under `scripts/fixtures/` (stored as `*.c4.fixture` so they never
join the real model) and passes only if every violating fixture is rejected and
the clean one is accepted. It then runs the completeness and operations self-tests.

## The honesty convention

The model shows what the code on `main` actually does, and marks everything else.
Every element and relationship that is not plainly live says so.

Element tags (defined in `spec.c4`, styled in `views.c4`):

| Tag         | Use it when                                                                            |
| ----------- | -------------------------------------------------------------------------------------- |
| `#live`     | It is on `main` and runs in the deployed environment today.                            |
| `#scaffold` | Code exists on `main` but is a stub or is not wired up, so it does not do the job yet. |
| `#notBuilt` | Nothing on `main`, and no decision to build it yet. Drawn faded.                       |
| `#decided`  | The repository owner has decided to build it, but it is not on `main` yet.             |
| `#retiring` | It is on `main` today and has been decided for removal.                                |

Relationship kinds (`a -[kind]-> b`; a plain `->` means "live today"):

| Kind       | Use it when                                                                |
| ---------- | -------------------------------------------------------------------------- |
| `planned`  | The connection is not built, and there is no decision to build it yet.     |
| `decided`  | The connection is decided and will be built, but is not on `main` yet.     |
| `retiring` | The connection exists in the code today and is going to be removed.        |
| `event`    | An asynchronous message (queue, event stream, IoT Hub route) that is live. |

**The rule:** a view that shows current state never draws a decided or not-built
path as if it were live. Decided designs go in their own views, whose id ends in
`Target` (for example `smokerAlarmTarget` in "Add a flow" below). A current-state view
may still include a `#decided` or `#notBuilt` element, because the view styles
render those dashed or faded, but its flows describe only what runs today.

`scripts/check-honesty.mjs` enforces this. It fails when:

1. a view whose id does not end in `Target` (and is not `deviceUpdates`) draws an
   edge touching a `#decided` or `#notBuilt` element with a relationship that is
   not of kind `decided`, `planned` or `retiring` (a flow step with no model
   relationship behind it counts as live);
2. a flow whose id does not end in `Target` has a step from or to a `#decided`
   element;
3. a `decided` relationship lacks `#decided`, a `planned` one lacks `#notBuilt`,
   or a `retiring` one lacks `#retiring`. Tag the relationship as well as giving
   it the kind.

## Add an element

Elements live in `model.c4`, nested under their parent. Pick an element kind from
`spec.c4` (`app`, `component`, `service`, `store`, `collection`, `stream`, ...),
give it an id, a title, and an honesty tag. For example, a component inside the
API that is not built yet:

```likec4
model {
  meatgeek = system 'MeatGeek V2' {
    cloud = area 'MeatGeek cloud' {
      api = app 'Functions API' {
        // ... existing components ...

        alarms = component 'alarms' {
          #notBuilt
          technology 'TypeScript'
          description 'Sends an Alarm when the Smoker leaves its Smoker Range during an Active Cook.'
        }
      }
    }
  }
}
```

In the real file you add only the `alarms = component ...` block inside the
existing `api` element; the outer blocks are shown for context. Its full id is
`meatgeek.cloud.api.alarms`.

Then connect it, inside the `model` block, with the relationship kind that
matches its state:

```likec4
meatgeek.cloud.api.alarms -[planned]-> meatgeek.mobile 'push notification' {
  #notBuilt
}
```

When the element ships, change its tag to `#live` and the relationship to a plain
`->` (or `-[event]->` if it is asynchronous) in the same pull request as the code.

## Add a view

Static views live in `views.c4`. A view `of` an element scopes `include *` to
that element's children and their direct neighbours; add anything else by id.

```likec4
views {
  view alarms of meatgeek.cloud.api {
    title 'API: alarms'
    description 'How Alarms leave the API. Not built.'
    include *
    include meatgeek.mobile, meatgeek.cloud.data.temperatures
  }
}
```

Keep `title` and `description` honest about state: if the view is the decided
design rather than today, its id ends in `Target` and its description says so.
The shared styles at the top of `views.c4` fade `#notBuilt` elements and dash
`#decided` ones in every view automatically; you do not restyle them per view.

## Add a flow

A flow is a `dynamic view`: an ordered list of steps between elements. A step
does not have to match a relationship in `model.c4`, but when it is a lasting
connection, add it to the model too (with the right kind) so the static views
show it. Add `variant sequence` to draw the flow as a sequence diagram.

```likec4
views {
  dynamic view smokerAlarmTarget {
    variant sequence
    title 'Flow: a Smoker Alarm reaches the phone (decided design)'
    description 'Not built. The live reading path up to Event Hub is unchanged.'

    meatgeek.cloud.ingest.eventhub -> meatgeek.cloud.api.broadcast 'reading'
    meatgeek.cloud.api.broadcast -> meatgeek.cloud.api.alarms 'Smoker out of its Smoker Range?' {
      notes 'Only readings for an active cook are checked.'
    }
    meatgeek.cloud.api.alarms -> meatgeek.mobile 'push notification'
  }
}
```

Use `parallel { ... }` for steps that happen at the same time, `notes` for
detail on a step, and `navigateTo <viewId>` to link a step to another view
(for example from a current-state flow to its `Target` counterpart). A flow that
contains any decided or not-built step is a `Target` flow; the current-state flow
next to it stops where today's code stops and says so in its description
(for example, `telemetry` in `views.c4` ends at the apps' live panels; a Smoker Alarm
would be added only in `smokerAlarmTarget`).

After any change, run `npm run check` and look at the result in the preview.
