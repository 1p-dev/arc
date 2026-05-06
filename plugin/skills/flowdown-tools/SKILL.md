---
name: flowdown-tools
description: The Flowdown tool surface — runtime CLI for artifacts, gateway management methods for the build chat and coordinator, provider lifecycle, build/run management, diagnostics. Reflects the v3 narrow-CLI model.
color: slate
emoji: "🛠️"
vibe: The control surface for Flowdown builds, runs, providers, and runtime diagnostics.
metadata:
  openclaw:
    emoji: "\U0001F6E0"
    always: false
tags: [flowdown, cli, sdk, runtime, providers, gateway-methods]
disable-model-invocation: true
---

# Flowdown Tools

Use this skill when you need to operate Flowdown through concrete tools,
commands, SDKs, or gateway methods.

This skill is portable. It must work even when the LLM cannot see Easy's
source code. Treat the contracts in this skill as the public surface.

## Two surfaces

Flowdown has two different tool surfaces. They are deliberately separate.

### Runtime CLI / SDK

Used by code that is already running inside a Flowdown run or provider
process: compiled flow artifacts, provider pollers/listeners, external
systems given an equivalent runtime adapter.

The runtime CLI reports logs, status, progress, events, heartbeats, agent
calls, and results back to Easy. It does **not** expose general-purpose
tools — for sending Telegram messages, posting to Slack, calling Zendesk,
etc., the artifact uses normal language libraries (npm packages for Node)
and reads credentials from shared workspace files.

### Gateway Management Methods

Used by the build chat, coordinators, UI, tests, and operators to manage
the Flowdown lifecycle: compile flows and providers, accept builds, start
and stop runs, list and approve providers, register subscriptions,
inspect events.

Do not use the runtime CLI as if it were the full management CLI. Do not
call gateway management methods from a normal flow or provider artifact;
those belong to the management surface above.

---

## Runtime CLI Contract

The local command is named `flowdown`. It is invoked at
`FLOWDOWN_CLI_PATH` when set, otherwise from `PATH`. Easy hosts also
provide default CLI paths under
`~/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs`
and `/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs`.

The CLI writes JSON to stdout on success. Diagnostics and errors go to
stderr.

### Commands

| Command | Purpose |
|---|---|
| `flowdown log [--level info\|warn\|error\|debug] <message> [--data-json JSON]` | Runtime log event |
| `flowdown status <message> [--data-json JSON]` | Operator-facing status |
| `flowdown progress --completed N [--total N] [--label TEXT]` | Batch / loop progress |
| `flowdown event <type> [--payload-json JSON]` | Typed runtime event |
| `flowdown result --json JSON` (or `--file FILE`) | Save final run result |
| `flowdown heartbeat` | Check whether the run should stop |
| `flowdown call-agent --prompt-file FILE [--agent ID] [--schema-file FILE] [--timeout-ms N]` | Reasoning via an Easy agent |
| `flowdown operator-notify --message TEXT [--urgency low\|fyi\|normal\|urgent]` | Operator notification |
| `flowdown operator-ask --message TEXT [--correlation-id ID] [--timeout-ms N]` | Operator question with a tracked reply |
| `flowdown rpc <method> --json JSON` | Escape hatch for documented runtime methods only |
| `flowdown doctor [--runtime]` | Local CLI / runtime health check |
| `flowdown commands` | Print the local command catalogue |

That is the entire runtime CLI surface. There is no `flowdown tool list`,
no `flowdown tool describe`, no `flowdown tool probe`, no `flowdown tool
<name>`, and no `flowdown bindings check`. Those existed in the v2
catalogue model and were removed in v3.

For full command details, see [FLOWDOWN-TOOLS-SPEC.md](../../planning/flowdown/FLOWDOWN-TOOLS-SPEC.md).

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `2` | Invalid CLI input (treat as artifact bug) |
| `3` | Runtime failure |
| `4` | Agent timeout |
| `5` | Agent schema validation failed |
| `6` | Stop requested |

### Smoke-mode env vars

When the platform runs an artifact in acceptance smoke or the operator
runs a test:

- `FLOWDOWN_TEST_MODE=1`
- `FLOWDOWN_ACCEPTANCE_SMOKE=1` (acceptance only)
- `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`

Side-effect-bearing CLI commands (`operator-notify`, `operator-ask`)
dry-run automatically inside the runtime when these flags are set. The
artifact must also dry-run its own external library calls (Telegraf,
Slack, Zendesk, fetch, etc.) when
`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`.

---

## Gateway Management Methods

These are the RPC methods the build chat, coordinator, UI, and tests use
to drive Flowdown. They are not for use from inside a flow or provider
artifact.

### Build / compile

- `flow.compile.start` — start a managed compile job for a flow or
  provider (writes the candidate build directory, dispatches the
  coordinator)
- `flow.build` — register a compiled artifact. Static check + smoke run +
  trigger registration. Returns `{ build, acceptance, triggers }`.
- `flow.builds.get` — fetch one build
- `flow.builds.list` — list builds for a flow
- `flow.builds.cleanup` — drop unreferenced/expired builds

`flow.build` request shape:

```json
{
  "workspaceId": "...",
  "flowName": "...",
  "flowPath": "flows/<name>/FLOW.md",
  "sourceText": "...",
  "artifact": { "command": "node", "args": ["artifact.mjs"], "cwd": "..." },
  "triggerSubscriptions": [...],
  "smokeInput": { "trigger": {...}, "payload": {...} },
  "bindings": { "credentials": [...] }
}
```

