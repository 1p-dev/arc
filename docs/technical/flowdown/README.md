# Flowdown

This page explains how [Flows](https://docs.1p.dev/parts/flows/) works.

Flowdown is the name of both the language and the runtime that executes it. Customers meet it as flows; on technical pages the language is Flowdown and the component that runs a flow is the Flowdown runtime, part of the wider [runtime](../runtime/README.md).

A flow is a Markdown file that describes a business process in ordinary language. The file is not the program. A compile job turns it into an executable artefact, the runtime starts and supervises that artefact as a separate process, and the artefact calls back into Player One for the parts only Player One can do: agent judgement, human approval, notifications, saved results.

That split is the design. Control flow is settled before the flow ever runs and belongs to ordinary software, so a run is repeatable and its record complete; judgement is delegated to a model only where the source asks for it. The source stays business-readable, and the linter exists to prove it is clear enough to compile without guessing.

## The lifecycle

1. **Source.** A flow is a directory in a workspace: `flows/<name>/FLOW.md`, and the kebab-case directory name is the flow name. Sidecar files live beside it: `bindings.json` connects plain-English phrases such as "the support inbox" to real configuration, `REVIEW.md` holds the corrections the operator gave, `TESTING.md` holds case status, and `compilation-notes.md` is the compiler's durable memory of artefact shape, binding choices and confirmed integration contracts. Resolution and enumeration are in `runtime/src/flowdown/lib/resolver.ts` and `runtime/src/flowdown/list.ts`.
2. **Lint.** The linter runs two passes. Pass 1 is deterministic and structural (`runtime/src/flowdown/lib/pass1.ts`); pass 2 is a semantic review run as a prepared hidden agent task and returns bounded, located findings (`runtime/src/flowdown/builds/semantic-lint-registry.ts`). The agent tool is `flowdown_lint`, the runtime method is `flowdown.lint`, and `runtime/assets/flowdown/lint.ts` is the same linter as a CLI.
3. **Compile.** Compiling runs as a background job, not in the chat. A build chat first settles the questions a compiler cannot answer for itself: provider setup, a captured sample event, exact ingress and outbound routes. That state is sealed into a single-use dispatch permit, and the compile job consumes it. A deterministic complexity gate then sends a simple flow to one coding worker and a complex one to a reasoning planner followed by the same worker. The worker writes `artifact.mjs` and `manifest.json`, updates `compilation-notes.md`, and calls `flow_build` itself.
4. **Build and acceptance.** `flow_build` runs a static check that the artefact can be run safely at all, then runs the declared acceptance cases against it with `FLOWDOWN_TEST_MODE=1`, `FLOWDOWN_ACCEPTANCE_SMOKE=1` and `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`, so questions to people and channel messages are not sent. An accepted build is recorded in `flow_builds` with its source hash, its artefact files are promoted to an immutable directory under the build root, its trigger subscriptions are registered, and one `executionProjectId` is pinned from the authenticated build context. Retention keeps the latest accepted builds per flow and never deletes one a run still references.
5. **Run.** There are two ways in. A trigger fires and the runtime starts the latest accepted build; or an agent or the operator calls the flow directly with typed input against its `## Entry Point` section, through `flow.runs.start` or the `flow_runs_start` tool. The runtime mints a run row and spawns the artefact with `PLAYER_ONE_RUN_ID`, `PLAYER_ONE_FLOW_NAME`, `PLAYER_ONE_INVOCATION_REASON` and `FLOWDOWN_RUNTIME_ENDPOINT` in its environment.
6. **Suspend and resume.** When a flow waits, for a human answer, a channel reply, a timer or a child run, the artefact registers the wait and exits. The run becomes `suspended` and no process is held open. When a matching event arrives the runtime spawns the artefact again with `PLAYER_ONE_INVOCATION_REASON=resume` and the matched event in `PLAYER_ONE_RESUME_EVENT_JSON`, and the artefact picks up from its own recorded state.
7. **Events.** Every transition appends to `flow_events` and updates the `flow_runs` snapshot in the same transaction, so the run list is a projection of the log, not a second source of truth.

## The three shapes

A flow declares a shape in its `## Shape` section. Absent, it is `state-machine`. The shape decides who owns the control loop; everything else, triggers, the library, runs, the viewer, is shared.

| Shape | Who owns the loop | How it executes |
|---|---|---|
| `state-machine` | the compiled artefact | A spawned `artifact.mjs` process with durable suspend and resume, timers and per-transition audit. Pick it when steps and branches must run identically every time. |
| `llm-stepped` | a model, under a harness that enforces order | The harness resolves IF, ELSE, GOTO and RETRY and hands back one step at a time with a scope saying what not to do yet; the model never picks the next step. Runs inline through the `flow_step` tool, which creates no run row, or as a spawned conductor run. |
| `agent` | a model, over a durable backbone | The shared concierge backbone is instantiated into the flow directory behind a charter, then spawned and driven by injected replies. Use it for open-ended exchanges with people. |

The library, the runs table and the run header show the shape as a badge, labelled `state machine`, `llm-stepped` or `agent` (`ui/src/lib/flowShape.ts`). The shapes compose: an agent flow can call a compiled state-machine sub-flow, and a state-machine step can hand work to an agent. Only `state-machine` flows are flagged as needing a build.

## What the runtime does

The runtime owns everything outside the artefact. It keeps the run record and the append-only event log; it spawns, supervises and terminates artefact processes; it runs the local bridge, an HTTP server inside the runtime process that the artefact calls back into, held once per process so a second module graph cannot start a second server on a second port. Artefacts authenticate to it with a short-lived run grant rather than long-lived credentials.

On top of that it matches inbound events to waiting runs and resumes them, mediates human asks so a flow can pause for a person however it was started, serialises same-binding work, and requests a healing analysis when a run fails, recording what the healing did and how it ended. Artefacts reach all of it through one narrow surface: the `flowdown` CLI and the JavaScript helpers under `runtime/assets/flowdown/runtime/`. Everything else, an API call, an npm package, a credential read from a workspace file, is ordinary code inside the artefact. The [flow tools and runtime methods](tools.md) page lists it.

## Where things live

| What | Where |
|---|---|
| Flow source and sidecars | `flows/<name>/` inside a workspace |
| Accepted build artefacts | `flowdown-builds` under the state directory, resolved by `playerOneStatePath` in `runtime/src/canon/paths.ts` |
| Runs, events, builds, waits, providers | `flow_runs`, `flow_events`, `flow_builds`, `flow_run_waits`, `pending_asks`, `flow_providers` in the orchestration database |
| Linter, capability check and artefact runtime library | `runtime/assets/flowdown/` |
| Runtime, builds and ingress | `runtime/src/flowdown/` |
| Shipped agent backbones | `runtime/assets/flow-backbones/` (`concierge`, `conductor`) |
| Web UI | `ui/src/pages/FlowRuns.tsx`, `ui/src/pages/flows/`, `ui/src/components/flowdown/` |

## The Flows page

Flows are managed at Settings > Activity > Flows (`/manage/flows`), which has four tabs. Library (`/manage/flows/library`) is the default landing tab and lists every flow with its shape, triggers, latest build and step count. Runs (`/manage/flows/runs`) is the history, filterable by state, searchable and paginated, with a live active-run count on the sidebar item and an inline cancel. Library and Runs follow the project entry at the top of the ribbon (or the project selector in Compact Sidebar); Providers (`/manage/flows/providers`) and Configs (`/manage/flows/configs`) are shared surfaces and deliberately ignore it. A provider here is an external event source, never an AI provider.

A run detail page (`/manage/flows/<runId>`) draws the flow as a graph with the active step flashing, beside run metadata, source and build traceability, inputs, progress, saved result and a reverse-chronological event log. Clicking an event pans the graph to the step it belongs to, and the page updates live. The same visualiser can be opened in the preview pane beside a chat, where an agent steers it with the `panel_command` tool.

## Maturity

Flows are early access. They work and are in active development, and the shipped `player-one-flows` skill tells agents to say so whenever they offer to set one up.

An artefact process does not survive a runtime restart, and an in-flight run is not resumed where it stopped. At boot the reconciler in `runtime/src/flowdown/runtime/artifact-runner.ts` walks every run still marked `running` and settles it, marking it `suspended` when it has open waits, so the dispatcher can still resume it when a matching event arrives, and `failed` with `terminalReason: "orphaned_on_boot"` when it has none. Runs already suspended or awaiting a child are unaffected, because their deadlines are re-derived from the database on every sweep.

Some provider security backstops are also still maturing, host enforcement among them.

## Related

- [Language reference](language.md)
- [Linter and compiler](compiler.md)
- [Triggers and providers](triggers.md)
- [Flow tools and runtime methods](tools.md)
- [Flowdown lint rules](../reference/flowdown-lint-rules.md)
- [Runtime overview](../runtime/README.md)
- [Jobs and orchestration](../subsystems/jobs.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Projects](../subsystems/projects.md)
- [Flows](https://docs.1p.dev/parts/flows/), the customer page this explains
