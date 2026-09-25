# Models, providers and routing

This page explains how [Models and providers](https://docs.host.example.com/parts/models/) works.

Nothing in the runtime hard-codes which model answers a turn: the operator connects provider accounts, a catalogue grades what they offer, and a router resolves one ordered chain of candidates per turn.

## Providers and accounts

A provider is an AI provider. An account is one connection to it, either a signed-in subscription or an API key, and one provider can hold several accounts.

Accounts are auth profiles keyed `provider:label`, for example `openai:default` and `openai:work`. They live in `auth-profiles.json` and carry account metadata and the failover order. The connection itself is a provider row in `providers.db` and the config file. The secret is an encrypted [Vault](vault.md) item, referenced from the profile as `keyRef`, `tokenRef` or `oauthRef`.

Auth methods are declared by provider plugins, not by a fixed list: `ProviderAuthKind` in `runtime/src/plugins/types.ts` is `oauth`, `api_key`, `token`, `device_code` or `custom`. The `providers.available` RPC builds the connectable catalogue from the loaded plugin registry at read time.

| Provider id | Auth kinds |
|---|---|
| `openai` | `api_key` |
| `openai-codex` | `oauth` |
| `google` | `api_key` |
| `google-gemini-cli` | `oauth` |
| `xai` | `api_key` |
| `zai` | `api_key` |
| `moonshot` | `api_key` |
| `kimi` | `api_key` |
| `openrouter` | `api_key` |
| `github-copilot` | `device_code` |
| `ollama` | `custom` |
| `fal` | `api_key` |
| `amazon-bedrock` | none |
| `custom` | `api_key` |

`custom` takes any OpenAI-compatible or Ollama endpoint by base URL. One further provider id ships and is omitted here under the documentation naming rule.

## The catalogue

The model rows live in the catalogue under `runtime/src/catalog/models/`: `index.jsonc` and one file per provider. It is published, signed, at models.host.example.com, so an installation refreshes it without a deploy, and a compiled-in copy serves when it can't. `runtime/src/catalog/curated-models.ts` holds no data: it is the typed API over the catalogue in hand. A row carries its metadata, cost, context window, effort surface and capability grades. A capability grade is `native`, `limited` or `unsupported` on each of the roles `agentic`, `chat`, `tool-use`, `coding`, `reasoning`, `passthrough`, `vision`, `translate` and `image`. A provider's `account` block says how its accounts bill, and a routing write that moves a lane off plan-served models returns a billing warning.

`agentic` is the load-bearing grade: whether a model can drive an autonomous, tool-using loop. The router never picks a `limited` model as an implicit default, and pickers mark a chain containing one.

Those rows are registered into a model registry rebuilt for every resolution, and credential-gated providers only when a credential exists, so an id from an unconnected provider cannot resolve and then fail auth.

### Grades

Every chat model also has two groups of grades, each 0 to 10 on one scale across every provider. `gradesOf(row)` in `curated-models.ts` projects them as `{ global, provider }`, and the `models` tool, the model information card and the picks by need read them there.

- **The model itself** (`global`): overall, reasoning, coding and agent, written once per model family in `index.jsonc`, and the same on every provider that serves it. They come from Epoch AI's independent benchmark results (CC BY 4.0), through `runtime/scripts/models-catalogue/import-epoch.mjs`, and from the maker's own published results, marked maker-reported, until Epoch has the model. The family's reference speed is its speed on the maker's own API.
- **The model on this provider** (`provider`): power and speed, graded from Artificial Analysis's measurements; cost, from the row's price; and relative cost, computed at run time against the provider's other models. A plan row that costs $0 per token takes its relative cost from the maker's list price, so it says how fast the model uses the plan.

Each chat provider's file also says how it bills (`billing`: per token, by plan, or both, and what happens past a plan) and where its speeds come from (`speedSource`: measured on that host, the provider's own figure, or borrowed from another host). The catalogue publishes only its own grades, never a source's raw scores, and credits the sources in `rankingSources`, which the card shows. The picks by need (`cheap` for titles and summaries, `fast` for search ranking) read only the provider group. The rules for writing grades are in the `models-runbook` dev-skill.

## Choosing a model for a turn

Routing data is not configuration. Rules, model lists, the default chain, per-chat routes, provider order and unavailable-model flags are rows in `<state>/routing.db` in the state directory, written only by the runtime process. Changes apply from the next message, with no restart.

