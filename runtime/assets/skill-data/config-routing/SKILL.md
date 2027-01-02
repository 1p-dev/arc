---
name: config-routing
description: "The Model Router: which models serve which work, at what effort, and in what fallback order. Covers routing rules, model chains, per-agent, per-surface, per-task and per-chat routes, model roles, capability warnings, the power, cost and speed grades and picking a model by need (cheap, fast), global and per-model effort defaults, which rows are used automatically or only when picked, the subscription step, and routing profiles (named lists of models with an option at a limit that coding harness agents run on, such as Claude Code on a GPT model). Read before designing or changing a route plan, auditing old model references, choosing between connected providers, or tuning model effort or Fold passthrough."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F500"
disable-model-invocation: true
---

# Model Router -- rules, chains, and roles

Model choice is owned by the Model Router. Its data is NOT in `1p.json`:
rules, lists, the default chain, per-chat routes, and availability flags are
rows in the runtime's routing store (`<state>/routing.db`). Changes apply from
the next message -- no config write, no runtime restart, no crash-loop risk.

The legacy keys `agents.defaults.model` and `agents.list[].model` are
deprecated and unread; a boot migration moved them into the store. Do not
write them.

## How a model is chosen (precedence, highest first)

Live voice has one scoped exception: a route that explicitly targets
`surface=voice` / `voice=on`, or an activation owned by voice, temporarily
wins over the chat's own model for voice turns. It does not rewrite the chat's
selection; the next non-voice turn returns to that model.

1. The session's own `/model` override -- the pin on that chat. The operator sets it from the dashboard picker, an agent sets its own with `models(action=switch)`, and `teammate(action=start)` / `task_spawn_worker` write it on the session they create so the new agent starts pinned. All of them write the same field and sit on this one rung: an agent's choice pins exactly as the operator's does, and the operator's next pin simply wins from their turn onwards. An agent pins only when the operator asked for a particular model or effort or an instruction it is following names one -- routing below is what normally decides.
2. A scoped activation (temporary route pushed via `routing.activate`).
3. The chat's per-chat route (`routing.session.set`).
4. Routing rules -- checked top to bottom, first match wins. A rule's
   conditions AND together (e.g. agent is `support` AND task is `job`).
4b. The **need tier**: a background job that asks for a need (`cheap` or
   `fast`) and matched no rule gets the best graded models for it on its own
   account (see "Grades and needs" below). No model ids are written.
5. Built-in **capability fallback**: if no rule matched and the run's `scope`
   names a known capability role (e.g. `routingScope: "coding"` / `"reasoning"`
   declared by coding/research workers), the platform routes to that role's
   catalogue-graded, **agentic** models automatically -- no rule, no pinned
   model ids, provider-adaptive. An operator rule on that scope (step 4) always
   wins over it; it only fills the gap when the operator has set nothing.
6. The default chain (the catch-all).
7. Nothing configured -- THE DEFAULT RULE: the **first provider's first model**.
   "First provider" = the operator's provider order (Admin → Accounts & Pools,
   stored in the routing store; re-ordering takes effect on the next message).
   "First model" = that provider's flagship -- its `recommended` row, else its
   first model that is graded **agentic** (non-agentic specialists like coding
   models are skipped), else the platform default. The simulator reports this
   too. A per-chat model the operator set ALWAYS wins over this (it only falls
   through to routing if that model is broken/unavailable).

Steps 2, 3, 4 and 6 can also hold a route **by need** (`{ need: "cheap" }`)
instead of models: it resolves on every call to the need tier's answer, so
it follows the catalogue and the connected accounts without naming a model.

**A scheduled job** runs on its own pin first: the model named on the job, the Gmail hook's model for that hook's runs, or a pin on the job's own session. With none, a job aimed at a chat runs on the chat's pin, the operator's own pick for that chat. Otherwise it asks the router as what it is, its agent and the scope `cron`, so a rule on `scope=cron` (Advanced Routing's **Scheduled jobs**) serves it, then its agent's own models, then the default chain (product ruling, 2026-11-16). The chain comes from the same route, its first model leading the fallbacks when a pin chose. A chat's own route and an activation are the chat's and do not decide a job. It never asks Auto: an Auto pick gives it its listed models. `subagents.model` is for an agent's sub-agents, not its scheduled jobs (a job that ignores a set one logs `evt=job-subagents-model-ignored` once), and a rule on `task=job` serves the workers of a multi-agent job, not a scheduled one. Its `model-route-decision` line says which decided: `by=job-pin`, `by=chat-pin` or `by=route`. Simulate a job with `{ agentId, scope: "cron" }`.

**Every automatic tier asks the one rule** (below, "used automatically, or
only when picked"). A chat's own route, an activation, a rule, the default
chain, the capability fallback, the need tier, Auto's candidates and every
fallback are judged by it: a row whose account is kept out of chat, or a
model the operator blocked, is passed over unless the operator allowed that
model. The first model a rule or a chat's route names is chosen on purpose
and stays when only the model is blocked, but a first row on an account kept
out of chat is dropped. A pin is on purpose and is not judged.

**The subscription step.** When a chain names a model on an API key and a connected subscription serves the same model, routing puts the subscription's row ahead of the key's, for every source but a need. The step is taken in the router, so `simulate` shows it in `rows`, where the run will try it. A subscription goes ahead only when the rule lets it serve chat by itself: one kept out of chat, or a model blocked on it, is never put ahead. The row put ahead runs at the level written on the row it serves, unless its own carries one. A pin on an API row moves to the subscription the same way, unless that subscription is kept out of chat, or none of its accounts could take the turn now: an account counts only when it is routable for chat (not used only when picked) and not resting, cooling, switched off or signed out. A moved pin is asked again on every read, and goes back to the row it was picked as once no account of the plan is on that list. The move is a preference, never a dead end: the row the chat was picked as stays next in the walk, so when every plan account is out the turn lands on the same model where it was picked (for example Player One Provider), before any other model in the chain.

A rule or the default can be an **Auto pick** (`{ auto: true }`, set with the `routing` tool's `auto: true` only when the operator asks for it): a chat it serves with no pinned model asks the decision model once, from its first message, for its model and effort, and pins the answer as Auto's choice. Listed `models` narrow the choice and serve until it picks; with none, the routing below the pick serves meanwhile. It needs a decision model connected, applies to the web app's chats, chats on messaging channels and the workers and teammates agents start, never to a pick by need or a per-chat route, and the first rule a context matches decides whether it applies. A scheduled job never asks: it takes the pick's listed models, or the routing below it. A decision call that fails or takes more than five seconds leaves routing's model, and that chat is not asked again. One chat can start on Auto without any routing change: the new-chat model picker's Auto, `teammate(action: "start", auto: true)` for a helper, and `task_spawn_worker(auto: true)` for a job worker. Each needs a decision model connected and is refused beside a named model or effort.

Auto also matches the operator's advanced routes for kinds of work. When an enabled rule routes a work scope (`coding`, `reasoning`, `translate` or `vision`) and the chat, with that scope declared, would match that rule rather than its own, the decision model is asked which of those kinds the request is. A kind it holds at least as likely as not is served by that rule: its first model, at the level its entry carries or else the effort Auto chose, or, when that rule is itself an Auto pick, a choice among its models. Otherwise Auto chooses as usual. So a coding rule now catches "code this" in an Auto chat, which declares no scope of its own; a run that already declares a work scope (a coding job worker) is routed by it as before, even when it was started on Auto, and Auto asks nothing. A chat the operator started on Auto from its picker overrides the route the picker showed (an agent's own chain, say) for that chat alone; the agent's other chats keep it. A chat an agent started on Auto (`teammate(action: "start", auto: true)`, `task_spawn_worker(auto: true)`, a sub-agent) does not: a rule of the operator's that matches it serves it, in its own order or, when the rule is an Auto pick, by one choice among its models, and Auto chooses only where no rule matched (`evt=auto-route-decision via=rule`). A rule that is itself an Auto pick is resolved in one step, among its own models (or every model when it lists none), and never asks the kind of work, so a route cannot hand a chat back to Auto. Whatever Auto decided is the chat's `whoami` `auto` line, and the gateway log's `evt=auto-route-decision` line (`via=route`, `classified`, `auto` or `none`, with the model). The operator's note for Auto (`set_auto_note`, up to 500 characters; empty clears it) is said in every question Auto asks, ahead of the rest; write it only when the operator asks.

Auto's effort starts from routing's own level for the model it picks: the level a run of that model takes with no level of the chat's own, which is the chain entry's `[level]` when one carries it, else the agent, per-model, global and catalogue defaults. The decision model only moves it. A request it holds at least 0.9 likely to need little thinking (a greeting, a lookup, a translation, a short message) is lowered to `low`. One it answers `high` or `max` for (planning, design, debugging, code, research, several steps) is raised to that level, never lowered, except that on a model with more than four effort levels a `max` answer raises only to `high` unless the decision model is at least 0.9 sure of it; the `evt=auto-route-decision` line then says the top was held back. Anything else keeps routing's level, and then no level is written to the chat, so the entry and the defaults go on deciding. A chat that already holds its own level (set with `models(action=switch)`, or by a starter's `effort`) keeps it when its route's Auto pick chooses the model.

