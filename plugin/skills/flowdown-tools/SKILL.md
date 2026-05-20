---
name: flowdown-tools
description: The Flowdown tool surface — runtime verbs for artifacts (SDK / CLI / gateway RPC), mediator plugin tools, gateway management methods for the build chat and coordinator, provider lifecycle, build/run management, diagnostics. Reflects the Flow Runtime v4 contract.
color: slate
emoji: "🛠️"
vibe: The control surface for Flowdown builds, runs, providers, and runtime diagnostics.
metadata:
  openclaw:
    emoji: "\U0001F6E0"
    always: false
tags: [flowdown, sdk, cli, runtime, providers, gateway-methods, runtime-v4]
disable-model-invocation: true
---

# Flowdown Tools — surface reference

This is the single source of truth for the Flowdown runtime + gateway
control surface. Other skills link here rather than duplicate the
contract. If you find a smoke / invocation / exit-code rule
elsewhere, this file overrides it.

Three surfaces, deliberately separate:

- **Runtime verbs** — what compiled artifacts use to talk to the
  runtime. The same 12 verb groups are exposed three ways:
  - `rt.*` methods on the `FlowdownRuntime` SDK (the in-process
    JS class artifacts default to)
  - `flowdown <verb>` CLI (for language-agnostic artifacts or
    hand-shelled debugging)
  - `flow.runtime.<verb>` gateway RPC (the canonical wire protocol;
    SDK + CLI both speak this)
- **Mediator plugin tools** — `complete_ask` / `fail_ask` / `touch` /
  `extend`. The host LLM session that owns an `ask_human` calls
  these via the OpenClaw plugin tool surface. NOT runtime verbs;
  NOT for artifacts.
- **Gateway management methods** — RPCs the build chat, coordinator,
  UI, and tests use to drive the lifecycle. NOT for use from inside
  an artifact.

For everything that isn't a platform-mediated call, artifacts use
normal language libraries (npm) and read credentials from
`<workspace>/config/credentials/<service>.json`.

Full surface spec: [SURFACE.md](../../planning/runtime-v4/SURFACE.md).

## How a v4 artifact actually runs

A compiled artifact is **not a long-lived process**. The runtime
spawns it once on trigger, then once per matched event after that.
Each invocation is a single OS process that does one of three jobs:

| `EASY_INVOCATION_REASON` | What runs | How it ends |
|---|---|---|
| `trigger` | Read `EASY_FLOW_INPUT_JSON.payload`, fire one or more `rt.ask_*` calls, register a `rt.await({match})`, exit 0. | exit 0 with open waits → **suspended** |
| `resume` | Read `EASY_RESUME_EVENT_JSON.event` (a `{type, payload}` produced by mediator reply / webhook callback / timer fire / channel inbound / any-of race), advance the state machine on `__rt.step`, fire more asks OR call `rt.result(...)`. | exit 0 with new open waits → suspended again; OR `rt.result(...)` then exit 0 → **completed** |
| (final) | Just `rt.result({data})` and exit 0. After `rt.result` the runtime treats further `rt.*` calls as no-ops. | exit 0 with no waits + result → **completed** |

The artifact holds nothing in memory between invocations. Per-run
state lives in `rt.state.*` (gone after `rt.result`); cross-run
state lives under `FLOWDOWN_APP_DATA_DIR`. At-least-once delivery
means a resume event may be observed more than once — the artifact
must be idempotent across replays.

## Runtime verbs (the 12)

The complete runtime surface. Same shape via SDK / CLI / RPC. The CLI
binary is `flowdown`; resolve via `FLOWDOWN_CLI_PATH`, otherwise
`PATH`. Default-host paths:

- `~/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs`
- `/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs`

The CLI writes JSON to stdout on success; diagnostics + errors to
stderr.

### ASK — fire, get correlationId, resume via subsequent `await`

| SDK | CLI | Gateway RPC | Purpose |
|---|---|---|---|
| `rt.ask_human({target, goal, schema, ...})` | `flowdown ask-human --json '{...}'` | `flow.runtime.askHuman` | Fire a human-mediated question. Returns `{correlationId}`. |
| `rt.ask_agent({prompt, schema, agent?, ...})` | `flowdown ask-agent --json '{...}'` | `flow.runtime.askAgent` | Fire an LLM call. Returns `{correlationId}`. |
| `rt.ask_flow({flowName, input, schema, ...})` | `flowdown ask-flow --json '{...}'` | `flow.runtime.askFlow` | Fire a sub-flow run; resolves when child terminates. Returns `{correlationId}`. |