`resolveRoute` in `runtime/src/agents/routing/router.ts` is the only door: chat commands, auto-reply, the HTTP endpoint and the simulator all go through it. It returns a chain plus a `source` naming the tier that won, in this order.

1. `activation`: a temporary scoped route pushed by `routing.activate`. Live voice owns one of these.
2. `session`: the chat's own per-chat route.
3. `rule`: the ordered rule list, first match wins, a rule's conditions ANDed together.
4. `capability`: the built-in fallback. A run whose `scope` names a known role, such as `coding` or `reasoning`, routes to that role's agentic models with no rule written.
5. `default`: the catch-all chain.
6. `platform`: nothing configured, so the first provider's flagship: its `recommended` row, else its first `agentic` model. First provider is the operator's order on Admin > Providers (`/admin/providers`).

Tiers 3 to 6 are filtered to connected, not-switched-off providers; the first two are not, being an explicit choice. A model pinned in the chat sits above all of this: the pin becomes the primary candidate and the resolved chain supplies its fallbacks.

Rule conditions are predicates: `agent`, `surface` (`ui`, `fold`, `cli`, `voice`, `extension`, `messaging`, `api`), `voice`, `task` (`job`, `flow`, `run`), `job`, `flow`, `channel` and `scope`. `scope` is the caller-declared purpose of a run (`auto-title`, `test`, `aa`, `subagent`, `flow-runtime`, `coding`, `reasoning`, `harness:<name>`), which an agent id cannot express: `passthrough` serves provider probes and search traffic at once, and chat titles resolve under the chat's own agent. A run carries both an agent and a surface, so a broad per-agent rule above a surface rule swallows that surface.

Admin > Agent Models (`/admin/models`) holds the default chain, the rules on Advanced Routing (`/admin/models/routing`), and Simulate (`/admin/models/simulate`), which resolves a full context and reports the winning `source` and `matchedRuleId` without sending anything. On the OpenAI-compatible endpoint the `model` field is echoed and otherwise ignored; routing decides. See [The LLM endpoint](../reference/llm-endpoint.md), [Voice](voice.md) and [Coding harness](coding-harness.md).

## Availability

"Do not use this" is an explicit operator act at three levels, each stored where its domain lives: an account switched off on its row, for a duration or until turned back on; an ignored model; a provider's enabled switch. The behavioural contract is `runtime/src/canon/RULES.md`.

Automatic states are never stored or cleared like operator intent. When several hold at once the reported verdict is the highest of: operator disable, agent disable, an injected fault from a drill, a deliberate usage cooldown, an automatic failure disable, a transient failure cooldown, then an OAuth refresh backoff. Every verdict is recomputed from durable state at read time, so a lapsing timer cannot fake a re-enable. A disabled account is still maintained by background refresh, and disabled and ignored entries stay visible and unusable, with the true reason at their own level.

## Failover

A provider's bare 404 with nothing but the reason phrase is classified as a missing model, which benches no account and lets the chain walk on; and when a terminal walk's attempts were all classified but disagree, the card names the real causes in canon's ranking, requested model first, rather than degrading to an unreadable-error verdict (#686).

Failover runs at two levels, and the account level is exhausted first. On any dispatch failure, every usable sibling account of that provider is tried, at credential resolution and at the prompt stage alike, before the walk moves to the next model in the chain. The exceptions are where another account cannot help: the provider is switched off, the operator switched the account off, or the failure is a model property such as context too small or model not found. A terminal OAuth refresh failure is a standing exclusion with no timer, lifted only by a reconnect; a drain error stops the walk, because nothing is usable while the runtime restarts.

A fallback is not a pick. The session's stored selection is promoted to the served model only when the failure was durable (`billing`, `auth`, `auth_permanent`, `model_not_found`); a transient fault leaves it alone, so the next turn re-resolves from the chain primary. Where routing goes around a model the operator chose, a displacement card renders every turn until they change it, carrying the ordered trace of the walk and one composed explanation. Routing past a model they ignored, or a provider they switched off, on a default selection is silent.

## Effort

