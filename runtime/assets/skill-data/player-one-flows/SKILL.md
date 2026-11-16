---
name: player-one-flows
description: "Flowdown: the platform's readable process language. How to author flows, compile them into artifacts, run accepted builds, and surface live flow runs."
color: teal
emoji: "🪜"
vibe: The whole-system map for readable flows, compiled artifacts, provider triggers, accepted builds, and live run visibility.
metadata:
  player-one:
    emoji: "🪜"
disable-model-invocation: true
---

# Flowdown

> **Early access.** Flows is still in active development. It works, but it isn't fully proven yet — tell the operator not to depend on it for mission-critical work just yet, and surface that caveat whenever you offer to set a flow up.

Flowdown is how Player One does repeatable, auditable, or event-driven work. A flow is a readable markdown source file that describes a business process. The source is not the program. A compiler LLM turns that source into an executable artifact; the runtime starts and manages the artifact; the UI shows the run live.

For routing between Flowdown sub-workflows, read **`flow-router`**. For step-by-step authoring (keywords, rules, how to write a correct flow), read **`flowdown`**. For the catalogue of flow shapes (what each automates, the reference flow to copy, when to pick it), read **`flow-shapes`**. This skill gives you the whole-system picture so you can recommend the right shape when a user asks for one.

## Why it exists

- **Repeatable.** You write a process once; it runs the same way every time.
- **Auditable.** Every step, every decision, every retry is logged. You can go back and read what happened.
- **Sharable.** A flow is a markdown file — another agent, another operator, another copy of the platform can load and run it.
- **Automatable.** Flows can run on demand or from provider events, schedules, pollers, and other trigger subscriptions that start accepted compiled builds.
- **Operator-aware.** Compiled artifacts can ask for operator judgement through the Flowdown runtime surface and save clear run results.

## The language at a glance

Flow files live at `flows/<name>/FLOW.md` inside a workspace. Markdown formatting is load-bearing:

- Keywords are bold uppercase: `**IF**`, `**STOP**`, `**RUN FLOW:**`.
- Error handlers sit in blockquotes: `> **ON ERROR:** ...`.
- Branch content is list items.
- Steps are named with `### Step Name` headers; they are identified by name, not number.

Thirteen primitives cover every control-flow construct:

`IF`, `ELSE`, `ELSE IF`, `GOTO`, `RETRY`, `STOP`, `RETURN`, `WAIT`, `RUN FLOW:`, `RUN SKILL:`, `RUN JOB:`, `ASK OPERATOR:`, `ON ERROR:`, `ON TIMEOUT:`.

Flow-level sections describe business needs, rules, healing policy, and triggers:

- `## What This Process Needs` — plain-English access, policy, information, or approval channels the process relies on.
- `## Business Rules` — policy, approvals, safety rules, and constraints.
- `## Healing` — what the runtime healing system may fix and when it must warn the operator.
- `## Trigger` — plain-English trigger intent. Machine trigger declarations belong in runtime metadata, not operator-facing source.

Concrete system access is handled by bindings, not by `FLOW.md`. A readable
flow can say "the support inbox" or "approved support guidance"; a separate
`flows/<name>/bindings.json` connects those phrases to real inboxes, guidance
sources, approval channels, logs, credentials, providers, and permissions.
Binding values are strict JSON by default. Strings intended to become LLM or
agent prompt text must live under visibly prefixed `llm:` property names.

When values are missing, agents should collect them with a `form` card (`ui_show`) rather than loose chat. Secrets use `secret` fields, and long-lived credentials should be persisted so bindings/provider configs can store the native reference.

Step-level blockquotes add advisory guidance:

- `> Hint:` — one-line tribal knowledge.
- `> **Notes:**` — paragraph-length per-step detail (side-panel only, never clutters the compact card view).
- `> Skills:` — advisory context skills to load.

## How to run a flow

Flowdown runs compiled artifacts.

Use this lifecycle:

1. Lint the `FLOW.md`.
2. Create a compile job with `flowdown-compile`.
3. The coordinator applies a deterministic complexity gate. A simple flow goes to one coding worker, which writes the compact job-scoped `plan.md`, artifact, tests and manifest in one context. A complex flow gets one reasoning planner first, then the same coding worker. The build boundary runs every independent acceptance case and returns typed evidence; the coordinator verifies that evidence rather than repeating a prose code review.
4. Run the accepted artifact in one of three ways:
   - **Trigger** — a natural event (cron tick, inbound webhook, channel message) fires its registered trigger; the runtime starts the artifact automatically. `flow_triggers_fire` can also fire a trigger manually.
   - **Direct call** — flows with an `## Entry Point` section accept typed arguments. Invoke as `flow.runs.start("flow-name", {input: {arg1: "...", arg2: "..."}})`; the artifact branches on `rt.reason === "direct"` and runs against `validateEntryPointInput(rt.input)`. **What a declared schema actually guarantees:** `required`, `type`, `additionalProperties`, `enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`, `uniqueItems`, `items.type`, and `default` applied for absent fields — one shared rule the runtime gate and the artifact both run, so a value either survives both or neither. `format` and nested object schemas are **declared but not enforced**: treat them as documentation. A compiled artifact carries a vendored copy of that rule and adopts a change to it on rebuild; the runtime gate in front of every start is what applies a change immediately.
   - **Resume** — paused asks resume automatically when their answer arrives; not something you invoke directly.

If no accepted build exists, create a compile job first. If required bindings
are missing, the build can be draft/dry-run only until the operator supplies
the bindings. Do not run by reading `FLOW.md` and improvising steps in chat.

## The Flows pages

Flows live under `/manage/flows` (Dashboard > Flows):