`AskHumanTarget` shapes (see [SURFACE.md § 3](../../planning/runtime-v4/SURFACE.md) +
[CONTACTS.md § 3](../../planning/runtime-v4/CONTACTS.md)):

- `{kind:"operator"}` — primary operator from the contacts directory
- `{kind:"contact", id}` — named contact
- `{kind:"channel", channel, to, account?}` — explicit recipient, bypasses directory
- `{kind:"session", sessionKey}` — inject into an existing session (smoke / Pattern A pin)

### NOTIFY — one-way push, fire and forget

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.notify_human({target, message, urgency?})` | `flowdown notify-human --json '{...}'` | `flow.runtime.notifyHuman` |

No correlationId. Returns `{delivered: [{channel, ok}]}` synchronously.

### EMIT — ambient observability + per-run state

| SDK | CLI | Gateway RPC |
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

State keys starting with `__rt.*` are reserved for compiler-emitted
state-machine cursors — compilers may use that namespace freely; the
runtime no longer blocks artifact writes there. User state lives
under any other key.

### SUSPEND — the only way to wait

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.await({match, timeoutMs?})` | `flowdown await --match-json '{...}' [--timeout-ms N]` | `flow.runtime.awaitRegister` |

After `rt.await` the artifact MUST exit 0. The runtime treats
exit-0-with-open-waits as **suspended**; exit-0-with-no-waits-and-no-result
as **completed**; non-zero as **failed**. The dispatcher re-spawns the
artifact with `EASY_INVOCATION_REASON=resume` and
`EASY_RESUME_EVENT_JSON` set when a matching event lands.

`EventMatcher` kinds: `correlation`, `channel_message`, `webhook`,
`timer`, `flow.event`, `any_of: [...]`. See [SURFACE.md § 5](../../planning/runtime-v4/SURFACE.md).

### WEBHOOK — register external callback URL