Full details: [FLOW-RUNTIME-SPEC.md](../../planning/flowdown/FLOW-RUNTIME-SPEC.md).

### Run management

- `flow.runs.start` — start a run from the latest accepted build
- `flow.runs.stop` — request a run stop
- `flow.runs.get` — fetch a run snapshot
- `flow.runs.list` — list runs
- `flow.runs.events` — stream run events

### Provider management

- `flow.providers.list` — list providers in a workspace
- `flow.providers.get` — fetch one provider
- `flow.providers.register` — register a new provider (called by the
  build chat during interactive setup)
- `flow.providers.approval` — get the readiness / approval summary for a
  provider
- `flow.providers.setState` — change provider state (`draft` → `active` /
  `disabled`); refuses `active` while approval blocks remain
- `flow.providers.start` / `stop` / `restart` — control provider
  artifacts
- `flow.providers.events` — list events emitted by a provider
- `flow.providers.sample` — run a draft provider once for sample event
  collection

### Event / state management

- `flow.events.emit` — provider-only; push an event into the dispatcher
- `flow.events.list` — list events
- `flow.events.replay` — replay an event for testing
- `flow.providerState.get` / `set` / `delete` — provider-scoped durable
  state

---

## When to use what

### From the build chat (operator-facing main agent)

The build chat orchestrates everything. It calls:

- `flow.providers.list` to check provider readiness before flow compile
- `flow.providers.register` and `flow.providers.setState` during
  interactive provider setup
- `flow.compile.start` to dispatch a managed compile job
- `flow.runs.start` (manual trigger) and `flow.runs.list` to drive runs
  and check their state
- the various `*.list` / `*.get` methods for status / inspection

### From the compile coordinator

A coordinator session for one compile job calls:

- `flow.providers.list` during preflight to confirm required providers
  exist + active
- the platform job APIs to dispatch the single compile worker

It does NOT call `flow.build` directly. The compile worker (with the
`flowdown-compiler` skill loaded) calls `flow.build`.

### From a compile worker (compiler skill)

The compile worker calls:

- `flow.build` once per attempted build (with retry budget for smoke
  failures)

It does not call any other gateway management methods. It writes the
artifact, manifest, and notes to disk; the platform reads them when
`flow.build` runs.

### From inside an artifact

A flow artifact uses only the runtime CLI commands listed above. A
provider artifact additionally uses `flowdown rpc flow.events.emit` and
`flow.providerState.{get,set,delete}`. Neither calls gateway management
methods at runtime.

---

## Provider lifecycle

A provider is created and brought to `active` by the build chat in this
sequence:

1. The chat decides which kind (`webhook`, `poller`, `imap`,
   `channel-message`, `cron`, `listener`) and what config the provider
   needs.
2. The chat tells the operator the concrete steps (do not ask technical
   questions). For a webhook: give the operator the URL, tell them where
   to paste it in the source system, ask them to fire a test event.
3. The chat captures the resulting sample event into
   `trigger-providers/<provider-name>/sample-events/<eventType>.json`.
4. The chat writes `PROVIDER.md`, calls `flow.providers.register` (which
   may dispatch a small provider compile if the kind needs an artifact),
   waits for `flow.providers.approval` to return without blockers.
5. The chat asks the operator for explicit approval ("OK to make this
   provider active so flows can use its events?"). On a clear yes, calls
   `flow.providers.setState` with `state: "active"`.

After activation, the provider is in the workspace's provider list,
visible in the Triggers / Providers UI, and any flow can subscribe to its
events.

---

## Subscriptions

A flow's subscription to a provider's events lives in the flow's
`manifest.triggerSubscriptions` array:

```json
{
  "triggerSubscriptions": [
    {
      "providerName": "telegram-bot-default",
      "eventType": "channel.message",
      "filter": { "messageType": "text" }
    }
  ]
}
```

Subscriptions are registered when the flow build is accepted (smoke
passes inside `flow.build`). They are removed when the flow is deleted
or the build is replaced. Detailed business filtering belongs in the
artifact, not in `filter`. `filter` is a simple key-path equality check
applied at dispatch time.

---

## Diagnostics

For checking that the local runtime environment is set up correctly:

```bash
flowdown doctor                # local checks only (no runtime calls)
flowdown doctor --runtime      # also probe the runtime bridge
```

For checking what events a provider has emitted:

```text
flow.events.list { providerId: "..." }
flow.providers.events { providerId: "..." }
```

For checking why a build fails acceptance: read the smoke run's events
through `flow.runs.events { runId }` using the `runId` returned in
`flow.build`'s response.

---

## What changed in v3

This skill replaces the v2 contract that described `flowdown tool list`,
`flowdown tool describe`, `flowdown tool probe`, `flowdown tool <name>`,
`flowdown bindings check`, the universal tool catalogue, and a parallel
"runtime tool bridge" model. Those are gone. The runtime CLI is small and
fixed; everything that isn't a platform-mediated operation is normal
library code in the artifact, using shared credentials from
`workspace/config/credentials/<service>.json`.

The full v3 architecture is described in
[COMPILER-RUNTIME-PLAN.md](../../planning/flowdown/COMPILER-RUNTIME-PLAN.md).
