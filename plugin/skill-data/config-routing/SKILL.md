---
name: config-routing
description: "The Model Router -- which models serve which work. Routing rules, model chains (primary + fallbacks), per-agent / per-surface / per-task routes, per-chat routes, model roles and capability warnings. NOT a config section: routing lives in the gateway's routing store and is changed with the `routing` tool or `routing.*` gateway RPCs (no config write, no restart). Read before changing what model an agent, surface, or job uses."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# Model Router -- rules, chains, and roles

Model choice is owned by the Model Router. Its data is NOT in `openclaw.json`:
rules, lists, the default chain, per-chat routes, and availability flags are
rows in the gateway's routing store (`<state>/routing.db`). Changes apply from
the next message -- no config write, no gateway restart, no crash-loop risk.

The legacy keys `agents.defaults.model` and `agents.list[].model` are
deprecated and unread; a boot migration moved them into the store. Do not
write them.

## How a model is chosen (precedence, highest first)

1. The session's own `/model` override (operator picked a model in that chat).
2. A scoped activation (temporary route pushed via `routing.activate`).
3. The chat's per-chat route (`routing.session.set`).
4. Routing rules -- checked top to bottom, first match wins. A rule's
   conditions AND together (e.g. agent is `support` AND task is `job`).
5. The default chain (the catch-all).
6. Nothing configured -- THE DEFAULT RULE: the **first provider's first model**.
   "First provider" = the operator's provider order (Settings -> Providers,
   stored in the routing store; re-ordering takes effect on the next message).
   "First model" = that provider's flagship -- its `recommended` row, else its
   first model that is graded **agentic** (non-agentic specialists like coding
   models are skipped), else the platform default. The simulator reports this
   too. A per-chat model the operator set ALWAYS wins over this (it only falls
   through to routing if that model is broken/unavailable).

Every route is an ordered chain: first entry is the primary, the rest are
fallbacks tried in order when a provider fails. Models the catalogue does not
know, or that a provider rejected (`model_not_found`), are skipped and flagged
-- flags clear automatically when models or providers change.

## Rule conditions (predicate providers)

| condition | matches on | values |
|---|---|---|
| `agent` | the agent handling the run | agent id |
| `surface` | where the request came from | `ui`, `fold`, `cli`, `voice`, `extension`, `messaging`, `api` |
| `voice` | live voice call | `on` / `off` |
| `task` | orchestration context | `job`, `flow`, `run` |
| `job` | a specific job id | job id |
| `flow` | a specific flow id | flow id |
| `channel` | message channel | `telegram`, `whatsapp`, ... |

Ops: `eq` (default), `in` (any of a list), `matches` (regex).

## Model capabilities and the `agentic` flag

Every curated model carries `capabilities` -- role grades, each
`native` | `limited` | `unsupported` (absent = unknown = allowed). Read them
from the `models` tool (action `list`); never infer a model's fitness, the
data is explicit. The roles: `agentic`, `chat`, `tool-use`, `coding`,
`reasoning`, `passthrough`, `vision`.

**`agentic` is the master flag.** It answers: can this model DRIVE an
autonomous, tool-using workload (plan, call tools, loop, self-correct)?

- `agentic: "native"` -- yes. Safe to route at agents, jobs, flows.
- `agentic: "limited"` -- **no**: a specialist (e.g. a coding-only model like
  Grok Build / Qwen Coder), a weak/small tier (Haiku, GPT-5.4 Nano), a vision
  model, or a no-thinking model. Do NOT route autonomous tool-using work at
  it. The router never picks it as an implicit default, and pickers show a red
  "Not Agentic" warning. It is fine in a deliberate, narrow chain (a coding
  model on a pure code-gen route; Haiku on a Fold passthrough route).

The other grades are the evidence/specialisation: `tool-use` (`native` =
tool-calling standout, `limited` = sluggish with tools), `reasoning`, plus the
specialisation tags `coding` / `vision` / `chat` / `passthrough`.

Routing a model at a role it is `limited`/`unsupported` for emits a
`route.capability_warning`. Also surfaced: `recommended` (the provider's
default pick -- what the implicit default leads with) and `tokenUsage`
(`low`/`average`/`high`, relative cost WITHIN that provider).

## How to change routing

Prefer the **`routing` tool** (tools_load it if not loaded):

- `routing` (action `get`) -- the full table + the resolved default chain.
- `routing` action `simulate` -- which models a context would get; pass
  `agentId`, `surface`, `taskKind`, `jobId`, `flowId`, `channel`. ALWAYS
  simulate after a change to confirm the route you expect.
- `routing` action `set_default` -- replace the catch-all chain (instance-wide).
- `routing` action `set_agent` -- give one agent its own chain (empty list
  clears it).
- `routing` action `set_chat` -- route the CALLING chat only.

Every `set_*` result may carry a `warning` when the chain contains a
NON-AGENTIC model (`capabilities.agentic: "limited"`). Take it seriously:
relay it to the operator and do not route agents/jobs/flows at such a chain
unless that narrow use is exactly what was asked (e.g. a coding-only route).
Related reads: `routing.flagships` (gateway RPC) returns each provider's
default pick -- its `recommended` model, else its first agentic model -- which
is what the implicit default leads with per the provider order.

For full rule authoring (surface/task/channel rules, roles, reordering) use
the Settings -> Routing UI, or the `routing.set` gateway RPC with a complete
table:

```jsonc
{
  "lists":   { "main": { "label": "Main", "models": ["anthropic/claude-opus-4-8", "openai/gpt-5.5"] } },
  "rules": [
    { "id": "fold-passthrough",
      "when": [{ "provider": "surface", "value": "fold" }],
      "role": "passthrough",
      "use": { "models": ["anthropic/claude-haiku-4-5-20251001"] } },
    { "id": "worker-jobs",
      "when": [{ "provider": "agent", "value": "worker" }, { "provider": "task", "value": "job" }],
      "role": "coding",
      "use": { "models": ["openai/gpt-5.5", "anthropic/claude-opus-4-8"] } }
  ],
  "default": { "list": "main" }
}
```

`routing.set` replaces the WHOLE table -- always `routing.get` first and edit
that object, never compose one from memory.

## Gotchas

- Model strings are `provider/model-id` exactly as the `models` tool lists
  them; unknown ids are skipped (with a `route.model_unavailable` event), not
  errors.
- A rule with no conditions never matches; use the default chain for
  catch-all behaviour. A rule with an EMPTY chain also never fires (the
  compiler skips it; the UI shows it disabled).
- Chains must be unique: never put the same model twice in one chain, in
  either ref form (`provider/id` and bare `id` are the same model).
- The Settings UI offers human scenario names (Coordinator, Job workers,
  Voice calls, Telegram, ...) -- these are sugar that compiles to the same
  predicates listed above; the table you read/write via the tool is always
  the raw form.
- Per-chat routes and the rules table are separate: deleting a chat deletes
  its route; deleting an agent prunes its rules.
- Operator chats where a `/model` override is set ignore route primaries (the
  override wins) but still use the route's fallbacks.
