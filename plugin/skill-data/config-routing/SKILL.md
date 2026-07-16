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

Live voice has one scoped exception: a route that explicitly targets
`surface=voice` / `voice=on`, or an activation owned by voice, temporarily
wins over the chat's own model for voice turns. It does not rewrite the chat's
selection; the next non-voice turn returns to that model.

1. The session's own `/model` override (operator picked a model in that chat).
2. A scoped activation (temporary route pushed via `routing.activate`).
3. The chat's per-chat route (`routing.session.set`).
4. Routing rules -- checked top to bottom, first match wins. A rule's
   conditions AND together (e.g. agent is `support` AND task is `job`).
5. Built-in **capability fallback**: if no rule matched and the run's `scope`
   names a known capability role (e.g. `routingScope: "coding"` / `"reasoning"`
   declared by coding/research workers), the platform routes to that role's
   catalogue-graded, **agentic** models automatically -- no rule, no pinned
   model ids, provider-adaptive. An operator rule on that scope (step 4) always
   wins over it; it only fills the gap when the operator has set nothing.
6. The default chain (the catch-all).
7. Nothing configured -- THE DEFAULT RULE: the **first provider's first model**.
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

The selected chain is complete: a matching rule or per-agent route does **not**
inherit the default chain. A one-model route therefore has no automatic model
failover; quota, auth, or provider failure ends that turn. Use one model only
when that strict behaviour is deliberate. When changing only a primary and the
operator has not asked to remove failover, retain the route's existing fallbacks
or add a suitable subscription fallback, then simulate the result.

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
| `scope` | what KIND of run (caller-declared `routingScope` on the agent RPC, else the session key's scope segment) | `auto-title` (chat titles), `test` (provider probes), `aa` (web chats), `subagent`, `flow-runtime`, `coding` (code workers/inline coding runs), `reasoning` (research/analysis runs), `harness:<name>` (a coding harness's own model — see below) |

Ops: `eq` (default), `in` (any of a list), `matches` (regex).

`scope` exists because an agent id alone can be too broad: the `passthrough`
agent serves chat titles, provider tests, and more. System callers declare
their purpose (`routingScope: "auto-title"`); rules target the purpose.

The `coding` and `reasoning` scopes are how coding/research work is tagged:
the job coordinator declares `routingScope: "coding"` on its code workers (and
`"reasoning"` on research workers), and the coding-router does the same for
inline coding spawns. These two scopes also drive the **built-in capability
fallback** (precedence step 5): even with no rule, a `coding`/`reasoning` run
routes to that role's agentic models. Write a `scope=coding` (or
`scope=reasoning`) rule only to pin a SPECIFIC chain on top of that default.

## Coding-harness model selection (`scope = harness:<name>`)

A coding harness (Claude Code, Codex, Gemini CLI, or any future acpx harness)
runs its OWN turns on its OWN provider's models — it bypasses Easy's router for
the LLM call. The gateway still decides which of that provider's models the
harness uses, and injects it. It picks, in order:

1. **An operator rule on `scope = harness:<name>`** (e.g. `harness:codex`,
   `harness:claude`, `harness:gemini`, or a future `harness:kimi`). This is the
   text-keyed override — it works for ANY harness by name, no code change. Set it
   like any rule: `routing set_rule when:[{provider:"scope",value:"harness:codex"}]
   models:["<a model from that harness's provider>"] role:"coding"`.
2. **Else the catalogue's recommended coding model** for the harness's own
   provider — but **only for subscription-billed harnesses** (Claude Code on the
   Anthropic OAuth account, Codex on the ChatGPT account; both plan-quota). A
   **per-token harness (Gemini on the Google API key) gets NO silent default** —
   route `harness:gemini` explicitly to opt into that spend.
3. **Else** the harness keeps its own built-in default.

The chosen model is translated into the harness CLI's own id namespace
(catalogue `harnessModelIdFor`): Codex ids align but get a `[high]` reasoning
suffix (so Codex runs **high reasoning by default**); Claude maps to its symbolic
tier (`opus`/`haiku`/`default`, i.e. the capable Opus tier for the recommended
coding model); others pass through. The translation is best-effort — a model the
harness rejects falls back to the harness default rather than failing the turn.
This only applies to the **OpenClaw ACP runtime path** (`sessions_spawn
runtime:"acp"`); direct `acpx` CLI driving picks the model on the command line
(see `coding-router`).

