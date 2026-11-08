---
name: flowdown-tools
description: The Flowdown tool surface — runtime verbs for artifacts (SDK / CLI / runtime RPC), runtime management methods for the build chat and coordinator, provider lifecycle, build/run management, diagnostics.
color: slate
emoji: "🛠️"
vibe: The control surface for Flowdown builds, runs, providers, and runtime diagnostics.
metadata:
  player-one:
    emoji: "\U0001F6E0"
    always: false
    summary: "Reference for the Flowdown tool surface: the runtime verbs and rt.* SDK compiled artifacts call (ask_human, notify, state, waits, webhooks, contacts), smoke and exit-code rules, and the management tools for providers, builds, runs and triggers: list, inspect, read the events of or clear flow runs, walk run trees, list, pause, resume, unregister or test-fire a flow's triggers, observe versus handle subscriptions, flowdown doctor. Applies when inspecting or debugging a flow run or trigger, or writing against those verbs. Starting a flow is flowdown-invoke."
tags: [flowdown, sdk, cli, runtime, providers, gateway-methods]
disable-model-invocation: true
---

# Flowdown Tools — surface reference

Single source of truth for the Flowdown runtime plus the runtime control surface. Other skills link here. If a smoke / invocation / exit-code rule lives elsewhere, this file overrides.

## v6: one tool surface, two layers

A flow's SHAPE decides how it is built and driven, NOT what a running flow can
reach for. So the bulk of the surface is **common to every shape** — including
the LLM-driven agent and llm-stepped shapes — and a small set is shape-private.
Any shape can therefore invoke any other shape (an agent flow can
`flow_runs_start` a state machine; an llm-stepped step can `RUN FLOW` a report
flow). That cross-shape composition IS the unification payoff.

- **Layer 0 — common core (every shape):**
  - composition/control: `flow_describe`, `flow_runs_start` (run ANY flow of ANY
    shape; the `RUN FLOW:` keyword resolves here), `flow_runs_get` / `_list`,
    `ask_flow`;
  - run identity: `flow_response` — report a result back INTO a run, quoting its
    short `code` and authenticating with its private `key` (see
    `private-repo/1p/plans/flowdown-v6/sections/02-platform.md` → Run identity). The code references; the
    key authorises;
  - runtime verbs: `ask_human`, `ask_agent`, `notify_human`, `state.*`, `log`,
    `emitEvent`, `saveResult`, `heartbeat`, `await`;
  - platform: `channel_send`, `injectIntoSession`, contacts, webhooks, trigger /
    provider management.
- **Layer 1 — shape-private:**
  - state-machine: build-time `flow_build` + the compile tooling; run-time the
    `rt.*` artifact SDK (below).
  - llm-stepped: `flow_step` (the StepBriefing pull loop) — see
    `flowdown-executor`. It can still call every Layer-0 tool from a step.
  - agent: the concierge actions, driven via `flow_runs_start({action: …})` on
    the backbone (start / send / status / close); plus `flow_response`. See
    `agent-flow-router` / `concierge`.

The rest of this file documents the Layer-0 runtime verbs + the state-machine
SDK in full.

Three surfaces:

- **Runtime verbs** — what artifacts use. The same 12 verb groups exposed three ways:
  - `rt.*` methods on the `FlowdownRuntime` SDK
  - `flowdown <verb>` CLI (for language-agnostic artifacts or debugging)
  - `flow.runtime.<verb>` runtime RPC (canonical wire; SDK + CLI both speak this)
- **Runtime management methods** — RPCs the build chat, coordinator, UI, and tests use. NOT for use from inside an artifact.

For authenticated external calls, artifacts use `rt.credentials.request/use/release` with an opaque broker binding derived from durable assignment. They never read credentials from files or environment variables.

Full spec: [SURFACE.md](private-repo/1p/plans/runtime/PLAN.md).

## How a v4 artifact actually runs

A compiled artifact is **not a long-lived process**. The runtime spawns it once on trigger, then once per matched event. Each invocation is a single OS process doing one of three jobs:

| `PLAYER_ONE_INVOCATION_REASON` | What runs | How it ends |
|---|---|---|
| `trigger` | Read `PLAYER_ONE_FLOW_INPUT_JSON.payload`, fire `rt.ask_*`, register `rt.await({match})`, exit 0. | exit 0 with open waits → **suspended** |
| `resume` | Read `PLAYER_ONE_RESUME_EVENT_JSON.event` (from `ask.completed`, `webhook.fired`, `timer.fired`, raw `channel.message`, any-of race), advance state machine on `__rt.step`, fire more asks OR call `rt.result(...)`. | exit 0 + open waits → suspended; OR `rt.result(...)` + exit 0 → **completed** |
| (final) | `rt.result({data})` + exit 0. | exit 0 + no waits + result → **completed** |

The artifact holds nothing in memory between invocations. Per-run state lives in `rt.state.*` (gone after `rt.result`); cross-run state under `FLOWDOWN_APP_DATA_DIR`. At-least-once delivery means resume events may be observed more than once — must be idempotent.

## Runtime verbs (the 12)

Same shape via SDK / CLI / RPC. CLI binary is `flowdown`; resolve via `FLOWDOWN_CLI_PATH`, otherwise `PATH`. Default-host paths:

- `<State dir>/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs`
- `/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs`

CLI writes JSON to stdout on success; diagnostics + errors to stderr.

### ASK — fire, get correlationId, resume via `await`

| SDK | CLI | Runtime RPC | Purpose |
|---|---|---|---|
| `rt.ask_human({target, goal, schema, ...})` | `flowdown ask-human --json '{...}'` | `flow.runtime.askHuman` | Human-mediated question. Returns `{correlationId}`. |
| `rt.ask_agent({prompt, schema, agent?, ...})` | `flowdown ask-agent --json '{...}'` | `flow.runtime.askAgent` | LLM call. Returns `{correlationId}`. |
| `rt.ask_flow({flowName, input, schema, ...})` | `flowdown ask-flow --json '{...}'` | `flow.runtime.askFlow` | Sub-flow run; resolves when child terminates. Returns `{correlationId}`. |

`AskHumanTarget` shapes (see [SURFACE.md § 3](private-repo/1p/plans/runtime/PLAN.md) + [CONTACTS.md § 3](private-repo/1p/plans/runtime/sections/08-contacts.md)):

- `{kind:"operator"}` — primary operator from contacts directory
- `{kind:"contact", id}` — named contact
- `{kind:"channel", channel, to, account?}` — explicit recipient, bypasses directory
- `{kind:"session", sessionKey}` — inject into existing session

### NOTIFY — one-way push, fire and forget

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.notify_human({target, message, urgency?})` | `flowdown notify-human --json '{...}'` | `flow.runtime.notifyHuman` |

No correlationId. Returns `{delivered: [{channel, ok}]}` synchronously.

### EMIT — ambient observability + per-run state

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.log({level, message, data?})` | `flowdown log <message> [--level X] [--data-json J]` | `flow.runtime.log` |
| `rt.status({message, data?})` | `flowdown status <message> [--data-json J]` | `flow.runtime.status` |
| `rt.progress({completed, total?, label?})` | `flowdown progress --completed N [--total N] [--label T]` | `flow.runtime.progress` |
| `rt.event({type, payload?})` | `flowdown event <type> [--payload-json J]` | `flow.runtime.event` |
| `rt.state.get({key})` | `flowdown state-get --key K` | `flow.runtime.state.get` |
| `rt.state.set({key, value})` | `flowdown state-set --key K --value-json J` | `flow.runtime.state.set` |
| `rt.state.delete({key})` | `flowdown state-delete --key K` | `flow.runtime.state.delete` |
| `rt.result({data})` | `flowdown result --json J` | `flow.runtime.result` (terminal — call once) |
| `rt.heartbeat()` | `flowdown heartbeat` | `flow.runtime.heartbeat` (within-invocation only) |

State keys starting with `__rt.*` are reserved for compiler-emitted state-machine cursors. User state goes under any other key.