Effort, the thinking level, is separate from model choice. `EffortLevel` runs `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `adaptive`, and each catalogue row declares the levels it supports and its default. Since September 2026 the level is also part of the route: every model entry in a chain may carry its own, written in brackets after the model, `provider/model[high]`, and the entry's level follows the entry, so a chain of a primary at `high` and a fallback at `medium` runs the fallback at `medium` when it answers. The same grammar serves the default chain, a rule's chain, an agent's own chain, a named list and a per-chat route, because one chain editor (`ui/src/components/ModelRoutingEditor.tsx`, entries parsed by `ui/src/lib/chainEntry.ts`) and one parser (the canon grammar, where `[default]` drops away and a bad token is refused at the write boundary with the vocabulary) serve them all.

The order is owned once, by `runtime/src/canon/thinking-precedence.ts`, a pure function over gathered inputs, and every attempt on every path asks it through `resolveAttemptThinking` in `runtime/src/agents/thinking-resolution.ts`: the main runner inside its fallback callback per candidate, cron per candidate, and the messaging reply path per attempt. The ladder is: a one-off level on the command; a phone turn's forced `off`, kept above the chat's level for now so a call never inherits `high` from the chat; the chat's own level (the composer chip, `/think`, a session override); the chain entry's level for the model being tried; the per-agent default (`agents.list[].thinkingDefault`, now one slot on every path); the per-model default and then the global default from Admin > Agent Models > Effort (`/admin/models/effort`); the catalogue default; and last the model's own list, which clamps with a notice and never changes. The resolver returns `{ level, source, requested?, allowed }`, reporting rather than throwing; the interactive-explicit error for a level a model cannot take stays with the callers that own a user, checked once against the primary before the walk. A swap to a different model clears the chat's own level, so the new model runs at its routing entry's level or its defaults; a patch that names a level together with the model keeps that level; re-picking the model the chat is already on changes nothing (ruled 2026-09-04, pinned in the `sessions-patch` suite).

The session state behind the composer chip, `whoami` and `sessions.patch` resolves the session's route the same way and reports the tier that answered (`thinkingLevelSource`), the rule when there is one, and the route's per-entry map; `chat.activity` and `chat.history` carry them, so the chip tags a route-set level as `route` beside the catalogue's `default`, and the model picker's rows show the level each model would land on, entry level first. `routing.test` returns, beside the route, an `effort` row per chain entry computed by the same ladder with no chat input, naming the model, the level, its source tier, the rule and the pre-clamp level when the model clamped it; the `routing` tool's `simulate` action passes those rows through as `{ route, effort, note }`, and the Simulate tab renders them as its Effort block. The `models` tool's `levels` action answers which levels one or more models accept, with each catalogue default and the configured default, without the catalogue, which is the read an agent makes before writing a level on an entry. A coding harness run through an operator's `harness:<name>` rule takes the level on that rule's entry (`runtime/src/agents/harness-model.ts`), clamped the same way and passed to codex as its thought level, with `high` when the entry carries none.

## Images

Image generation uses a separate model. Admin > Image Models (`/admin/images`) lists only image-capable models from connected providers, plus an Automatic option that lets the tool choose. It sets one configuration value, `imageModel` in agent defaults, which the `image_generate` tool falls back to when the caller names no model. Image work is billed per image.

## Usage accounting

Accounting lives in its own durable `usage.db`. Each attributable call writes an append-only event and updates its daily rollup in the same transaction. Sources are `proxy-call`, `session-turn` and `system-call`, the last being work the installation does for itself, such as compaction. Only an `ok` outcome is billed into spend, so failed attempts stay inspectable without inflating totals.

Per-call events are kept for 30 days with a one-million-row backstop (`runtime/src/gateway/usage-db/schema.ts`); daily rollups are permanent. `usage.summary` serves totals and the per-model and per-agent breakdowns from rollups alone, with no transcript scan; `usage.log` pages the per-call rows. Admin > Usage (`/admin/usage`) renders the first over rolling Today, 7, 30 and 90 day windows, and its API calls tab (`/admin/usage/calls`) the second. Recording is best-effort: a failure there must never fail the turn.

## First run and connecting

A new installation asks for a provider before anything else. The web UI gates on `onboard.status`, which reports `hasCredentials` from the auth profile stores, the provider rows and the config's provider blocks; until that is true it holds on provider setup.

Setup is agent-first. The assistant connects, reorders and removes an API-key or custom provider through the `providers` tool, and sets provider order with the `routing` tool's `set_provider_order`; subscription sign-in and sign-out run in the browser, and no tool performs them. The pages are where accounts are seen, tested and reordered: cross-provider order sets which flagship the implicit default leads with, and dragging a provider's account cards sets the failover order.

## Related

- [Configuration](../runtime/configuration.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Vault](vault.md)
- [Voice](voice.md)
- [Coding harness](coding-harness.md)
- [The LLM endpoint](../reference/llm-endpoint.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Providers](../operate/providers.md)
- [Models and providers](https://docs.host.example.com/parts/models/), the customer page this explains