## A run has BOTH an agent AND a surface -- match the right one

Every run carries an `agent` AND a `surface` (plus task/scope/channel where
they apply). They are independent: a voice call, a Fold request, a Telegram
message all run ON some agent (usually `main`) WHILE also carrying their
surface. So `agent` and `surface` answer different questions:

- `agent=<id>` -- "everything THIS agent does, on any surface."
- `surface=voice` / `voice=on` -- "every VOICE call, whichever agent answers."

**Voice is the classic trap.** A voice call is `agent:<whoever>:voice:<id>` --
it runs on the answering agent (normally `main`) and derives `surface=voice` /
`voice=on`. It does NOT run on an agent literally named "voice" unless you
configured voice to use that agent. So to route ALL voice calls, match
`surface=voice` (or `voice=on`) -- NOT `agent=voice` (that only catches a
dedicated voice agent, and misses every voice call on `main`).

When this explicit voice route changes the effective model, the transcript's
model-switch squiggle records where the voice model took effect. Ending voice
leaves the chat's selected model intact, and the return switch is recorded on
the next non-voice turn.

**Ordering decides who wins.** Rules are first-match-wins, top to bottom. A
broad per-agent rule placed ABOVE a surface rule will swallow that surface:
`agent=main` (pos 5) above nothing is fine, but if a voice call is meant to
go to Haiku via a `surface=voice` rule, that rule must sit ABOVE the
`agent=main` rule -- otherwise the main-agent voice call matches `agent=main`
first and never reaches it. General rule: **cross-agent conditions
(surface / task / channel / scope) usually belong ABOVE per-agent rules**, or
the per-agent rule wins for those runs. Use `position` on `set_rule` to place
them.

## How Fold (and other API clients) arrive

Fold's indexer/memory calls hit the OpenAI-compatible
`/v1/chat/completions` endpoint. Their routing context:

- **agent**: use the `x-easy-agent-id` header. The legacy
  `x-openclaw-agent-id` and `model: "agent:<id>"` forms still work for
  backward compatibility but should not be used in new integrations. Fold
  targets `passthrough` — keep that agent minimal and tool-less.
- **surface**: `fold` (from the `X-Fold-Client` header / Fold user-agent);
  other API callers get `api`. So `surface=fold` is THE condition for Fold
  traffic, and `agent=<id> AND surface=fold` isolates one Fold subsystem.
- The request's `model` field does NOT pick the model on this endpoint —
  the Model Router decides (rules then default chain). A bare model value
  there is echoed back but otherwise ignored, so route Fold with a
  `surface=fold` rule rather than trying to pin models in Fold's config.
- Message content on this endpoint is NEVER parsed for slash directives
  (machine-built payloads can legitimately contain `/model ...` text; a
  2026-06-12 incident had Fold's summaries of our own docs setting bogus
  session overrides like `anthropic/switch` before this was disabled).
- Sessions are throwaway per request unless the caller pins
  `x-easy-session-key` or sends an OpenAI `user` field.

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

## ALWAYS simulate the REAL context before you confirm

Never tell the operator a route is set until you have PROVEN it with
`simulate` -- and simulate the FULL context the run actually carries, not a
convenient subset. A rule can look right and still never fire (wrong
predicate, or a higher rule wins first). The voice incident: a
`surface=voice` change was needed, but simulating only `surface=voice`
without `agentId` would have hidden that `agent=main` outranks it for a real
main-agent call.

So, for every change, simulate the genuine contexts:
- Include the AGENT the surface really runs on. Voice/Fold/messaging all run
  on some agent (usually `main`) -- simulate e.g.
  `{ surface: "voice", agentId: "main", voiceMode: true }`, not just
  `{ surface: "voice" }`.