### SUSPEND — the only way to wait

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.await({match, timeoutMs?})` | `flowdown await --match-json '{...}' [--timeout-ms N]` | `flow.runtime.awaitRegister` |

After `rt.await` the artifact MUST exit 0. Runtime treats exit-0-with-open-waits as **suspended**, exit-0-with-no-waits-and-no-result as **completed**, non-zero as **failed**. The dispatcher re-spawns with `PLAYER_ONE_INVOCATION_REASON=resume` and `PLAYER_ONE_RESUME_EVENT_JSON` set on match.

`EventMatcher` kinds: `correlation`, `channel_message`, `webhook`, `timer`, `flow.event`, `any_of: [...]`. See [SURFACE.md § 5](private-repo/1p/plans/runtime/PLAN.md).

### WEBHOOK — register external callback URL

> **Status:** Shipped. Domain in `plugin/src/webhooks/` (peer to runtime — registry isn't flow-specific). Verb is feature-namespaced (`webhook.*`, not `flow.runtime.webhook.*`). Both modes (one-shot per-run + persistent triggers) live, see [`flow-webhooks` skill](../flow-webhooks/SKILL.md).

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.webhook.register({expiryMs})` | `flowdown rpc webhook.register --json '{...}'` | `webhook.register` |
| `rt.webhook.revoke({name})` | `flowdown rpc webhook.revoke --json '{...}'` | `webhook.revoke` |

Returns `{correlationId, url}`. Artifact passes the URL to the external system; on POST runtime publishes `webhook.fired {correlationId, payload:{method, headers, body}}` onto the bus. Match with `await({kind:"webhook", correlationId})`.

### LIST — visibility / management

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.asks.list({ownerRunId?, status?, limit?})` | `flowdown asks-list [--owner-run-id ID] [--status S]` | `flow.runtime.asks.list` |

Read-only. Used by UI / diagnostics / operator-side inspection.

### MEDIA — read attachments from inbound channel events

> **Status:** Design-locked in [SURFACE.md § 3](private-repo/1p/plans/runtime/PLAN.md), not yet implemented (no `media.ts` in `plugin/src/runtime/`). Compilers should NOT emit `rt.media.read` until this lands. Flows needing attachments today fall back to the channel plugin's existing media surface.

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.media.read({ref})` | `flowdown rpc flow.runtime.media.read --json '{"ref":"..."}'` | `flow.runtime.media.read` |

Returns `{contentType, bytes, filename?, sizeBytes}`. Refs scoped to originating run + channel plugin; expire on the channel's media-cache schedule (typically 24h ephemeral, longer for email/file-backed).