- **Project scope** for Library and Runs comes from the global project dropdown. Choosing **All projects** there broadens both views and persists through tabs and page changes; a legacy `?scope=all` link seeds that global selection once. Providers and Configs are shared instance-level surfaces and remain scope-free whatever the dropdown says.
- **Library** (`/manage/flows`) lists every flow grouped by what needs the operator: **Needs attention** (the last run failed, a run is waiting for a reply, it can't be read, or a trigger has an error), **Running now**, **Ready**, **Not accepted yet** (no accepted build, so nothing can start it) and **Off** (it has triggers and none is on). Each row says what starts the flow in words ("Every day at 09:00", "On email.received", "Started by hand") and shows its recent runs as a bar with one segment per run, red where one failed. Status and Trigger dropdowns filter it and live in the URL. Each row has Run, Edit and a menu (open, runs, turn triggers on or off, show in Files, projects). **Disable all triggers** is in the list's ... menu, with a confirmation that names its scope.
- **Runs** (`/manage/flows/runs`) lists every run, live ones first, with a Status dropdown and Show more. A live run's stop button asks before cancelling; cancelling cannot be undone and cancels the runs it started.
- **The Dashboard row** in the sidebar carries the count of flow runs in progress.

A flow's own page is `/manage/flows/flow/<workspaceId>/<flowName>` (the name URL-encoded); the old `/manage/flows/library?flow=<name>&ws=<workspaceId>` link redirects there:

- **Overview** says what needs the operator, then the last run, the recent runs, the next scheduled run and the build; the triggers with on/off switches, test fire, last and next fire and the provider they listen to; the accepted build with its acceptance tests (each linking to its test run) and the inputs a run asks for; and the latest runs. **Run** starts the accepted build (asking for the Entry Point's inputs when it declares any; a flow that runs in its chat opens there), **Edit** opens the flow's editing chat with the flow drawn beside it, and the menu has Show in Files and turning every trigger on or off.
- **Runs** (`.../runs`) is every run of this flow; **Definition** (`.../definition`) has its steps, lint and requirements and its file; **Projects** (`.../projects`) its project membership.
- **Delete flow**, in a Library row's menu and in the flow page's menu, asks first, naming the flow and its folder. It deletes the flow's folder under `flows/` (the FLOW.md and the files beside it), turns its triggers off and removes it from its projects; its past runs stay in the run history, and it cannot be undone. It is refused while a run is in progress (stop the runs first), when the folder also holds another flow, and when two flows share the name; delete those from Files. The runtime call is `flowdown.deleteFlow` with `workspaceId` and `flowName`; there is no agent tool for it.

A run's page is `/manage/flows/:runId`:

- **Summary** first: its state, when it started, how long it took, what started it, the step in hand, the question it waits on and why it failed. Its back button returns to the flow's page.
- **Live visualiser** of the flow beside the facts (on a phone, above them). The currently-active step flashes.
- **Rail** with run metadata, source and build traceability, steps, inputs, the scratchpad, the saved result, and the event log. When runtime healing was involved the log says what it DID and how it ended, not only that it was asked: a run whose healing repaired the build and one whose healing died moments after handover no longer leave the same trail.
- **Clickable events and step rows** pan the visualiser to the affected card, so the user can watch the run move through the graph.
- **Live updates** as the run progresses; no refresh needed.

## Visualiser (right-panel mode)

Separate from the runs page, agents can pop the flow visualiser into the right panel beside chat. The visualiser:

- Renders flows as a graph of cards connected by lines
- Animates changes when the flow file is edited live
- Lets the agent steer the view with a `panel_command` tool (focus a step, zoom, push / pop a sub-flow, close)
- Uses a rough-pencil style that keeps cards readable without feeling sterile
- Collapses single-branch IFs and inlines error / timeout handlers to cut visual noise
- Hides incoming lines on hub cards with 4+ incomers (click to toggle them back on)

The right-panel visualiser is a good choice when the operator wants to look at the flow structure without leaving the chat.

## Triggers (automation)

Flow trigger source stays plain English. Machine trigger metadata belongs to the runtime build, not the operator-facing flow text.

Automatic trigger execution uses the compiled-artifact runtime: a trigger should start the latest accepted build for a flow, not dispatch `FLOW.md` step text directly.

Webhook triggers ship as persistent trigger subscriptions: each POST to a minted URL starts a run of the accepted build. They need `PLAYER_ONE_PUBLIC_URL` set and inbound webhooks enabled, and `flow.runtime.capabilities` reports both. Detail in `flow-webhooks`.

A flow triggered by an inbound channel message runs alongside the agent by default: the agent still answers in its per-sender chat. A flow can instead own those messages, so the flow is the only thing that responds and no chat is created. That is a real choice to offer the operator when a flow is meant to be the reply rather than a watcher, and `flowdown-compiler-triggers` owns how it is declared.

Providers are the runtime "watchers" for external sources. They live under `trigger-providers/<name>/` and emit normalised events such as `email.received`. A readable flow says "When a new support email arrives"; the provider handles inbox polling, cursors, credentials, and event emission.

Default to separate provider instances for separate concrete configs, such as
one email provider instance for support and another for billing. Use a
multi-source provider only when the external system works better with one shared
watcher, and make that topology explicit in the provider config and review
evidence.

Provider setup happens entirely in chat through `provider-setup`. The
build chat tells the operator the concrete steps to wire the source up
(do not ask technical questions about payload shapes — figure those out
from your knowledge or the captured sample event), captures one real
sample, registers the provider, gets explicit operator approval, then
activates. See `provider-setup` for the full ritual and PROVIDER.md
shape.

The Triggers tab in `/manage/flows/providers` shows the same provider evidence and approval checks, but it is not required for the workflow. The UI is a review surface; the runtime methods are the control surface.

## Operator-in-the-loop

Compiled artifacts keep the operator in the loop from inside a flow:

- **`**ASK OPERATOR:**`** in source tells the compiler where human approval is required.
- The compiled artifact uses the runtime/API surface to notify or ask the operator. The runtime spawns a fresh mediator subagent on demand, so a flow can pause for operator input regardless of how it was started (cron, webhook, channel message, direct call, or manual trigger fire).
- Provider activation is also operator-gated. The LLM may perform the final `flow.providers.setState` call only after the operator clearly approves activation.

## Authoring principles (encoded in the flowdown skill)

Two principles the authoring guide teaches, driven by real failures:

1. **Steps say what, not how.** Step prose describes outcomes ("check all inboxes for unread emails"). Implementation detail belongs in `> Hint:` or `> **Notes:**`. Inline shell commands make flows brittle.
2. **Steps are phase boundaries, not loop bodies.** The compiler can generate loops, queues, schemas, files, and helper functions inside the artifact. `FLOW.md` should describe business phases such as "review every unread email", not queue mechanics or per-item runtime plumbing.

## Routing

- The main agent's decision tree routes repeatable-process asks to `flow-router`, which then chooses authoring, linting, compilation, run management, trigger setup, provider approval, or debugging.
- `context_search` surfaces relevant flows alongside skills, memory, and FTS hits — agent-local flows get a boost over shared ones.
- The searchable `work-router` detects flow-shaped work with its execution-shape gate, and carries the detailed decision tree for choosing between inline work, a scheduled task, a job, and Flowdown.

### Flowdown route map

Use this map whenever a user mentions flows, Flowdown, `FLOW.md`, compiling, accepted builds, triggers, providers, or flow runs.

| User intent | Signals | Read next | Action |
|---|---|---|---|
| Explain Flowdown | "what are flows?", "how does Flowdown work?", "job vs flow?" | `player-one-flows`, maybe `player-one-orchestration` | Answer in operator terms. Do not start authoring unless asked. |
| Decide if work should become a flow | "make this repeatable", "every time this happens", "run this every morning", "approval/audit needed" | `work-router`, then `flowdown` if yes | Recommend a flow only when repeatability, audit, approvals, or automation justify it. |
| Author or edit source | "write a flow", "create FLOW.md", "edit this flow", "it looks like code" | `flowdown` | Co-author readable business source. Ask practical exception questions when the process is under-specified. |
| Lint, review, or preview | "check this flow", "lint it", "does this read properly?", "safe to compile?" | `flowdown` | Run lint, fix code-like wording, and preview with the visualiser. |
| Compile or recompile | "compile this", "make it runnable", "build the artifact", "test this for real" | `flowdown-compile` | Create a background compile job. One worker writes the artifact + manifest + notes and calls `flow.build` itself; smoke is the contract. |
| Accept or run | "run this flow", "kick it off", "start the accepted build", "stop this run" | `flowdown-compile`, `flowdown-tools` | Use the compiled runtime. Compile first if no accepted build exists or source changed. |
| Invoke directly with args | "run X with these inputs", "call this flow as a tool", `flow.runs.start("name", {input: {...}})` | `flowdown-invoke`, `flowdown-tools` | Flows with an `## Entry Point` accept typed args and validate them via `validateEntryPointInput`. The operator has the same route: **Run** in the Flow library and the Flow configs table prompts for the declared parameters and sends them as `input`, so an Entry Point flow does not need an agent to start it. **A flow compiled before 2026-05-22 records no input schema**, so Run offers a recompile message instead of a prompt, and a direct start of it is refused rather than run: without the schema the start would silently take the trigger branch and report success having done nothing. Its trigger still fires normally — only the direct start is refused, and recompiling restores the prompt. Use direct invocation for app-shaped flows; use triggers for event-shaped ones. |
| Manage tool surface | "what CLI should I use?", "which method lists providers?", "where is the SDK?", "check provider approval" | `flowdown-tools` | Use documented CLI and runtime paths and methods. Do not invent commands or flags. |
| Set up automatic starts | "run every weekday", "when an email arrives", "watch this API", "connect this webhook" | `provider-setup`, plus `flowdown-tools` | Tell the operator the steps; capture a real sample event; register; activate after explicit approval. |
| Approve or activate provider | "approve this provider", "turn on this trigger", "is this provider ready?" | `provider-setup`, `flowdown-tools` | Inspect `flow.providers.approval`, explain evidence, activate only after explicit approval and no blockers. |
| Debug trigger/provider/run | "did not fire", "fired too often", "provider approval failed", "artifact crashed" | `trigger-debugging`, `flowdown-tools`, then `flowdown` or the relevant per-kind worker skill (e.g. `flowdown-compiler-node`) as needed | Debug source trigger, accepted build, provider state, event audit, trigger match, source hash, artifact run, logs, result, and healing. |
| Credentials or secrets | "connect account", "API key", "password", "OAuth" | `nano-agent-security`, `connect-credentials-router` to store one, `vault-router` to use one | Collect secrets through a card's secret field and vault references. Never put them in `FLOW.md`, provider notes, or chat. |

## Creative compositions

- **Cron-triggered morning briefing.** A flow runs every weekday, pulls data from a few sources, composes a summary, and delivers it via the operator's preferred channel.
- **Poll → act → notify.** A poller watches an external endpoint; when its state hash changes, a flow kicks off to deal with the change, finishes, and announces the outcome.
- **Operator-gated deploy.** A flow runs a safe preflight, then `ASK OPERATOR:` for approval before doing anything destructive.
- **Flow-calls-job.** A lightweight flow detects a condition and calls `**RUN JOB:**` to hand off the heavy coordinated work to a job; the flow resumes when the job completes.
- **Sub-flow library.** Keep common subroutines as named flows; other flows call them with `**RUN FLOW:**`. Reuse instead of copy-paste.
- **Form-driven process.** A flow opens a `form` card in its first step to gather inputs, then proceeds. Good for processes where you want structured input up front rather than mid-run.
- **Live editing.** With the visualiser open in the right panel, an agent can edit a flow file and the graph redraws. Useful for "watch me change this, is this what you want?" collaboration.

## Current gaps

- Recovery after a platform restart for in-flight engine runs — current behaviour is to reap orphaned runs rather than resume them.
- Flow listing / creation UI — today flows are created as files; a UI surface is planned.
- Some provider security backstops are still maturing, especially host enforcement and spam circuit-breaker behaviour across restarts.
- Provider approval pane context is not yet injected into chat automatically. Agents should call `flow.providers.approval` when they need the latest checks.

## Related skills

- `flowdown` — authoring, linting, and previewing readable Flowdown source
- `flow-shapes` — the shape catalogue: what each shape automates, the reference flow to copy, and when to pick it
- `flow-router` — chooses the correct Flowdown sub-workflow before acting
- `flowdown-compile` — operator entry point: creates a managed compile job
- `flowdown-compile-coordinator` — coordinator-session method: one coding worker for simple flows, or a reasoning planner followed by the coding worker for complex flows
- `flowdown-compile-plan` — the compact five-section compile context, written by the simple compiler itself or by the complex-flow planner
- `flowdown-compiler-architect` — selective discover-then-output pattern used only when a separate reasoning stage is justified
- `flowdown-compiler-node` — the per-kind worker procedure for `kind: node` flows (writes artifact + manifest + notes, calls `flow_build`). Future kinds (Python, node-red, etc.) get sibling skills `flowdown-compiler-<kind>`.
- `flowdown-compiler-system` — the compiler agent's persistent identity / mental model
- `flowdown-tools` — concrete CLI and runtime method surface for Flowdown lifecycle operations
- `provider-setup` — operator-chat-led trigger source setup (any kind: webhook, poller, IMAP, channel-message, cron, listener)
- `trigger-debugging` — diagnose "trigger isn't firing as expected"
- `player-one-orchestration` — how flows compose with jobs
- `work-router` — routing between chat / flow / job tiers