- Check the cases the change is meant to AFFECT and at least one it should
  NOT (so you catch a rule that's too broad).
- Read back `primary`, `source`, and `matchedRuleId`. If `matchedRuleId`
  isn't the rule you just wrote, it didn't win -- fix ordering (`position`)
  or the predicate and simulate again. Only confirm once the simulation
  matches the intent.

## How to change routing

Prefer the **`routing` tool**, alongside its siblings `models`, `whoami`,
and `providers_info` (the `models-providers` toolset). If it answers
`unavailable_for_agent`, this agent's role does not include the
models/routing surface: stop and tell the operator (do not self-grant tools
or write tool policy).

- `routing` (action `get`) -- the full table + the resolved default chain.
- `routing` action `simulate` -- which models a context would get; pass
  `agentId`, `surface`, `taskKind`, `jobId`, `flowId`, `channel`, `scope`.
- `routing` action `set_default` -- replace the catch-all chain (instance-wide).
- `routing` action `set_agent` -- give one agent its own chain (empty list
  clears it).
- `routing` action `set_rule` -- upsert any rule by `ruleId`: conditions in
  `when` (AND-chained `{provider, op?, value}` from the table above), chain in
  `models`, optional `role` and `position` (0-based; first match wins).
- `routing` action `remove_rule` -- delete rules by `ruleId`, or several at
  once with `ruleIds` (ONE call, one write). Never fire multiple routing
  writes in parallel in a single turn: the tool serialises them now, but a
  batch is still clearer and cheaper.
- `routing` action `set_provider_order` -- the operator provider priority
  (`providers: string[]`): leads the implicit "first provider, first model"
  default and the Providers page order. Empty list clears it. This is the
  TOOL path for provider re-ordering -- never touch routing.db directly.
- Re-ordering MODELS in a chain = re-set the chain with the new order
  (set_default / set_agent / set_rule take ordered arrays). Re-ordering a
  RULE = set_rule with `position`.
- `routing` action `set_chat` -- route the CALLING chat only.

Every `set_*` result may carry a `warning` when the chain contains a
NON-AGENTIC model (`capabilities.agentic: "limited"`). Take it seriously:
relay it to the operator and do not route agents/jobs/flows at such a chain
unless that narrow use is exactly what was asked (e.g. a coding-only route).
Related reads: `routing.flagships` (gateway RPC) returns each provider's
default pick -- its `recommended` model, else its first agentic model -- which
is what the implicit default leads with per the provider order.

Rule-authoring examples (all through the `routing` tool -- it does the safe
read-modify-write of the live table for you):

```jsonc
// Fold passthrough on a cheap model:
routing({ action: "set_rule", ruleId: "fold-passthrough",
  when: [{ provider: "surface", value: "fold" }],
  role: "passthrough",
  models: ["anthropic/claude-haiku-4-5-20251001"] })

// Worker jobs on a coding chain (two AND-ed conditions):
routing({ action: "set_rule", ruleId: "worker-jobs",
  when: [{ provider: "agent", value: "worker" }, { provider: "task", value: "job" }],
  role: "coding",
  models: ["openai/gpt-5.6-terra", "anthropic/claude-opus-4-8"] })

// Pin a SPECIFIC chain for ALL coding-scoped runs (overrides the built-in
// coding capability fallback). Omit it and coding work still routes to
// coding-capable agentic models automatically:
routing({ action: "set_rule", ruleId: "coding-scope",
  when: [{ provider: "scope", value: "coding" }],
  role: "coding",
  models: ["anthropic/claude-opus-4-8", "openai/gpt-5.6-terra"] })

// Make a rule fire before everything else:
routing({ action: "set_rule", ruleId: "worker-jobs", when: [...], models: [...], position: 0 })

// Retire it:
routing({ action: "remove_rule", ruleId: "worker-jobs" })
```

The Settings -> Routing UI edits the same store; `routing.set` (gateway RPC)
exists for whole-table replacement but is NOT the LLM path -- the tool's
narrow actions preserve everything you didn't touch.

## Subscription first -- the billing rule

The `models` tool marks every row `subscription: true|false`. Subscription
models (ChatGPT/Claude/X Premium plans, Ollama Cloud) cost PLAN QUOTA;
non-subscription models (API-key providers: openai, google, openrouter, or
anthropic/xai connected via API key) cost REAL DOLLARS per token.

Subscription does NOT mean free, unlimited, or self-hosted. In particular
`cloud-ollama` is Ollama's HOSTED cloud service on a PAID monthly plan --
never describe it as "self-hosted" or "zero cost". Its config rows carry
per-token cost fields of 0 only because billing is the flat plan; usage
still consumes paid quota with rate limits, like every other subscription.

**Never suggest or write a route using non-subscription models unless (a) no
subscription model can serve the need, or (b) the operator has been asked
and explicitly confirmed the per-token cost.** The routing tool attaches a
BILLING WARNING to any write that breaks subscription coverage -- relay it
verbatim and treat it as a stop unless confirmation already happened.

## Translating operator goals into routes (recipes)

Operators state goals, not predicates. Work from FIRST PRINCIPLES each time:
`models` list gives the explicit grades (`agentic`, `tokenUsage`,
`recommended`, `subscription`, role tags) -- pick models BY THOSE GRADES,
never by name recognition, prefer `subscription: true` rows (see the billing
rule above), then `simulate` to prove the result. Worked translations:

- **"Use as few tokens as possible"** -- pick `tokenUsage: "low"` models that
  are still `agentic: "native"` for the default chain (e.g. a flash tier),
  and keep one stronger model as fallback. Route genuinely non-agentic cheap
  models (Haiku) only at narrow lanes like `surface=fold` (passthrough).
- **"I want speed when appropriate"** -- keep the default chain on the
  strong/recommended model, and add narrow rules where speed beats depth:
  `surface=fold` or `channel` rules onto a low-usage agentic model. "When
  appropriate" = scoped rules, NOT a cheaper default.
- **"Don't burn my subscription on background work"** -- `task=job` /
  `task=flow` rules onto an API-key provider or a low-usage tier; leave
  interactive chat on the subscription flagship.
- **"Best model for coding work"** -- the coding lane is the `scope=coding`
  predicate: coding workers (coordinator and inline) declare it, so one rule
  covers them all. Use a `coding: "native"` model; for WORKERS (which drive a
  tool loop) prefer one that is ALSO `agentic: "native"` (GLM/MiniMax class, or
  a generalist flagship), with the recommended generalist as fallback. A pure
  coding specialist that is `agentic: "limited"` (e.g. grok-build) writes great
  code but is sluggish at driving tools, so pin it only if you accept that (or
  give it an agentic fallback in the same chain). Note the platform ALREADY
  routes `scope=coding`/`scope=reasoning` runs to that capability's agentic
  models with no rule -- write a rule here only to pin a SPECIFIC chain. The
  Settings UI offers this as the "Coding" (and "Research") scenario.
- **"This channel should feel instant"** -- `channel=telegram` (or similar)
  onto a low-usage agentic model with the default chain as implicit safety
  net (rules fall through when their models are unavailable).
- **"Don't waste money on chat titles"** -- the auto-titler declares
  `scope=auto-title`, so one rule covers it without touching the passthrough
  agent's other duties: `scope=auto-title` onto a `tokenUsage: "low"`
  chat-capable model (Haiku-class), role `passthrough`. The Settings UI
  offers this as the "Chat titles" scenario, and onboarding's model-defaults
  step creates it (rule id `chat-titles`). NEVER use `agent=passthrough` for
  this -- passthrough serves many different purposes.

Always finish with `simulate` for each context you changed, and relay any
non-agentic `warning` the tool returns.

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
- **NEVER write `routing.db` directly** (sqlite UPDATE/INSERT/DELETE). The
  gateway is the single writer and its compiled-route cache keys on an
  in-process revision -- a direct write serves STALE routes until something
  else flushes. Reading the DB (read-only) for inspection is fine. If the
  routing tool lacks an action you need (e.g. provider order), use the
  Settings UI or tell the operator about the gap.
- The `easy-dev-fake` provider + `dev-fake-*` agents are an env-gated test
  fixture: while `EASY_DEV_FAKE_PROVIDER=1` is in the gateway env, a boot
  reconcile re-creates them -- deleting the provider from config will not
  stick. The switch is the env var (operator-owned).
- Operator chats where a `/model` override is set ignore route primaries (the
  override wins) but still use the route's fallbacks.