### CONTACTS — read the directory

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.contacts.find({channel, address})` | `flowdown contacts-find-by-address --channel C --address A` | `flow.runtime.contacts.findByAddress` |
| `rt.contacts.get({id})` | `flowdown contacts-get --id I` | `flow.runtime.contacts.get` |
| (SDK helper) | `flowdown contacts-find` | `flow.runtime.contacts.find` (list contacts) |
| (SDK helper) | `flowdown contacts-primary [--kind operator]` | `flow.runtime.contacts.primary` |

Read-only for artifacts. Contact lifecycle (add/edit/remove) is owned by operator UI + agent's `contacts.*` tools. A flow that wants a new contact added should `notify_human` and let the operator decide. See [CONTACTS.md](private-repo/1p/plans/runtime/sections/08-contacts.md).

### TIMER — keep an open ask alive

| SDK | CLI | Runtime RPC |
|---|---|---|
| `rt.touch({correlationId})` | `flowdown touch --correlation-id ID` | `flow.runtime.touch` |
| `rt.extend({correlationId, addMs})` | `flowdown extend --correlation-id ID --add-ms N` | `flow.runtime.extend` |

Runtime auto-touches `idleDeadline` on any inbound on the bound channel, so manual `touch` is only needed before silent thinking; `extend` is for when the conversation needs more time than the original hard deadline.

## How `ask_human` completes

`rt.ask_human({target, goal, schema})` returns `{correlationId}`. Artifact then `awaitMatch({match:{kind:"correlation", id: correlationId}})` and exits 0.

Runtime resolves the target to channel + address (operator/contact → directory; channel/session → direct), sends the goal text as a real message, records a pending ask keyed by the destination conversation.

When the addressed human replies on that channel, dispatcher matches the inbound and publishes `ask.completed` with the full inbound envelope (`text`, `subject`, `senderId`, `channel`, `accountId`, `receivedAt`, plus `raw`). Artifact resumes via `PLAYER_ONE_RESUME_EVENT_JSON`.

No LLM acts as the human. The only way an `ask_human` completes is a real inbound on the resolved conversation, a `cancel`, or one of the two timeouts (`idle` / `hard_deadline`). For LLM judgement (classify / extract / decide), call `rt.callAgentJson` / `rt.callAgent` / `rt.askAgent` — separate verbs with their own contract.

## Smoke is the contract

`flow.build`'s acceptance checks:

1. Required manifest fields are present and referenced files exist.
2. Every `smokeRuns[]` case has one unambiguous start input and a valid tape.
3. Each case runs independently through the compiled state machine.
4. The process and runtime finish successfully.
5. No saved result reports `ok:false` or a failure-shaped code.
6. Every state-machine case returns its exact declared `expectedResult.code`.
7. Ordered per-case evidence is persisted on the accepted build.

No shape-validator, no contracts file, no evidence directory.

### Each smoke case is independent

Three env vars are set:

- `FLOWDOWN_TEST_MODE=1`
- `FLOWDOWN_ACCEPTANCE_SMOKE=1`
- `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`

Each `flow_build` attempt receives a fresh app-data directory. Cases within that attempt share it, so deliberate deduplication cases work, but a rejected attempt cannot contaminate the next. Each case starts a fresh acceptance run. Modern `smokeRuns` resolve every reached agent call from an exact case-local `call_agent:conversation=<id>:step=<step>` fixture and every reached child flow from `ask_flow:flowName=<name>[:step=<step>]`. The runtime validates each payload against the requested result schema and drives child results through the normal correlation wait and resume path. A missing fixture fails before provider or child dispatch. Legacy top-level smoke input/tape remains compatible with its real-call fallback while retaining acceptance identity and side-effect guards in child runs.

Human asks keep the real pending-ask, suspend, prose-completion and resume path. External delivery stays suppressed. `rt.notify_*` records without delivery, and direct external libraries still require their own smoke guard. A structured human reply parser may have its own deterministic `call_agent:conversation=human-reply:step=<step>` fixture without bypassing the suspend/resume lifecycle.

Agent calls omit `agentId` by default and therefore use passthrough. A flow may target a named reasoning agent only when it deliberately needs that agent's tools, workspace or memory. The run's grant admits passthrough, the agent the run belongs to, and each agent the sealed FLOW.md names as `agent:<id>` under `## Requires`; a call to any other agent is refused with 403 `runtime grant does not allow agent <id>`, and the build refuses a declared agent that does not exist before acceptance.

External libs the artifact uses directly (Stripe SDK, IMAP, raw `fetch`, file writes outside `FLOWDOWN_APP_DATA_DIR`) are NOT covered. Templates burn in `if (!SMOKE) { /* external */ }` guards at every external-call site.

### Tape entries match calls by `smokeKey`

Each tape entry's `for` matches the calling step's `metadata.__rt.smokeKey`:

```jsonc
// in artifact:
rt.ask_human({ ..., metadata: { __rt: { smokeKey: "ask_human:step=decide_refund" } } })

// in manifest.smokeTape:
{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved" } }
```

Any deterministic scheme works as long as keys match. Payloads must validate against the ask's schema.

Multi-branch coverage uses ordered independent cases: `smokeRuns: [{name, trigger?, input?, tape:[...], expectedResult:{code}}, ...]`. The platform does not flatten their tapes. A trigger fixture becomes that case's real start envelope and must match exactly one manifest subscription. A case may instead use one legacy `for:"trigger:..."` tape entry, but never both forms or more than one initial trigger.

An empty tape is valid when the case makes no asks. A trigger-backed flow still requires a trigger fixture or explicit input. Use unique event IDs except for a deliberate duplicate case. `flow_build` returns `acceptance.runs[]`; every item must pass with its expected result code.