> **Status:** Shipped. Domain in `plugin/src/webhooks/` (peer to runtime-v4 — the registry isn't flow-specific). Verb is feature-namespaced (`webhook.*`, not `flow.runtime.webhook.*`) so non-flow consumers can use the same surface. Both modes (one-shot per-run + persistent triggers) live, see [`flow-webhooks` skill](../flow-webhooks/SKILL.md).

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.webhook.register({expiryMs})` | `flowdown rpc webhook.register --json '{...}'` | `webhook.register` |
| `rt.webhook.revoke({name})` | `flowdown rpc webhook.revoke --json '{...}'` | `webhook.revoke` |

Returns `{correlationId, url}`. The artifact passes the URL to the
external system; on POST, the runtime publishes
`webhook.fired {correlationId, payload:{method, headers, body}}` onto
the bus. The artifact's `await({kind:"webhook", correlationId})`
matches.

### LIST — visibility / management

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.asks.list({ownerRunId?, status?, limit?})` | `flowdown asks-list [--owner-run-id ID] [--status S]` | `flow.runtime.asks.list` |

Read-only. Used by UI surfaces, diagnostics, operator-side inspection.
Not normally called from artifacts.

### MEDIA — read attachments from inbound channel events

> **Status:** Design-locked in [SURFACE.md § 3](../../planning/runtime-v4/SURFACE.md), not yet implemented in the gateway (no `media.ts` in `plugin/src/runtime-v4/`). Compilers should NOT emit `rt.media.read` calls until this lands. Flows that need attachments today should fall back to the channel plugin's existing media surface (channel-specific) and accept that the v4 unified `MediaRef` resolution is pending.

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.media.read({ref})` | `flowdown rpc flow.runtime.media.read --json '{"ref":"..."}'` | `flow.runtime.media.read` |

Returns `{contentType, bytes, filename?, sizeBytes}`. Refs are scoped
to the originating run + the channel plugin that produced them; they
expire on the channel's media-cache schedule (typically 24h ephemeral,
longer for email/file-backed). Persist bytes yourself if you need them
beyond the run.

### CONTACTS — read the directory

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.contacts.find({channel, address})` | `flowdown contacts-find-by-address --channel C --address A` | `flow.runtime.contacts.findByAddress` |
| `rt.contacts.get({id})` | `flowdown contacts-get --id I` | `flow.runtime.contacts.get` |
| (SDK helper) | `flowdown contacts-find` | `flow.runtime.contacts.find` (list contacts) |
| (SDK helper) | `flowdown contacts-primary [--kind operator]` | `flow.runtime.contacts.primary` |

Read-only for artifacts. Contact lifecycle (add/edit/remove) is owned
by the operator UI and the agent's `contacts.*` agent tools. A flow
that wants a new contact added should `notify_human` and let the
operator decide. See [CONTACTS.md](../../planning/runtime-v4/CONTACTS.md).

### TIMER — mediator-only

| SDK | CLI | Gateway RPC |
|---|---|---|
| `rt.touch({correlationId})` | `flowdown touch --correlation-id ID` | `flow.runtime.touch` |
| `rt.extend({correlationId, addMs})` | `flowdown extend --correlation-id ID --add-ms N` | `flow.runtime.extend` |

Only the mediator session that owns the ask may call these. Gateway
verifies the calling session matches the ask's `mediatorSessionKey`;
calls from other contexts return `unauthorized`. The runtime
auto-touches `idleDeadline` on inbound/outbound activity on the bound
channel — the mediator only needs `touch` manually before silent
thinking, and `extend` when the conversation genuinely needs more time.

## Mediator plugin tools

These are NOT runtime verbs. They live on the OpenClaw plugin tool
surface and are scoped to the session that holds an open ask. Call
sites:

- **Pattern A** — the operator's existing main session. The auto-loaded
  `flow-ask-mediator` skill + a `before_prompt_build` hook injects
  `PENDING_FLOW_ASKS` into the system prompt; the host LLM uses these
  tools to complete or fail the ask.
- **Pattern B/C** — a fresh mediator subagent spawned via
  `subagent.run` for ephemeral channels (web one-shot, email one-shot,
  etc.). Same tool surface, different session key.

| Tool | Purpose |
|---|---|
| `complete_ask({correlationId, payload})` | Submit the schema-validated typed payload; runtime publishes `ask.completed`. |
| `fail_ask({correlationId, reason})` | Give up; runtime publishes `ask.failed` with the reason. |
| `touch({correlationId})` | Reset the idle deadline (same as the mediator runtime verb above). |
| `extend({correlationId, addMs})` | Push the hard deadline. |

The runtime force-attaches `complete_ask` / `fail_ask` / `touch` /
`extend` to a session's API tools field for any turn where
`listOpenAsksForMediator(sessionKey).length > 0`. Compilers and
artifacts NEVER call these directly; only the mediator session does.

## Smoke is the contract

`flow.build`'s only acceptance checks are:

1. Required manifest fields are present.
2. Referenced files exist.
3. The artifact's compiled state machine plays through the
   manifest's `smokeTape` end-to-end without crashing.

There is no shape-validator, no contracts file, no evidence
directory. If the artifact's state machine plays through the tape
cleanly, it ships.

### Smoke runs in one process

When the platform runs an artifact under acceptance smoke, three env
vars are set:

- `FLOWDOWN_TEST_MODE=1`
- `FLOWDOWN_ACCEPTANCE_SMOKE=1`
- `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`

In smoke mode the runtime cheats so the whole flow can play out
without spawning child processes:

- `rt.await` does **not** terminate the process. The runtime
  synthesises a `correlationId` for each ask, then returns the next
  scripted event from `manifest.smokeTape` synchronously when the
  artifact awaits.
- `rt.notify_*` logs but doesn't deliver.
- `rt.webhook.register` returns a fake URL.
- `rt.touch` / `rt.extend` are no-ops.
- The run completes when the artifact calls `rt.result(...)`.

External libs the artifact uses directly (Stripe SDK, IMAP, raw
`fetch`, file writes outside `FLOWDOWN_APP_DATA_DIR`) are NOT
covered by the smoke env vars. Templates burn in the
`if (!SMOKE) { /* external call */ }` guard at every external-call
site.

### Tape entries match calls by `smokeKey`

Each tape entry's `for` field matches the calling step's
`metadata.__rt.smokeKey`:

```jsonc
// in artifact:
rt.ask_human({ ..., metadata: { __rt: { smokeKey: "ask_human:step=decide_refund" } } })

// in manifest.smokeTape:
{ "for": "ask_human:step=decide_refund", "payload": { "outcome": "approved" } }
```

The compiler chooses the smokeKey scheme — step name, source
position, hash — as long as the same key appears on the manifest
entry AND on the matching call. Tape payloads must validate against
the ask's schema.

For multi-branch coverage (e.g. testing approve AND decline paths
separately), use `smokeRuns: [{tape:[...]}, {tape:[...]}]`. The
platform plays each tape in turn for acceptance.

A missing tape entry causes `smoke_tape_exhausted` and the build is
rejected.

Full smoke contract:
[SURFACE.md § 9](../../planning/runtime-v4/SURFACE.md#9-smoke-contract).

## Exit codes

The artifact does not signal "suspended" with a special code. The
runtime infers it from open waits at exit-0:

| Code | Open waits | `rt.result` called | Outcome |
|---|---|---|---|
| 0 | yes | — | **Suspended** — dispatcher re-spawns on match |
| 0 | no | yes | **Completed** with result |
| 0 | no | no | **Completed** (no work to do) |
| non-zero | — | — | **Failed** — healing analysis may trigger |
| 2 | — | — | Invalid CLI input (artifact bug) |

After `rt.await` the artifact MUST exit 0. Don't try to keep
running. After `rt.result(...)` the artifact MUST exit 0 — further
`rt.*` calls are no-ops.

## Gateway management methods

### Build / compile

- `flow.compile.start` — start a managed compile job
- `flow.build` — register a compiled artifact (static check + smoke
  tape replay + trigger registration). Returns `{build, acceptance, triggers}`.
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
  "smokeTape":   [{ "for": "ask_human:step=decide", "payload": { ... } }, ...],
  // OR for multi-branch coverage:
  // "smokeRuns": [{ "tape": [...] }, { "tape": [...] }],
  "bindings":    { "credentials": [...] }
}
```

Note: `smokeInput` (v3) is gone; `smokeTape` (or `smokeRuns`) is the
v4 acceptance contract. Each tape entry has a `for` key matching the
artifact's `metadata.__rt.smokeKey` on the corresponding `ask_*` /
`await` call.

### Runs

- `flow.runs.start` / `.stop` / `.get` / `.list` / `.events`

### Providers

- `flow.providers.list` / `.get`
- `flow.providers.register` — register or refresh from workspace files
- `flow.providers.approval` — readiness summary
- `flow.providers.setState` — state change; refuses `active` while
  approval has a `block`
- `flow.providers.start` / `.stop` / `.restart` — control artifacts
- `flow.providers.events` — list events emitted by a provider
- `flow.providers.sample` — run a draft provider once

### Events / state

- `flow.events.emit` — provider-only push into the dispatcher
- `flow.events.list` / `.replay`
- `flow.providerState.get` / `.set` / `.delete` — provider-scoped state

### Trigger management

Gateway methods (UI calls these directly):

- `flowdown.triggers.list` — enumerate all subscriptions
- `flowdown.triggers.setState` — pause (`disabled`) / resume (`active`)
- `flowdown.triggers.killAll` — disable everything (sledgehammer; UI-only)
- `flowdown.triggers.testFire` — fire one immediately
- `flowdown.triggers.reregisterFlow` — re-register triggers from current source
- `flowdown.triggers.unregisterFlow` — DELETE all triggers for a named flow

Agents access the same operations via the **`flow-triggers` toolset**
(see "Trigger management — agent tools" below). `killAll` is
deliberately UI-only; the agent toolset omits it to avoid accidental
nukes.

### Contacts (agent-side, not artifact-side)

Contacts directory writes go through ONE agent-callable tool —
`contacts_manage` — not through individual gateway methods. The tool
factory captures the agent's workspaceId at registration; the LLM
just supplies an action and the action's params.

| Action | Purpose |
|---|---|
| `contact.create` | Add a person |
| `contact.update` | Change displayName / kind / isPrimary / metadata |
| `contact.delete` | Remove a person (cascades channel rows) |
| `channel.add` | Add a way to reach a person (channel + address) |
| `channel.update` | Change a channel row |
| `channel.delete` | Remove a channel row |
| `list` | Read-side convenience (works without arguments) |

Artifacts do NOT call `contacts_manage` — they use the read-only
`rt.contacts.*` verbs in the runtime surface above. The agent's
`contacts_manage` tool is for the operator's main session
(conversational curation) and the operator UI underneath. See
`runtime-v4/contactsAgentTools.ts` and
[CONTACTS.md § 4](../../planning/runtime-v4/CONTACTS.md).

## Run management — agent tools (the `flow-runs` toolset)

Five agent-callable tools for reading + firing flow runs. Load via
`tools_load({toolsets: ["flow-runs"]})`. Pair with the `flow-triggers`
toolset when an operator asks "why is this trigger not firing" or
"why did the last fire fail" — list the triggers first, then dig
into the runs they spawned.

| Tool | Purpose |
|---|---|
| `flow_runs_list` | Recent runs, most recent first. Filter by `workspaceId` / `flowName` / `status` (single or array). Default limit 50, max 500. Use first when debugging — "which runs of zendesk-draft-replies failed in the last hour?" |
| `flow_runs_get` | One run's full record by id: status, terminalReason, output, waitState, timestamps. Use after `flow_runs_list` to inspect a specific failure. |
| `flow_runs_events` | The event timeline for a single run (same data the UI's filtered/paginated Events panel shows). Optional `since` (ms timestamp), `kinds` filter array (`['runtime_log','artifact_failed','healing_requested']`), `limit` (default 1000, max 10000). For `runtime_log` events the level lives in `payload.level` (`debug`/`info`/`warn`/`error`). |
| `flow_runs_tree` | Walk parent + child runs from a root id. Returns every related run (via `parentRunId`) plus their combined event stream. Use when a flow spawns sub-runs via `RUN FLOW` / `ask_flow` and you need the whole story. |
| `flow_runs_start` | **The canonical way to invoke a flow.** Pass `workspaceId`, `flowName`, and `input` (object). For direct-callable flows (source has `## Entry Point`), `input` is validated against the build's `entryPointInputSchema` before the artifact spawns — invalid inputs return `invalid_input` with field-level errors. For hand-written artifacts (no build), pass `artifact:{command,args,cwd}` directly. Sets `EASY_INVOCATION_REASON="direct"` so the artifact branches on `rt.reason === "direct"`. |
| `flow_describe` | Look up a flow's call signature before invoking. Returns `{flow: {name, description, triggers, entryPoint?, directCallable}}`. `entryPoint.inputSchema` describes the required arguments for direct-callable flows; `entryPoint.exampleCall` shows a natural-language model. Pair with `flow_runs_start`. See the `flowdown-invoke` skill for the full discover-then-call pattern. |

Typical debug pattern:

```jsonc
// "the zendesk flow failed an hour ago, what happened?":
flow_runs_list({ flowName: "zendesk-draft-replies", status: "failed", limit: 5 })
// → pick the runId of the most recent failure
flow_runs_get({ runId: "00mp8..." })
// → see terminalReason="exit_1"
flow_runs_events({ runId: "00mp8...", kinds: ["runtime_log", "artifact_failed"] })
// → read the error payloads
```

## Trigger management — agent tools (the `flow-triggers` toolset)

Five agent-callable tools for managing flow trigger subscriptions
(rows in `flow_trigger_state`). Load via
`tools_load({toolsets: ["flow-triggers"]})`.

| Tool | Purpose |
|---|---|
| `flow_triggers_list` | Enumerate all triggers, optionally filtered by `workspaceId` / `flowName`. Use first to find the id you want to act on. |
| `flow_triggers_unregister_flow` | DELETE every trigger row for the named flow. Use when a flow is renamed / retired and the old rows linger with "recompile and accept" errors. Optional `workspaceId` scope. |
| `flow_triggers_set_state` | Pause (`disabled`) or resume (`active`) a trigger by id, without deleting it. |
| `flow_triggers_test_fire` | Fire a trigger immediately, bypassing its natural condition. Optional `payload` passed to the artifact as the trigger event body. |
| `flow_triggers_reregister_flow` | Re-register all triggers for a flow against the current source. Use after editing the `## Trigger` block or fixing a stale trigger row. |

`killAll` is deliberately NOT in this toolset — it's a UI-only
sledgehammer. If you genuinely need to disable everything, go through
the operator UI.

Typical patterns:

```jsonc
// "I renamed zendesk-draft-replies to zendesk-replies; clean the
// old trigger rows so they don't keep firing":
flow_triggers_unregister_flow({ flowName: "zendesk-draft-replies", workspaceId: "<ws>" })

// "I just compiled; smoke the cron trigger immediately instead of
// waiting an hour":
flow_triggers_list({ flowName: "zendesk-replies", workspaceId: "<ws>" })
// → pick the cron trigger id
flow_triggers_test_fire({ id: "flow_trigger_<...>" })

// "Pause this trigger while I investigate":
flow_triggers_set_state({ id: "flow_trigger_<...>", state: "disabled" })
```

Note: `flow_triggers_test_fire` calls `fireCompiledTrigger` which needs
the plugin api. The api is bound once at plugin load (see
`bindFireApi` in `plugin/src/tools/flow-triggers.ts`); if the tool
ever returns `fire_api_unbound`, the plugin isn't in a callable state.

## Subscriptions

A flow's subscription lives in `manifest.triggerSubscriptions`:

```json
{
  "triggerSubscriptions": [
    { "providerName": "telegram-bot-default", "eventType": "channel.message", "filter": { "messageType": "text" } }
  ]
}
```

Registered when the build is accepted (smoke tape replay passes inside
`flow.build`). Removed when the flow is deleted or the build is
replaced. `filter` is a simple key-path equality check at dispatch
time — detailed business filtering belongs in the artifact.

## Who calls what

| Surface | Calls |
|---|---|
| Build chat (main agent) | `flow.providers.list/register/setState`, `flow.compile.start`, `flow.runs.start/list`, `*.list` / `*.get` for status. Contacts CRUD via the `contacts.*` agent tools when the operator names a new contact. |
| Compile coordinator session | `flow.providers.list` (preflight). Platform job APIs to dispatch the worker. Does NOT call `flow.build`. |
| Compile worker | `flow.build` (with retry budget for smoke failures). Nothing else. |
| Flow artifact | Runtime verbs only — `rt.*` via SDK (default) or `flowdown <verb>` CLI (language-agnostic). NEVER `complete_ask` / `fail_ask` / `touch` / `extend`. |
| Pattern A mediator (host LLM in the operator's main session) | Mediator plugin tools: `complete_ask`, `fail_ask`, `touch`, `extend`. Force-attached to the API tools field for any turn with open asks. |
| Pattern B/C mediator (spawn-fresh subagent) | Same mediator plugin tools as Pattern A, scoped to its own sessionKey. |
| Provider artifact | Runtime verbs (subset) + `flowdown rpc flow.events.emit` + `flow.providerState.{get,set,delete}`. |

## Local-only CLI commands

These run entirely locally — no gateway, no runtime bridge. Safe to
call from any dev shell or from the agent's `exec` tool.

| Command | Purpose |
|---|---|
| `flowdown lint <FLOW.md> [--flows-dir PATH]` | Static lint a `FLOW.md` (or directory of flows) before compiling. Returns JSON; non-zero exit on parse/structural errors. |
| `flowdown bindings check --requirements-file F.json --bindings-file F.json` | Validate a bindings JSON against a requirements file. |
| `flowdown commands` | Print the local command catalogue. |
| `flowdown doctor [--runtime]` | Local CLI / runtime health check. `--runtime` also probes the runtime bridge. |

## Diagnostics

```bash
flowdown doctor --runtime    # probe local CLI + runtime bridge
flowdown asks-list           # open asks for the current run
```

```text
flow.events.list      { providerId: "..." }    # what events arrived
flow.providers.events { providerId: "..." }
flow.runs.events      { runId }                 # run audit (runId from flow.build response)
flow.runtime.asks.list { ownerRunId, status }  # cross-run pending asks
```

## Deprecated v3 surfaces

These are still callable for compatibility with old artifacts but
should NOT appear in v4 compiles:

| v3 surface | v4 replacement |
|---|---|
| `flowdown operator-ask --message X --timeout-ms Y` (blocking) | `rt.ask_human({target:{kind:"operator"}, goal, schema, ...})` + `rt.await({kind:"correlation", id})` |
| `flowdown operator-notify --message X` | `rt.notify_human({target:{kind:"operator"}, message, urgency})` |
| `flowdown call-agent --prompt X --schema Y` (blocking) | `rt.ask_agent({prompt, schema})` + `rt.await({kind:"correlation", id})` |
| `tool channel_send {awaitReply: true}` (4h conversation lock) | `rt.ask_human(...)` — the mediator binding does the same job. No muzzling, no TTL. |
| `tool operator_notify` / `tool operator_ask` aliases | `notify_human` / `ask_human` runtime verbs |
| `manifest.smokeInput` | `manifest.smokeTape` (or `smokeRuns` for multi-branch) |

The v4 compiler should not emit any of the deprecated calls. The CLI
will continue to accept them through a deprecation window for
already-built v3 artifacts.
