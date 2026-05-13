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

# Flowdown Tools — surface reference

Two surfaces, deliberately separate:

- **Runtime CLI** — what compiled artifacts (flow + provider) call to
  report into Easy. Narrow.
- **Gateway management methods** — RPCs the build chat, coordinator,
  UI, and tests use to drive the lifecycle. Not for use from inside an
  artifact.

For everything that isn't a platform-mediated call, artifacts use
normal language libraries (npm) and read credentials from
`<workspace>/config/credentials/<service>.json`.

## Runtime CLI

Local command is `flowdown`. Resolve via `FLOWDOWN_CLI_PATH`, otherwise
`PATH`. Default-host paths:

- `~/.openclaw/extensions/team-orchestration/flowdown/runtime/cli/flowdown.mjs`
- `/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs`

The CLI writes JSON to stdout on success; diagnostics + errors to
stderr.

| Command | Purpose |
|---|---|
| `flowdown log [--level info\|warn\|error\|debug] <message> [--data-json JSON]` | Runtime log event |
| `flowdown status <message> [--data-json JSON]` | Operator-facing status |
| `flowdown progress --completed N [--total N] [--label TEXT]` | Batch / loop progress |
| `flowdown event <type> [--payload-json JSON]` | Typed runtime event |
| `flowdown result --json JSON` (or `--file FILE`) | Final run result (call once) |
| `flowdown heartbeat` | Returns `{ stopRequested }`; honour it in long loops |
| `flowdown call-agent --prompt-file FILE [--agent ID] [--schema-file FILE] [--timeout-ms N]` | Reasoning via an Easy agent |
| `flowdown operator-notify --message TEXT [--urgency low\|fyi\|normal\|urgent]` | Operator notification |
| `flowdown operator-ask --message TEXT [--correlation-id ID] [--timeout-ms N]` | Operator question with tracked reply |
| `flowdown rpc <method> --json JSON` | Escape hatch for documented runtime methods |
| `flowdown doctor [--runtime]` | Local CLI / runtime health check |
| `flowdown commands` | Print local command catalogue |
| `flowdown lint <FLOW.md> [--flows-dir PATH]` | Static lint a FLOW.md (or a directory of flows) before compiling. **Runs entirely locally** — no gateway, no env vars needed; safe to call from the agent's `exec` tool or any dev shell. Returns JSON; non-zero exit on parse/structural errors. Pass a directory to lint every `FLOW.md` underneath. |
| `flowdown tool <name> --json '{...}'` | Call any exposed Flowdown runtime tool (`channel_send`, `operator_notify`, `operator_ask`, `bindings.check`, ...) |
| `flowdown bindings check --requirements-file F.json --bindings-file F.json` | Validate a bindings JSON against a requirements file |

`operator-notify` and `operator-ask` are aliases of `tool operator_notify` / `tool operator_ask` — same RPC underneath, friendlier surface.

That's the whole runtime CLI.

Spec: [FLOWDOWN-TOOLS-SPEC.md](../../planning/flowdown/FLOWDOWN-TOOLS-SPEC.md).

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 2 | Invalid CLI input (artifact bug) |
| 3 | Runtime failure |
| 4 | Agent timeout |
| 5 | Agent schema validation failed |
| 6 | Stop requested |

### Smoke env vars

When the platform runs an artifact in acceptance smoke or operator
test:

- `FLOWDOWN_TEST_MODE=1`
- `FLOWDOWN_ACCEPTANCE_SMOKE=1` (acceptance only)
- `FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`

`operator-notify` and `operator-ask` already dry-run inside the
runtime under these flags. The artifact must also stub its own
external library calls (Telegraf, Slack, fetch, etc.) when
`FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS=1`.

## Gateway management methods

### Build / compile

- `flow.compile.start` — start a managed compile job
- `flow.build` — register a compiled artifact (static check + smoke
  run + trigger registration). Returns `{ build, acceptance, triggers }`.
- `flow.builds.get` / `.list` / `.cleanup`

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

Spec: [FLOW-RUNTIME-SPEC.md](../../planning/flowdown/FLOW-RUNTIME-SPEC.md).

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

## Who calls what

| Surface | Calls |
|---|---|
| Build chat (main agent) | `flow.providers.list/register/setState`, `flow.compile.start`, `flow.runs.start/list`, `*.list` / `*.get` for status |
| Compile coordinator session | `flow.providers.list` (preflight), platform job APIs to dispatch the worker. Does NOT call `flow.build`. |
| Compile worker | `flow.build` (with retry budget for smoke failures). Nothing else. |
| Flow artifact | Runtime CLI only |
| Provider artifact | Runtime CLI + `flowdown rpc flow.events.emit` + `flow.providerState.{get,set,delete}` |

## Subscriptions

A flow's subscription lives in `manifest.triggerSubscriptions`:

```json
{
  "triggerSubscriptions": [
    { "providerName": "telegram-bot-default", "eventType": "channel.message", "filter": { "messageType": "text" } }
  ]
}
```

Registered when the build is accepted (smoke passes inside
`flow.build`). Removed when the flow is deleted or the build is
replaced. `filter` is a simple key-path equality check at dispatch
time — detailed business filtering belongs in the artifact.

## Diagnostics

```bash
flowdown doctor              # local checks
flowdown doctor --runtime    # also probe the runtime bridge
```

```text
flow.events.list { providerId: "..." }       # what events arrived
flow.providers.events { providerId: "..." }
flow.runs.events { runId }                    # smoke run audit (use runId from flow.build response)
```

Full v3 architecture:
[COMPILER-RUNTIME-PLAN.md](../../planning/flowdown/COMPILER-RUNTIME-PLAN.md).