## Valid outcomes and faults

Read run status and saved result separately:

- A valid handled negative outcome has runtime status `completed` and a positive result such as `{ok:true, code:"ignored_not_relevant"}`.
- A flow obligation failure has runtime status `completed` but saves `ok:false`.
- An execution fault has runtime status `failed`, `stopped` or `cancelled`, or records an artifact exception, timeout or fixture/grant failure.

Do not call an execution fault a platform issue until runtime and flow-runtime evidence identifies a platform-owned mechanism. Until then, it might be a platform issue.

Missing agent fixture, wait payload or human reply rejects the affected case with its exact marker.

Full contract: [SURFACE.md § 9](private-repo/1p/plans/runtime/PLAN.md).

## Exit codes

The artifact does not signal "suspended" with a special code. Runtime infers from open waits at exit-0:

| Code | Open waits | `rt.result` called | Outcome |
|---|---|---|---|
| 0 | yes | — | **Suspended** — dispatcher re-spawns on match |
| 0 | no | yes | **Completed** with result |
| 0 | no | no | **Completed** (no work to do) |
| non-zero | — | — | **Failed** — healing analysis may trigger |
| 2 | — | — | Invalid CLI input (artifact bug) |

After `rt.await` exit 0. After `rt.result(...)` exit 0 — further `rt.*` calls are no-ops.

## Runtime management methods

### Build / compile

- `flow.compile.start` — start managed compile job
- `flow.build` — register a compiled artifact (static check + smoke tape replay + trigger registration). Returns `{build, acceptance, triggers}`.
- `flow.builds.get` / `.list` / `.cleanup`

`flow.build` request shape (v4):

```jsonc
{
  "workspaceId": "...",
  "flowName":    "...",
  "flowPath":    "flows/<name>/FLOW.md",
  "sourceText":  "...",
  "artifact":    { "command": "node", "args": ["artifact.mjs"], "cwd": "..." },
  "triggerSubscriptions": [...],
  "smokeRuns": [
    {
      "name": "approved",
      "expectedResult": { "code": "approved" },
      "trigger": { "payload": { "message": { "channel": "email", "accountId": "support", "senderId": "sender@example.com", "messageType": "text", "text": "Please review" } } },
      "tape": [{ "for": "ask_human:step=decide", "payload": { "outcome": "approved" } }]
    }
  ],
  "bindings":    { "credentials": [...] }
}
```

Use `smokeRuns` for new compiles. Single-case `smokeTape` and legacy `smokeInput` remain compatibility inputs, but must not be combined with `smokeRuns`.

### Runs

- `flow.runs.start` / `.stop` / `.get` / `.list` / `.events`

### Providers

- `flow.providers.list` / `.get`
- `flow.providers.register` — register or refresh from workspace files
- `flow.providers.approval` — readiness summary
- `flow.providers.setState` — refuses `active` while approval has a `block`
- `flow.providers.start` / `.stop` / `.restart`
- `flow.providers.events` — list events emitted
- `flow.providers.sample` — run a draft provider once

### Events / state

- `flow.events.emit` — provider-only push into dispatcher
- `flow.events.list` / `.replay`
- `flow.providerState.get` / `.set` / `.delete` — provider-scoped state

### Trigger management (runtime methods — UI uses directly)

- `flowdown.triggers.list` — enumerate all subscriptions
- `flowdown.triggers.setState` — pause (`disabled`) / resume (`active`)
- `flowdown.triggers.killAll` — disable everything (UI-only sledgehammer)
- `flowdown.triggers.testFire` — fire one immediately
- `flowdown.triggers.reregisterFlow` — re-register from current source
- `flowdown.triggers.unregisterFlow` — DELETE all triggers for a named flow

Agents access the same operations via the `flow-triggers` toolset (below). `killAll` is UI-only.

### Contacts (agent-side, not artifact-side)

Contacts directory writes go through ONE agent-callable tool — `contacts_manage` — not individual runtime methods. The tool factory captures workspaceId at registration.