Every route is an ordered chain: first entry is the primary, the rest are fallbacks tried in order when a provider fails. Models the catalogue does not know, or that a provider rejected (`model_not_found`), are skipped and flagged. These flags clear automatically when models or providers change. An operator, or the main agent on their request, can also ignore a model persistently with the `models` tool. An ignored model is not chosen by Arc's own chats and can't be picked for them; it may still be used elsewhere, for example by coding harnesses, scheduled jobs that name it and channel chats already on it. An entry can also be unusable at a different level: its accounts or its whole provider switched off by the operator on the Accounts page -- a state with a different owner and a different fix, read from the `providers` tool, and never lifted by anything at the routing level.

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
| `scope` | what KIND of run (caller-declared `routingScope` on the agent RPC, else the session key's scope segment) | `auto-title` (chat titles and Telegram DM topic labels), `search-ranking` (the model that ranks `context_search` results; a judgement model there runs the judgement route), `summarise-file` (`summarise_file`'s chunk summaries), `test` (provider probes), `aa` (web chats), `subagent`, `flow-runtime`, `coding` (code workers/inline coding runs), `reasoning` (research/analysis runs), `flowdown-lint` (Flowdown's semantic lint, both its review passes; with no rule it runs on the default chain), `cron` (every scheduled job, with its agent), `harness:<name>` (a coding harness's own model — see below) |

Ops: `eq` (default), `in` (any of a list), `matches` (regex).

`scope` exists because an agent id alone can be too broad: the `passthrough`
agent serves chat titles, provider tests, and more. System callers declare
their purpose (`routingScope: "auto-title"`); rules target the purpose.

The `coding` and `reasoning` scopes are how coding/research work is tagged: the job coordinator declares `routingScope: "coding"` on its code workers (and `"reasoning"` on research workers), and the coding-router does the same for inline coding spawns. These two scopes also drive the **built-in capability fallback** (precedence step 5): even with no rule, a `coding`/`reasoning` run routes to that role's agentic models. That fallback establishes capability, not the driver quality floor below. Simulate its resolved chain; if any potential driver is not native-agentic and eligible for automatic routing, pin a qualifying `scope=coding` or `scope=reasoning` chain explicitly.

Do not confuse the ordinary `scope=coding` workload lane with a coding harness. `scope=coding` may validly route to any connected provider's suitable coding driver, including a GPT model on `openai-codex`. Only `scope=harness:<name>` (a harness's built-in routing profile) or a routing profile its agent names selects the models a named harness runs on. Any provider's model may be there: Claude Code on a GPT or OpenRouter model goes through Arc's translating address, and that model's provider needs an eligible account in the harness's bound Account Pool (`ui-harnesses`), which a profile never adds.

## Routing profiles

A **routing profile** is a named, ordered list of models with an option at a limit (`onLimit`), kept in this same table: a harness agent runs on one, and an agent's own route may point at one. Each harness has a **built-in** profile, which is its `harness:<name>` rule below (`claude-code`, `codex`, `kimi-code`, `opencode`, `copilot-cli`; Admin › Harnesses edits it on the harness's tab); with no rule it is Arc's own models for the harness's family, which follow the catalogue. A **custom** profile is a named list (`lists[<id>]`, with its own `onLimit`), any models the accounts serve. The `routing` tool's profile actions are the one way to write them, the same calls Admin › Routing & Models › Profiles makes: `profiles` (every one, with who uses it), `set_profile` (`profile`, `models`, `label`, `onLimit`; models left out keeps the chain), `remove_profile` (a custom one no one uses; a built-in one goes back to Arc's choice) and `assign_profile` (`agentId`, `profile` or null). Never rebuild a harness rule or a profile's list with `set_rule` or a whole-table write: the profile calls keep the fields they do not change.

