# Models, providers and routing

This page explains how [Models and providers](../../parts/models.md) works.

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
| `qwen-portal-auth` | `device_code` |
| `ollama` | `custom` |
| `fal` | `api_key` |
| `amazon-bedrock` | none |
| `custom` | `api_key` |

`custom` takes any OpenAI-compatible or Ollama endpoint by base URL. One further provider id ships and is omitted here under the documentation naming rule.

## The catalogue

`runtime/src/catalog/curated-models.ts` is the source of truth for model rows: metadata, cost, context window, effort surface and capability grades. A grade is `native`, `limited` or `unsupported` on each of the roles `agentic`, `chat`, `tool-use`, `coding`, `reasoning`, `passthrough`, `vision`, `translate` and `image`. Rows also carry `recommended`, `tokenUsage` (relative usage within one provider, not a price) and `subscription`; a routing write that moves a lane off subscription-backed models returns a billing warning.

`agentic` is the load-bearing grade: whether a model can drive an autonomous, tool-using loop. The router never picks a `limited` model as an implicit default, and pickers mark a chain containing one.

Those rows are registered into a model registry rebuilt for every resolution, and credential-gated providers only when a credential exists, so an id from an unconnected provider cannot resolve and then fail auth.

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

Rule conditions are predicates: `agent`, `surface` (`ui`, `fold`, `cli`, `voice`, `extension`, `messaging`, `api`), `voice`, `task` (`job`, `flow`, `run`), `job`, `flow`, `channel` and `scope`. `scope` is the caller-declared purpose of a run (`auto-title`, `test`, `aa`, `subagent`, `flow-runtime`, `coding`, `reasoning`, `harness:<name>`), which an agent id cannot express: `passthrough` serves chat titles, provider probes and search traffic at once. A run carries both an agent and a surface, so a broad per-agent rule above a surface rule swallows that surface.

Admin > Agent Models (`/admin/models`) holds the default chain, the rules on Advanced Routing (`/admin/models/routing`), and Simulate (`/admin/models/simulate`), which resolves a full context and reports the winning `source` and `matchedRuleId` without sending anything. On the OpenAI-compatible endpoint the `model` field is echoed and otherwise ignored; routing decides. See [The LLM endpoint](../reference/llm-endpoint.md), [Voice](voice.md) and [Coding harness](coding-harness.md).

## Availability

"Do not use this" is an explicit operator act at three levels, each stored where its domain lives: an account switched off on its row, for a duration or until turned back on; an ignored model; a provider's enabled switch. The behavioural contract is `runtime/src/canon/RULES.md`.

Automatic states are never stored or cleared like operator intent. When several hold at once the reported verdict is the highest of: operator disable, agent disable, an injected fault from a drill, a deliberate usage cooldown, an automatic failure disable, a transient failure cooldown, then an OAuth refresh backoff. Every verdict is recomputed from durable state at read time, so a lapsing timer cannot fake a re-enable. A disabled account is still maintained by background refresh, and disabled and ignored entries stay visible and unusable, with the true reason at their own level.

## Failover

Failover runs at two levels, and the account level is exhausted first. On any dispatch failure, every usable sibling account of that provider is tried, at credential resolution and at the prompt stage alike, before the walk moves to the next model in the chain. The exceptions are where another account cannot help: the provider is switched off, the operator switched the account off, or the failure is a model property such as context too small or model not found. A terminal OAuth refresh failure is a standing exclusion with no timer, lifted only by a reconnect; a drain error stops the walk, because nothing is usable while the runtime restarts.

A fallback is not a pick. The session's stored selection is promoted to the served model only when the failure was durable (`billing`, `auth`, `auth_permanent`, `model_not_found`); a transient fault leaves it alone, so the next turn re-resolves from the chain primary. Where routing goes around a model the operator chose, a displacement card renders every turn until they change it, carrying the ordered trace of the walk and one composed explanation. Routing past a model they ignored, or a provider they switched off, on a default selection is silent.

## Effort

Effort, the thinking level, is separate from model choice. `EffortLevel` runs `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `adaptive`, and each catalogue row declares the levels it supports and its default. Resolution order is the explicit chat override, then a per-model default, then the global default, then the catalogue default. Admin > Agent Models > Effort (`/admin/models/effort`) writes the global and per-model settings, installation-wide. One divergence: `runtime/src/auto-reply/reply/model-selection.ts` puts a per-agent default above both.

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
- [Models and providers](../../parts/models.md), the customer page this explains