| Action | Purpose |
|---|---|
| `contact.create` | Add a person |
| `contact.update` | Change displayName / kind / isPrimary / metadata |
| `contact.delete` | Remove (cascades channel rows) |
| `channel.add` | Add a way to reach a person |
| `channel.update` | Change a channel row |
| `channel.delete` | Remove a channel row |
| `list` | Read-side convenience |

Artifacts do NOT call `contacts_manage` — they use read-only `rt.contacts.*`. See `runtime/contactsAgentTools.ts` and [CONTACTS.md § 4](private-repo/1p/plans/runtime/sections/08-contacts.md).

## Run management — agent tools (the `flow-runs` toolset)

The `flow-runs` toolset.

| Tool | Purpose |
|---|---|
| `flow_runs_list` | Recent runs, most recent first. Filter by `workspaceId` / `flowName` / `status`. Default limit 50, max 500. |
| `flow_runs_get` | One run's full record: status, terminalReason, output, waitState, timestamps. `runId` is from `flow_runs_start` / `flow_runs_list` / `flow_build.acceptance.smokeRunId` — **never a `flow_build_*` id** (that's a build id, not a run id). |
| `flow_runs_events` | Event timeline for a single run. Optional `since` (ms), `kinds` filter, `limit` (default 1000, max 10000). For `runtime_log`, level is in `payload.level`. |
| `flow_runs_tree` | Walk parent + child runs from a root id. |
| `flow_runs_clear` | **Delete terminal run history** (+ their events/waits) to reclaim space / cut noise. `workspaceId` required; optional `flowName` / `status` / `olderThanMs`. NEVER deletes running/suspended/awaiting_child runs (returned as `skipped`). Returns `{deleted, skipped, eventsDeleted, waitsDeleted}`. |
| `flow_runs_start` | **Invoke a compiled direct-callable flow.** Requires `## Entry Point` — others return `not_direct_callable`. Always run `flow_describe` first; this tool validates before spawning. Hand-written artifacts skip the gate: pass `artifact:{command,args,cwd}`. |
| `flow_describe` | **Discover-before-call.** Returns `{flow: {name, description, triggers, entryPoint?, directCallable, howToInvoke}}`. Check `directCallable` FIRST. If true, `entryPoint.inputSchema` is the contract and `exampleCall` is a natural-language model. See `flowdown-invoke`. |

## Trigger management — agent tools (the `flow-triggers` toolset)

The `flow-triggers` toolset.

| Tool | Purpose |
|---|---|
| `flow_triggers_list` | Enumerate all triggers, optional `workspaceId` / `flowName` filter. |
| `flow_triggers_unregister_flow` | Unregister every live trigger for the named flow without deleting `FLOW.md` or build history. Repeated calls return `removed: 0` with `alreadyUnregistered: true`. **Not needed before a recompile**: an accepted build explicitly registers its current declarations again. |
| `flow_triggers_set_state` | Pause (`disabled`) or resume (`active`) by id, without deleting. |
| `flow_triggers_fire` | Fire immediately, bypassing natural condition. Optional `payload`. |

`killAll` is UI-only. `flow_triggers_fire` calls `fireCompiledTrigger` which needs the plugin api (bound once at plugin load via `bindFireApi` in `plugin/src/tools/flow-triggers.ts`); `fire_api_unbound` means the plugin isn't in a callable state.

There is no `flow_triggers_reregister_flow`: re-registering triggers from current source is what an accepted `flow_build` already does, so it would be a redundant duplicate.

## Subscriptions

A flow's subscription lives in `manifest.triggerSubscriptions`:

```json
{
  "triggerSubscriptions": [
    { "providerName": "telegram-bot-default", "eventType": "channel.message", "filter": { "messageType": "text" }, "handling": "observe" },
    { "kind": "cron", "schedule": "0 10 * * 1,3,5", "timezone": "UTC" }
  ]
}
```