- **A harness agent's session** reads its agent's profile (`harness.routingProfile`, else its harness's built-in one) once, at its start, and keeps it for its life: its model is its agent's default model (or a chat's pick) when it has one, else the profile's first model that the endpoint serves and that an account in the harness's own list can serve now; a harness's own built-in profile, when the endpoint serves none of its models (a GitHub Copilot Free account is served GPT-4.1 alone), falls to the first of its family's catalogue models, in the catalogue's order, that the endpoint serves the harness (it holds only what each account may use) and that the rule lets run by itself; a profile someone named holds to its own models. Its harness is set to that model by its own settings, and Arc sets no other unless a chat picks one. The endpoint serves it every model of its profile's providers, and a model of another provider it names is served as its own model; the session's key is bound to the profile, which its address names (`/proxy/<surface>/p/<profile>`), and no other key may call that address.
- **Its address** is its harness's surface, or that wire's translating surface when the model is from another family (Claude Code on a GPT model: `/proxy/anthropic-any`, where it is told the model's real window and which Claude model it behaves as). The translating surfaces drop what only the strict one carries (prompt caching marks and more, `llm-endpoint` reference).
- **At a limit** the session's account walk follows the profile's `onLimit`. On a translating surface, when no account in the list can serve the asked model's provider any more, the request moves to the profile's next model whose provider one can, unless the chat was set to another model than it started on: then it stays on that model. The strict and forwarding surfaces keep the harness's own body and do not move models: a session there waits for its accounts.
- **An Arc agent** takes a custom profile as its own route (`assign_profile`, written as `{ list: <id> }`); a built-in one is a harness's own and is not given to it. A profile an agent's route uses is spent like that route, so a change putting a model that bills per use ahead of the plan's models is the operator's.

## Coding-harness model selection (`scope = harness:<name>`)

A coding harness (Claude Code, Codex, Kimi Code, OpenCode, or any other harness Arc defines) runs its OWN turns — it bypasses Arc's router for the LLM call. The runtime still decides which model the harness uses, and sets it on the session. A harness agent's session takes the model its start names, else the agent's own default (`harness.model`, set on its page), else its routing profile's (above); a harness agent with no profile of its own reads its harness's built-in one, which the runtime picks, in order:

1. **An operator rule on `scope = harness:<name>`** (e.g. `harness:codex`,
   `harness:claude`, `harness:kimi`, `harness:opencode`, `harness:pi`). This is the
   text-keyed override — it works for ANY harness by name, no code change. Write it
   as the harness's built-in profile: `routing set_profile profile:"codex"
   models:["<a model an account in its list serves>"]`. A level
   written on that entry (`[xhigh]`) is the reasoning effort the harness runs
   at, clamped to what the model can express; with no level, Codex runs at
   high, the platform's resting effort for autonomous work.
2. **Else the catalogue's recommended coding model** for the harness's own provider that the rule lets run by itself (Claude Code on a Claude sign-in or API key, Codex on a ChatGPT sign-in, Kimi Code on its Kimi Code membership). With no ChatGPT sign-in connected and on, Codex takes `openai`'s instead, on an API key that is on for Chat; Kimi Code takes `moonshot`'s the same way with no membership key connected and on. OpenCode has no provider of its own: only a rule or the agent's own model gives it one. A harness agent on them is made with the first model its account list can serve when it is given neither a model nor a profile (refused, saying to choose a model, when the list serves none), and its session runs only through Arc's endpoint: with no model it fails, saying to choose one in the agent's settings.
3. **Else** the harness keeps its own built-in default.

**What a harness does at an account's usage limit** is an option on the same rule (its built-in profile), or on its agent's own profile: `onLimit` is `fallover` (the default) or `wait`, set with `set_profile ... onLimit:"wait"` and kept when the profile is rewritten without it. An endpoint-routed harness keeps to one account in its bound **Account Pool** (`ui-harnesses`, `ui-providers`; shared pools managed on Accounts & Pools) until that account reaches a limit. With `fallover` it rotates to the next ready account in that pool, and the limit cools the account across Arc until its reset. With `wait` it stays on its account and waits for the reset, which suits a provider whose five-hour window is better waited out than spent across accounts. In both, when no eligible account can serve until one returns, the harness is answered a plain limit with the earliest reset time and its session waits until then.

The chosen model is translated into the harness CLI's own ID namespace (catalogue `harnessModelIdFor`): Codex receives the adapter's bare advertised model ID and a separate high-reasoning session option; Claude maps to its symbolic tier (`opus`, `sonnet` or `haiku`; the recommended coding model is the Opus tier). A fresh Claude Code session that was given no model of its own reports `default`, which is its session's model, whatever that is, never Sonnet; others pass through. The translation is best-effort — a model the harness rejects falls back to the harness default rather than failing the turn. This applies to every harness agent's session. The rule picks a session's default; a running session's model is changed through the session itself (the chat's model picker or `/acp model`), which Arc sends to the adapter as an ACP config option.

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

- **agent**: use the `x-player-one-agent-id` header. The legacy
  `x-player-one-agent-id` and `model: "agent:<id>"` forms still work for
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
  (machine-built payloads can legitimately contain `/model ...` text,
  which would otherwise set bogus session overrides like `anthropic/switch`).
- Sessions are throwaway per request unless the caller pins
  `x-player-one-session-key` or sends an OpenAI `user` field.

## Model capabilities and the `agentic` flag

Every curated model carries `capabilities` -- role grades, each
`native` | `limited` | `unsupported` (absent = unknown = allowed). Read them
from the `models` tool (action `list` with `format: "full"`; the default
compact rows carry only native-grade flags); never infer a model's fitness,
the data is explicit. The roles: `agentic`, `chat`, `tool-use`, `coding`,
`reasoning`, `passthrough`, `vision`, `translate`, `image`.

That list is the complete, only vocabulary a `role` may take, on a rule or on a
`use`. `routing get` returns it live as `roles` -- read it there rather than
guessing. A role names a model CAPABILITY; it is never a condition value. The
values you match on (`voice`, `job`, `auto-title`, ...) belong in `when`, and
putting one in `role` is rejected as `unknown_role`.

Saving refuses only the errors your write INTRODUCES. Errors already stored do
not block you, so a table that arrived in a bad state can always be repaired --
one rule at a time, in any order, and unrelated edits still save. Fix the rules
the diagnostics name rather than deleting them.

**`agentic` is the master flag.** It answers: can this model DRIVE an
autonomous, tool-using workload (plan, call tools, loop, self-correct)?

- `agentic: "native"` -- yes. Safe to route at agents, jobs, flows.
- `agentic: "limited"` -- **no**: a specialist (e.g. a coding-only model like Grok Build / Qwen Coder), a weak/small tier (Gemini 3.1 Flash-Lite, Mistral Small 4), a vision model, or a no-thinking model. Do NOT route autonomous tool-using work at it. The router never picks it as an implicit default, and pickers show a red "Not Agentic" warning. It is fine in a deliberate, narrow chain (a coding model on a pure code-gen route; a small model on a Fold passthrough route).

The other grades are the evidence/specialisation: `tool-use` (`native` =
tool-calling standout, `limited` = sluggish with tools), `reasoning`, plus the
specialisation tags `coding` / `vision` / `chat` / `passthrough`.

Routing a model at a role it is `limited`/`unsupported` for emits a
`route.capability_warning`. Also surfaced: `recommended` (the provider's
default pick -- what the implicit default leads with, and a tie-break between
equals; it is not a quality grade) and the power, cost and speed grades (next
section).

### Driver quality floor

A **driver** is any model that can own an autonomous control loop: the default or per-agent chain, a coordinator, a job or flow, or a coding/reasoning worker. Every entry in such a chain is a potential driver because a fallback can take over. Only use live catalogue rows that are connected (or subscription-served), graded `agentic: "native"`, and eligible for automatic routing (`automaticRouting.status: "eligible"`). For coding or reasoning work, also prefer the matching role at `native`; when no specialist qualifies, use a native-agentic generalist rather than a weaker specialist. Coordinators and reasoning-heavy work are never economy lanes: give them the strongest suitable qualifying driver, regardless of a request for low token usage.

This is a hard quality floor, including when the operator asks to minimise tokens. A low cost grade describes the price per token; it does not establish model quality or predict the total cost of a task. Weaker drivers miss constraints, make poorer plans and tool calls, repeat work, and need correction. They can therefore consume more tokens and time than a capable driver. Optimise token use only among models that clear this floor, or by narrowing the work and routing bounded tool-less utilities separately. Never trade driver quality for a low cost grade.

`recommended` is not part of this floor. It marks the provider's default pick, the row the implicit default leads with, and it breaks a tie between models that already qualify; a provider carries exactly one, and a newer flagship is often eligible before the flag moves to it. An operator-approved model that is connected, eligible, and `agentic: "native"` may drive autonomous work when it is not `recommended`. Where two qualifying models are otherwise equal, lead with the `recommended` one, and say why when you propose the other.

Small-tier models, anything `agentic: "limited"` or `unsupported`, and specialist-only models belong only on deliberate bounded lanes that do not drive autonomous work, such as chat titles or Fold passthrough. Never put one in an autonomous chain as a cheap fallback. If no connected model clears the driver quality floor, do not write the route; tell the operator what suitable provider or model is missing.

Engram is a high-judgement autonomous driver: it uses semantic search and workspace tools through long curation and cleanup loops. Every model in its chain must be native-agentic, eligible for automatic routing, and at least comparable in capability to Claude Sonnet 5. This is a cross-provider capability floor, not a requirement to use Anthropic or to carry `recommended`. The bounded, tool-less Fold exception does not apply to Engram.

## Grades and needs: models for background work

Every curated chat model carries grades, each a whole number from 0 to 10 on
ONE scale across every provider, in two groups. The model ON THIS PROVIDER:
power, cost and speed (below) and relative cost, against the provider's other
models (0 its cheapest, one point per doubling; on a plan, from the maker's list
price: how fast it draws the quota). The model ITSELF, across every provider:
overall, reasoning, coding and agent, from independent benchmark results or,
until those exist, the maker's own, plus its reference speed on the maker's own
API. The `models` list shows them as `P C S rc` and `ov re cd ag sp` on a
compact row and as `grades: { global, provider }` in `format: "full"`, filters
on them with `minPower`, `maxCost`, `minSpeed`, `maxRelativeCost`,
`minOverall`, `minReasoning`, `minCoding` and `minAgent`, and orders by one
with `sortBy`. Each global grade is marked `independent` or `maker-reported`;
relative cost carries its basis: the row's own `price`, a plan's `plan-rate`,
the `maker-price` for a row a plan serves at $0, or an `estimate` from other
providers' prices.

Use each group for its own question. **The model's own grades** choose a model
for a kind of work across providers: a coding route wants a high coding grade,
an agent or coordinator chain a high agent grade, a reasoning-heavy lane a high
reasoning grade. **The provider grades** say how this provider serves it: its
speed there, what it costs there, and how it sits among that provider's other
models. A maker-reported grade is the maker's own claim; weigh it below an
independent one. A pick by need (below) reads only the provider group. Neither
group is ever a reason to drop the driver quality floor above.

- **Power**: how capable the model is at its default effort. 2 does
  classification and short rewrites from clear text, 5 is a capable mid-tier
  model, 8 a frontier model.
- **Cost**: its list price, each point about double the one below; 0 is free.
  A plan-billed row (`subscription: true`) keeps its list-price grade, but it
  costs this instance nothing per token: it spends plan quota instead.
- **Speed**: how quickly it answers at its quickest setting (the effort a pick
  runs it at); each point is about 1.5 times faster.

A job that is not the chat itself asks the router for a **need** rather than a
model:

- `cheap`: as low as cost goes while still doing text work and categorisation
  (power at least 2).
- `fast`: very quick, with OK quality (power at least 4).

With no rule matching, the need tier picks on the job's own **account**: the
provider and auth profile its chat uses, or, for a job no person watches
(Fold, a job an operator's tool call makes), its agent's default route. It
ranks that provider's graded models only, each at its quickest setting, and
never moves a job to another provider or account on its own (the operator's
ruling: "we pick that default based on whatever account the session is
using, so we dont start using other accounts without them knowing"). So a
per-token chat's titles and summaries bill per token, and a plan-served
chat's stay on the plan. The need tier asks the rule about the job's
account as well: a job of a chat pinned to a model on a key kept out of chat
runs on the chat's own model, never a cheap or fast pick on that key, since
the pin chose that one model and not the key's others. When the account has
nothing for the need, a job inside a chat runs on the chat's own model at its
own level. A job no person
watches, on an account whose terms rule out unattended work (a coding plan, a
trial), gets no model and fails saying so: add a routing rule for it to
choose one. Only the operator crosses accounts: a routing rule, or
`agents.defaults.modelPicks`. Each background job runs on its own session, so
a chat's pinned model never reaches it.

**The default rules.** The platform's built-in rules give each background job
its need by the surface or scope it arrives with (the operator's ruling:
"picks the cheapest for fold, and the fastest for search_context"):

| Job | Condition | Need |
| --- | --- | --- |
| Fold's file summaries | `surface` is `fold` | `cheap` |
| Chat titles and the Telegram DM topic label | `scope` is `auto-title` | `cheap` |
| `summarise_file`'s chunk summaries | `scope` is `summarise-file` | `cheap` |
| `context_search`'s result ranking | `scope` is `search-ranking` | `fast` |

The spoken-reply summariser and the session-memory slug ask for `cheap`
themselves. `routing(action=get)` lists the default rules as `defaultRules`,
and Chat & Rules, on Admin > Routing & Models, shows them under "Default rules". They are
read-only and sit below every operator rule: a rule of the operator's whose
conditions name the job's surface or scope wins ("which ofc gets overridden by
any specific rules they have set"), and `overriddenBy` names it. To override
one, add a rule on that condition: `routing(action=set_rule, ruleId:
"search-ranking", when: [{provider: "scope", value: "search-ranking"}],
models: [...])`, or keep a need
there (`need: "cheap"`) and change only what the job asks for. The page's
Override button starts that rule, prefilled.

- See what a job gets: `models(action=pick, need=cheap)` (or `fast`; `provider`
  names the account, else the default route's) gives the chain with each
  model's effort and why it is there. `routing(action=simulate)`
  takes `need` too, beside the job's own context.
- The operator's own choice for a need is `agents.defaults.modelPicks`. It leads
  the need's chain on every account (it may name another: the operator chose
  it), and the job's own account's ranking follows as its fallbacks. It is
  set with `models(action=set, setting=cheap)` (or `fast`): the main agent
  writes it, and any other agent asks the operator on an approval card.
- An operator rule that matches the job still wins over the need tier. To give
  a rule, an agent, the default or a chat the need's answer without pinning
  ids, route it by need: `routing(action=set_rule, ..., need: "cheap")`.
- Never route an autonomous driver by need. `cheap` and `fast` are not agentic
  picks, and the driver quality floor above still applies.

## Effort is part of the route plan

Model quality and effort are separate controls. Higher effort cannot make a weak or non-agentic model eligible as a driver, while too little effort can make a capable model miss constraints, retry work, and consume more total tokens and time. Choose a driver that clears the quality floor first, then choose enough supported effort for the work.

**The platform starts models higher than a chat product would, on purpose.** Every curated model's catalogue default is `high`, or the highest level that model can express when it has no `high`; models whose provider self-calibrates (`adaptive`) keep that, because adaptive is the provider deciding with more information than we have, not a low setting. The reason is what this platform is for: agents do customer work unattended, and a job done properly the first time is worth more than the tokens saved by thinking less. Do not "correct" a high default towards medium to save money unless the operator has asked for that trade on a named lane.

Within models that are genuinely eligible for the same lane, bias effort slightly upwards as capability falls. Give the less capable model about one meaningful supported step more than a stronger peer for equivalent work, for example `medium` to `high` or `high` to `xhigh`; use live capability grades and catalogue evidence rather than price or model-name intuition. Apply this after the workload's effort floor, and keep bounded utilities within their sensible range. This is compensation, not rescue: extra effort never admits a weak or non-agentic model into an autonomous chain, and a model already at its highest level should be replaced when it still cannot do the work reliably.

Every entry in a chain may carry its own level, written in brackets after the model: `anthropic/claude-opus-5-5[high]`, `anthropic/claude-sonnet-5[medium]`. The level belongs to that entry and follows it: when the primary fails and the fallback answers, the fallback runs at the fallback's level, so a chain can pair a strong driver at high with a cheaper fallback at medium. An entry without brackets has no level of its own and the instance defaults decide. `off` is a level, offered where the model can genuinely switch reasoning off; on an always-on model it clamps to the lowest level the model has, and the write answers with an effort warning saying so.

The order a turn's level is decided in: the chat's own level (the composer chip, `/think`, a switch on the session) wins; then the chain entry's level for the model being tried; then the per-agent default, the per-model default and the global default from the Effort tab; then the catalogue default; and the model's own list clamps last. A telephone call is an ordinary turn here: its model and its level come from the same routing and the same chat settings as any other turn, with nothing phone-specific in the runtime. An operator who wants calls faster or cheaper, or thinking off on them, adds a rule on scope `telephony` (or on the voice surface) with `[off]` on its entries.

Read a model's levels before you name one, with `models` action `levels` (one model or several, without the whole catalogue); `format: "full"` on `list` shows the same surface per row, and `effort_defaults` shows the raw global and per-model settings. Never infer support from another model in the same family.

Apply these effort lanes when designing or auditing routes:

- Coordinators, complex planning, and reasoning-heavy autonomous work need a high-end supported level (`high`, `xhigh`, `max`, or a capable model's `adaptive` mode). Use the highest supported level when errors fan out across workers or correctness dominates. Never put these lanes on `off`, `minimal`, or `low` to satisfy a low-token request.
- Routine autonomous tool work should normally keep the catalogue or configured default, which now starts at `high` for models that can express it. Treat `medium` as a deliberate reduction to justify, not as the resting state.
- Bounded tool-less utilities such as chat titles may deliberately use low effort. Keep that decision confined to a model used for that bounded lane.

A per-model default applies everywhere that model runs, not only to one route. If one model serves both a cheap utility and a coordinator, keep the shared default safe for the coordinator and use a different suitable model for the utility. An explicit chat override is appropriate only for that chat; it is not a route-wide setting. When the requested route needs a different effort but changing the model default would affect other lanes, state the limitation and blast radius before writing.

An entry's level is the way to give one lane its own effort without touching the instance defaults: the same model can run at high on a coordinator's chain and at low on a chat-titles rule. Change an instance default only when the operator asked for that (`models` action `set_effort_default`, with a model ref for a per-model default or without one for the global; `thinkingLevel: "default"` clears it). For a routing setup or optimisation request, put the intended level on each proposed entry, then apply the approved write. After writing, simulate the route: the simulation returns an `effort` row per entry with the level it would run at and where that level came from (its own brackets, or which default), and the clamp when the model cannot express what was written, so a simulated chain proves its effort as well as its models.

## Set up or repair routing from live truth

When the operator asks to set up, review, optimise, or repair routing, ALWAYS take one complete live inventory before proposing or making a write:

1. Use `routing` with `action: "get"` to read the current default chain, provider order, lists, agent lanes, and every rule. Existing defaults are part of the operator's intent, not disposable setup debris.
2. Use `models` with an unfiltered `action: "list"` and `format: "full"` to inventory the whole current catalogue, including `connected`, how each row bills (`billing`), its `place` and `decidedBy`, `subscription`, `recommended`, the power, cost and speed `grades`, capability grades, supported `effort.levels`, catalogue effort defaults, and resolved `configuredEffort`. Full results are paged; raise `pageSize` (up to 200) or follow the paging note until every model has been read. Then use `action: "effort_defaults"` to read the raw global and per-model settings. Do not inspect only the current provider or the model family named in the request.
3. Use `providers_info` to identify the accounts and plans behind the connected providers. When the `providers` tool is available, use `action: "list"` as well and account for active provider/account issues. `connected: true` means a credential exists; it does not by itself prove a provider is healthy.
4. Reconcile every `provider/model-id` in the routing table against the live catalogue. A reference absent from the catalogue is stale and must be replaced or removed. Also flag an older family member that remains pinned while its provider now has a newer `recommended` model; preserve it only when the route is deliberately specialised or the operator chooses it.

Before proposing anything, simulate and assess the common workload lanes: everyday/default work, `scope=coding`, `scope=reasoning`, `surface=fold`, and `scope=auto-title`. Also assess existing job, flow, voice, messaging, and `scope=harness:<name>` routes when the live table or setup shows they are in use. For each lane, decide whether to keep the current resolution, add or change a narrow rule, or deliberately leave it on the default. A capability-fallback simulation is not safe merely because it returns a chain: every resolved model must belong to a connected, working provider and clear the lane's quality and billing rules. Pin the lane to suitable connected models when the automatic chain includes disconnected providers.

Do this complete lane assessment even when only one provider is connected. One provider prevents provider-diverse failover; it does not remove the value of routing between that provider's models. Bounded background work such as Fold and chat titles asks for the `cheap` need and already gets the need tier's pick at its quickest setting; confirm it with `models(action=pick, need=cheap)`, and write a rule for it only when the operator wants something else. Everyday, coding, reasoning, job, and flow work needs a driver that clears the quality floor. Do not add a redundant rule when the default already gives a lane the intended effective route, but record that decision in the proposal.

Build the proposal from all working providers and the current defaults. Apply the driver quality floor to every autonomous chain, then consider each working provider's recommended model and any newer model of theirs that also qualifies, relevant role grades, billing type, and place in existing fallbacks. Do not silently collapse a provider-diverse chain onto the provider serving the current chat, and do not discard a specialised rule while rebuilding the default. Explain any working provider you omit when it would have been a plausible primary or fallback.

Present the complete proposal before the first write. Summarise every common lane, its effective model or chain, effort where relevant, whether it will change, and why; state any single-provider failover limitation once. Ask the operator to approve that complete set of route and effort changes. Approval of the default is not approval for later coding, reasoning, Fold, title, or harness rules. If validation reveals another required write, stop and obtain approval for the amended proposal before applying it.

If two or more provider families are working and plausible for the route, and the operator has not already stated a preference, ask which one they prefer as primary before writing. Use the human names they recognise, such as Claude (Anthropic), Kimi, and ChatGPT, include every other viable connected provider, and label each option as plan-backed or per-token API. The common plan-backed provider ids are `anthropic` (only when its live row bills In your plan, `bill:plan`), `kimi`, and `openai-codex`. Do not infer preference from provider order, the current session, or whichever model answered this turn.

### Protect Fold passthrough

A routing setup or repair is incomplete until Fold has been audited. Fold's file summaries ask for the `cheap` need, so with no Fold rule they get the need tier's cheap pick: plan-served models first, then the lowest cost that clears the power floor, each at its quickest setting, and a fallback on another provider where one can serve.

When the operator wants Fold on something else, prefer the narrowest change that says it:
- `agents.defaults.modelPicks.cheap` chooses the model for every cheap job, Fold included.
- A narrow `surface=fold` rule with role `passthrough` chooses it for Fold alone. Write it with `need: "cheap"` to keep it catalogue-derived, or with models chosen from the live catalogue by their grades, never from a remembered name. Do not replace it with a broad `agent=passthrough` rule, because that agent also serves unrelated lightweight work.

A Fold rule written with models keeps its fallback cheap as well. Prefer a plan-billed model from another working provider with a low cost grade. A low-cost API model is still per-token spend and may be used only after the operator explicitly approves that billing. Never hide a high-cost flagship or an unapproved API model behind Fold as a just-in-case fallback. If no second model clears the cheap bar, use a one-model Fold route and tell the operator why. Fold is tool-less passthrough work, so a model does not need `agentic: "native"` to serve it.

Simulate the real Fold context, normally `{ agentId: "passthrough", surface: "fold", need: "cheap" }`, and a non-Fold passthrough context such as `{ agentId: "passthrough", scope: "auto-title", surface: "api" }`. Confirm a Fold rule wins only for Fold and that its models are current catalogue references.

## ALWAYS simulate the REAL context before you confirm

Never tell the operator a route is set until you have PROVEN it with
`simulate` -- and simulate the FULL context the run actually carries, not a
convenient subset. A rule can look right and still never fire (wrong
predicate, or a higher rule wins first). For a
`surface=voice` change, simulating only `surface=voice`
without `agentId` hides that `agent=main` outranks it for a real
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
- Read `rows` too: each model of the chain in the order the run tries it,
  with how it bills (`billing`) and the level that decided its place
  (`decidedBy`, said in words in `decided`). A subscription the subscription
  step put ahead is there. `passedOver` names what the router left out and
  why; a row the rule kept out carries `decidedBy`: `off` (switched off or
  ignored), `account` (its account is kept out of chat) or `blocked` (the
  operator blocked the model).

## How to change routing

Prefer the **`routing` tool**, alongside its siblings `models`, `whoami`,
and `providers_info` (the `models-providers` toolset). If it answers
`unavailable_for_agent`, this agent's role does not include the
models/routing surface: stop and tell the operator (do not self-grant tools
or write tool policy).

- `routing` (action `get`) -- the full table + the resolved default chain.
- The same `get` result includes `unavailableModels`. Use `models` action `ignore` or `unignore` to change one; do not edit the routing store directly.
- `routing` action `simulate` -- which models a context would get; pass
  `agentId`, `surface`, `taskKind`, `jobId`, `flowId`, `channel`, `scope`.
- `routing` action `set_default` -- replace the catch-all chain (instance-wide).
- `routing` action `set_agent` -- give one agent its own chain (empty list
  clears it).
- `routing` action `set_rule` -- upsert any rule by `ruleId`: conditions in
  `when` (AND-chained `{provider, op?, value}` from the table above), chain in
  `models` (each entry may end in its own thinking level in brackets), optional
  `role` and `position` (0-based; first match wins).
- `routing` action `remove_rule` -- delete rules by `ruleId`, or several at
  once with `ruleIds` (ONE call, one write). Never fire multiple routing
  writes in parallel in a single turn: the tool serialises them now, but a
  batch is still clearer and cheaper.
- `routing` action `set_provider_order` -- the operator provider priority
  (`providers: string[]`): leads the implicit "first provider, first model"
  default and the Accounts page order. Empty list clears it. This is the
  TOOL path for provider re-ordering -- never touch routing.db directly.
- Re-ordering MODELS in a chain = re-set the chain with the new order
  (set_default / set_agent / set_rule take ordered arrays). Re-ordering a
  RULE = set_rule with `position`.
- `routing` action `set_chat` -- route the CALLING chat only.
- `routing` actions `pools`, `assign_pool` (`scope` `session`, `agent` or
  `project`) and `check_pool_capability` -- account pools, which decide whose
  accounts run and pay, not which model runs (`ui-providers` has the rules).

Every `set_*` result may carry a `warning` when the chain contains a
NON-AGENTIC model (`capabilities.agentic: "limited"`), or an entry whose
bracketed level the model cannot express (it says what the entry will run at).
Take it seriously:
relay it to the operator and do not route agents/jobs/flows at such a chain
unless that narrow use is exactly what was asked (e.g. a coding-only route).
The tool does not warn about driver quality beyond that capability grade, so enforce the driver quality floor from the live catalogue yourself.
Related reads: `routing.flagships` (runtime RPC) returns each provider's
default pick -- its `recommended` model, else its first agentic model -- which
is what the implicit default leads with per the provider order.

Rule-authoring examples (all through the `routing` tool -- it does the safe
read-modify-write of the live table for you):

```jsonc
// Fold passthrough on the live audit's cheapest suitable reasoning chain.
// Include the second entry only when it also clears the cheap-fallback rule:
routing({ action: "set_rule", ruleId: "fold-passthrough",
  when: [{ provider: "surface", value: "fold" }],
  role: "passthrough",
  models: ["<current low-usage subscription reasoning model>", "<optional cheap fallback>"] })

// Worker jobs use only native-agentic, routing-eligible drivers. Both entries can
// become the active driver, so the fallback must clear the same quality floor:
routing({ action: "set_rule", ruleId: "worker-jobs",
  when: [{ provider: "agent", value: "worker" }, { provider: "task", value: "job" }],
  role: "coding",
  models: ["<native-agentic coding model>", "<native-agentic fallback>"] })

// Pin a SPECIFIC chain for ALL coding-scoped runs (overrides the built-in
// coding capability fallback). Omit it and coding work still routes to
// coding-capable agentic models automatically:
routing({ action: "set_rule", ruleId: "coding-scope",
  when: [{ provider: "scope", value: "coding" }],
  role: "coding",
  models: ["<native-agentic coding model>", "<native-agentic fallback>"] })

// A strong driver at its highest supported level, a cheaper fallback one step
// lower; each entry's level rides with it, so the fallback never inherits the
// driver's:
routing({ action: "set_rule", ruleId: "coordinator",
  when: [{ provider: "agent", value: "coordinator" }],
  models: ["<native-agentic model>[xhigh]", "<native-agentic fallback>[high]"] })

// Make a rule fire before everything else:
routing({ action: "set_rule", ruleId: "worker-jobs", when: [...], models: [...], position: 0 })

// Retire it:
routing({ action: "remove_rule", ruleId: "worker-jobs" })
```

The Admin → Routing & Models page edits the same store; `routing.set` (runtime RPC)
exists for whole-table replacement but is NOT the LLM path -- the tool's
narrow actions preserve everything you didn't touch.

## Subscription first -- the billing rule

The `models` tool says how every row bills, in one of five phrases: compact rows carry `bill:plan` (In your plan), `bill:included` (Included, provided with Player One), `bill:free` (Free, a keyless or local provider), `bill:per-use` (Pay per use, an API key) or `bill:plan+extra` (Plan, can cost extra), and `format: "full"` rows carry `billing` in words. Only Pay per use and Plan, can cost extra add to a bill. A row In your plan uses the operator's subsidised plan quota (ChatGPT, Claude, Kimi, X Premium, or Ollama Cloud) rather than adding a per-token API bill. It is still finite paid capacity with rate limits and fair-use ceilings. A non-subscription row uses an API credential and costs real money per token, including Anthropic or xAI when connected by API key rather than OAuth.

The cost grade (`C` in the `models` list) is the list price on one scale across providers, each point about double the one below. It is not what this instance pays for a plan-billed row, which costs nothing per token but spends plan quota: among plan rows, a lower cost grade usually spends the quota more slowly. On an API provider even a low cost grade is still per-token spend. Use live pricing material when the operator needs a monetary comparison.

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

- **Billing-order approval card:** A `set_default`, `set_agent`, or `set_rule` chain that puts a pay-per-use model (`Pay per use`, or `Plan, can cost extra`) ahead of models in the operator's plan is not written at once; it raises an operator approval card in chat (pass `reason` in one sentence), even for the main agent. `set_provider_order` (or clearing it) does the same when it puts a pay-per-use provider ahead of plan providers. Putting a plan model or plan provider first needs no card, and an instance with no plan needs no card. A new rule cannot ask for this card in one call: create the rule with a plan model first, then call `set_rule` again with the pay-per-use model ahead.

**What the runtime does about it: used automatically, or only when picked.**
Every row, a model on its provider for one kind, is decided by one rule. The
first line that answers wins:

1. Its provider or account is switched off, the model is ignored, or the
   operator turned the model off for this kind: off, it serves nothing,
   picked, named or by itself (`decidedBy: off`).
2. The operator allowed this model: used automatically, even where its account is kept out of the kind, when that account cannot bill (`allowed`). One whose account bills and was never allowed for the kind waits for the operator's yes for that use instead: only when picked, flagged `needs-ok` (the `models-providers` skill says what to offer).
3. Its account is kept out of the kind: only when picked (`account`).
4. The operator blocked this model: only when picked (`blocked`).
5. Nothing above: used automatically, following its account (`nothing`).

An account has a place for each kind it serves (chat, decisions, web search,
making images, describing images, describing video, reading PDFs,
transcription, spoken replies, live calls, embeddings), decided ONCE when
it is added and never re-evaluated. A use that can bill, such as an API key's,
starts only when picked where a subscription or included account already
covers the kind, and a new account's uses that can bill stay off until the
operator confirms the last step of adding it. Only the operator moves an
account up, kind by kind, in its Used for panel on the Accounts page, which
asks once. Arc never picks a row used only when picked by itself and
never fails over to it: a subscription at its limit ends the turn with a card
that names the key that could answer, and never spends the key on its own. A
row used only when picked still serves when chosen on purpose (a
`/model provider/model@profile` pin, the first model of a rule, one call that
names it; an agent's pin or one call asks the operator first, the same gate, and one whose account bills and is not allowed for the kind waits for the account's yes, `providers(action=use_for)`). With nothing used automatically for chat, the chat reads "Select a
model" and a job or channel turn fails with a card naming the fix; routing
never falls back to a kept-out account. An instance with only API keys is
unchanged.

Where to read it: `models` rows carry `not-routable:account`,
`not-routable:blocked` or `allowed` on a compact row, `place` and `decidedBy`
on a full one; `routing` simulate names the level of each row it passed over;
`providers(action=used_for)` gives an account's row for each kind, and
`providers(action=set_place, kind=...)` moves one down. Moving one up can
bill, so it falls under the operator's switch below: on, `set_place` up asks
them on a card; off, it is refused with a link to the Accounts page. The grant
the upgrade's notice about keys kept out of chat puts in the chat its button
opens still moves those keys up for chat. Never try any other way.

**Single models: their own switch.** On Chat & Rules the default order is
chat's list, and under it **Also used automatically** lists every other
connected chat model by account, each with one switch. Switching one off
blocks it for chat: it is never chosen by the default, a role, a need, Auto or
a fallback, and simulate lists it in `passedOver` with `decidedBy: blocked`.
Switching on a model of an account kept out of chat allows that one model.
Each other kind's page has one list with a line across it: the rows above are
used automatically, in order, and the rows below only when picked. A routing
write is refused when it puts a blocked model in the default chain, in an Auto
pick's list or as a rule's fallback (`model_not_routable_in_chain`): leave it
out, or tell the operator. It is also refused when the default or a rule names
a model on a router's own name while the router's accounts are synced
(`router_name_in_chain`): write the model on one of those accounts instead,
`provider/model@account`. You may block a model for a kind
(`models(action=block, model, kind)`, the main agent's, since it changes the
whole instance). Allowing a model or lifting a block makes it used
automatically and can bill, so it is the operator's: on the kind's page, or by
`models(action=allow, model, kind, reason)` under the switch below. If you
need to pin a model used only when picked for yourself or for what you start,
`models(action=ask_pin)` asks the operator on a card first; never route work
at a model they keep out.

**Turned off for one kind.** Every kind's page but chat's has **Turn off for
<use>** in a row's options, beside the move across the line: the model's
third switch for that kind, `off`. It leaves both lists and serves nothing
for that kind: never by itself, and a call, an agent, an agent's own voice or
the operator's own pick that names it for that kind is refused with a line
saying how it comes back. Its other kinds are untouched. It sits under
**Turned off** at the foot of the page, where the operator's **Turn back on**
puts back the switch it had before (allowed, blocked, or none, so it follows its
account), and its place in the order while the order still holds it. Turning
one back on, or resetting
a kind that holds one, is the operator's alone; no tool of yours does either.
`models(action=list, kind=...)` lists them as `turnedOff`, and
`providers(action=used_for)` names a provider's on each kind's row as
`turnedOff`. Chat has no off of its own: a chat model the operator never
wants is ignored, which is off for every kind. An index already built on an
embedding model turned off keeps it; no new index is built on it.

**Agents and models outside routing.** A model used only when picked (its account's switch for the kind is off, or the operator switched the model off) is outside routing. Routing, Auto and fallbacks never choose it by themselves. The operator's own picks always run: a model they pin in the picker, a route they set, a card they approved. An agent may choose one only under the operator's switch "Agents can ask to use models outside routing" (`routing.get` answers `agentsMayAskOutsideRouting`):

- **Off, the default:** every agent is refused, with no card. The operator picks the model themselves. Only the operator turns the switch on; anyone may turn it off, you with `routing(action=agents_may_ask, on=false)`.
- **On:** when words Arc records as the operator's name the model or its provider, the change goes ahead and the tool's answer carries a warning that it may bill per use. Otherwise the operator is asked on a card, and you are told the answer.
- **What counts as being told:** the operator's own message in this turn; in the run of a scheduled job the operator made or saved themselves, the job's message (a job that runs in its own session, not one bound to a chat); and inside an arc the operator approved, the brief and directives your manager or the operator pinned to you. Arc reads these itself: leave `instruction` out, or name `message` or `pins`. Anything else gets the card: a job an agent made or changed, a directive outside an approved arc, a note you pinned yourself, `ALL-AGENTS.md` or any workspace file.
- **An arc's go-ahead** is the operator's alone, given from their own connection (`arc.approve` on the arc's main chat, or **Give this arc the go-ahead** in that chat's information panel, the *i*); no agent can give it. A `teammate` start that names a model outside routing, by a session inside an approved arc, counts that session's own brief and directives the same way: it starts with no card, with the warning, when they name the model or its provider. A spawn (`oc_sessions_spawn`) and a start outside an approved arc ask on a card; or start the session on routing with a brief that names the model, and its own `models(action=switch)` counts that brief.

The switch covers `models` `switch`, `ask_pin` and `allow` (card `model-allow`: the model used by itself for one kind), `routing` `set_chat`, `set_agent` and `set_rule` (a chain with a row outside routing asks with the route card; a yes writes the route as the operator's confirmed choice), `providers` `set_place` up (card `account-place`), the pin writer for spawns, teammates and jobs, and a coding harness's `/model`.


## Translating operator goals into routes (recipes)

Operators state goals, not predicates. Work from FIRST PRINCIPLES each time:
`models` list gives the explicit grades (`agentic`, the model's own overall,
reasoning, coding and agent grades, power, cost, speed and relative cost on the
provider, `recommended`, how it bills (`bill:`), role tags) -- pick models BY THOSE GRADES,
never by name recognition, prefer rows that add nothing to a bill
(`bill:plan`, `bill:included`, `bill:free`; see the billing rule above), then `simulate` to prove the result. Worked translations:

- **"Use fewer tokens for the coordinator"** -- do not downgrade its model or effort. A coordinator's planning and routing mistakes fan out across every worker, so give it the strongest suitable native-agentic model at a high-end supported effort. Find savings in bounded utility lanes or tighter work scope, not in the coordinator driver.
- **"Use as few tokens as possible"** -- keep every autonomous driver on an `agentic: "native"` model that is eligible for automatic routing, with effort suited to the work. Among those eligible models, prefer the lowest suitable cost grade (a plan-billed row costs nothing per token); bounded tool-less lanes such as Fold and chat titles already run on the `cheap` need. A weak driver or starved reasoning budget is false economy because mistakes, retries, and rework increase total tokens and elapsed time.
- **"I want speed when appropriate"** -- keep autonomous routes on native-agentic models. The speed grade is a model's latency at its quickest setting, and the `fast` need gives a bounded tool-less job a quick model (a narrow rule with `need: "fast"`). A whole channel is not necessarily simple work.
- **"Don't burn my subscription on background work"** -- coordinators, jobs, flows, coding workers, and reasoning workers still need native-agentic drivers. Prefer a lower-usage model only when it clears that same floor; change to a per-token provider only after explicit billing approval. Never buy apparent savings with a weaker driver.
- **"Best model for coding work"** -- the coding lane is the `scope=coding` predicate: coding workers (coordinator and inline) declare it, so one rule covers them all. Use a model that is both `coding: "native"` and `agentic: "native"`; otherwise use a native-agentic generalist. A pure coding specialist that is `agentic: "limited"` may write good code but must not drive the worker loop, including as a fallback. Note the platform ALREADY routes `scope=coding`/`scope=reasoning` runs to that capability's agentic models with no rule -- write a rule here only to pin a SPECIFIC chain. The Settings UI offers this as the "Coding" (and "Research") scenario.
- **"This channel should feel instant"** -- `channel=telegram` (or similar) can still carry difficult, tool-using work, so keep it on a native-agentic model. Optimise a narrower bounded utility instead of downgrading the whole channel.
- **"Don't waste money on chat titles"** -- titles already ask for the
  `cheap` need (scope `auto-title`, on their own session), so with no rule
  they get the cheap pick; check it with `models(action=pick, need=cheap)`.
  To choose their model, set `agents.defaults.modelPicks.cheap` (it moves
  every cheap job) or add a `scope=auto-title` rule, role `passthrough`,
  routed by `need: "cheap"` or onto a low-cost chat-capable model from the
  live catalogue. The Settings UI offers the rule as the "Chat titles"
  scenario; nothing creates it on its own. NEVER use `agent=passthrough` for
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
  runtime is the single writer and its compiled-route cache keys on an
  in-process revision -- a direct write serves STALE routes until something
  else flushes. Reading the DB (read-only) for inspection is fine. If the
  routing tool lacks an action you need (e.g. provider order), use the
  Settings UI or tell the operator about the gap.
- The `player-one-dev-fake` provider + `dev-fake-*` agents are an env-gated test
  fixture: while `PLAYER_ONE_DEV_FAKE_PROVIDER=1` is in the runtime env, a boot
  reconcile re-creates them -- deleting the provider from config will not
  stick. The switch is the env var (operator-owned).
- Operator chats where a `/model` override is set ignore route primaries (the
  override wins) but still use the route's fallbacks.