A `kind: "cron"` row is the scheduler's: `schedule` is a five-field cron expression, `timezone` an IANA name. It registers active on acceptance with no readiness step. Registered when the build is accepted. `flow_triggers_unregister_flow` leaves an internal tombstone so source/build discovery cannot silently reactivate it; accepting a later build explicitly replaces that state. Deleting a flow is a separate source-file lifecycle operation. `filter` is a simple key-path equality check at dispatch time — detailed business filtering belongs in the artifact.

`handling` sits beside `filter` and is a dispatch-time property of the subscription rather than part of the match. `"observe"`, the default, runs the flow and leaves the agent its ordinary turn on the message. `"handle"` claims the message in the `inbound_claim` step: the flow runs identically, and no agent turn is made and no per-sender chat is created. When several subscriptions match one message and any one of them handles, the message is claimed and the observing flows still run beside it. A value that is neither is refused when the build is accepted, naming the two it takes; at dispatch an unrecognised value reads as `"observe"`.

A subscription id is a hash over its declaration, and the declaration is the manifest row spread whole, so a row that gains `handling` is a different subscription: it registers staged `disabled` and does not inherit the old row's `active` state. Adding `handling` to a live flow stops it firing until the trigger is activated again. A row that carries no `handling` keeps its id and its state across a roll.

What happens to a message no flow claimed is the account's `inbound.unclaimed`, `agent` (the default) or `none`, read and written with the owner-only `channel_inbound` tool. `trigger-debugging` owns the diagnosis when a message goes missing.

## Who calls what

| Surface | Calls |
|---|---|
| Build chat (main agent) | `flow.providers.list/register/setState`, `flow.compile.start`, `flow.runs.start/list`, `*.list` / `*.get`. Contacts CRUD via `contacts.*` agent tools. |
| Compile coordinator | Typed capability and readiness checks plus platform job APIs. Does NOT call `flow.build`. |
| Compile worker | `flow.build` (with retry budget for smoke failures). Nothing else. |
| Flow artifact | Runtime verbs only — `rt.*` via SDK or `flowdown <verb>` CLI. |
| Provider artifact | Runtime verbs (subset) + `flowdown rpc flow.events.emit` + `flow.providerState.{get,set,delete}`. |

## Local-only CLI commands

No runtime, no bridge. Safe from any dev shell or agent's `exec`.

| Command | Purpose |
|---|---|
| `flowdown lint <FLOW.md> [--flows-dir PATH]` | Static lint a `FLOW.md`. Returns JSON; non-zero exit on parse/structural errors. |
| `flowdown bindings check --requirements-file F.json --bindings-file F.json` | Validate bindings against requirements. |
| `flowdown commands` | Print local command catalogue. |
| `flowdown doctor [--runtime]` | Local CLI / runtime health. `--runtime` also probes the runtime bridge. |

## Diagnostics

```bash
flowdown doctor --runtime    # probe local CLI + runtime bridge
flowdown asks-list           # open asks for current run
```

```text
flow.events.list      { providerId: "..." }
flow.providers.events { providerId: "..." }
flow.runs.events      { runId }
flow.runtime.asks.list { ownerRunId, status }
```

## Deprecated v3 surfaces

Still callable for compatibility but should NOT appear in v4 compiles:

| v3 surface | v4 replacement |
|---|---|
| `flowdown operator-ask --message X --timeout-ms Y` (blocking) | `rt.ask_human({target:{kind:"operator"}, goal, schema, ...})` + `rt.await({kind:"correlation", id})` |
| `flowdown operator-notify --message X` | `rt.notify_human({target:{kind:"operator"}, message, urgency})` |
| `flowdown call-agent --prompt X --schema Y` (blocking) | `rt.ask_agent({prompt, schema})` + `rt.await({kind:"correlation", id})` |
| `tool channel_send {awaitReply: true}` (4h conversation lock) | `rt.ask_human(...)` |
| `tool operator_notify` / `tool operator_ask` aliases | `notify_human` / `ask_human` runtime verbs |
| `manifest.smokeInput` | `manifest.smokeRuns` with explicit per-case `input` or `trigger`; legacy input is compatibility-only |

V4 compiler should not emit deprecated calls. The CLI continues to accept them through a deprecation window for already-built v3 artifacts.
