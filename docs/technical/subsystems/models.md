# Models, providers and routing

This page explains how [Models and providers](https://docs.1p.dev/parts/models/) works.

Nothing in the runtime hard-codes which model answers a turn: the operator connects provider accounts, a catalogue grades what they offer, and a router resolves one ordered chain of candidates per turn.

## Providers and accounts

A provider is an AI provider. An account is one connection to it, either a signed-in subscription or an API key, and one provider can hold several accounts.

Accounts are auth profiles keyed `provider:label`, for example `openai:default` and `openai:work`. They live in `auth-profiles.json` and carry account metadata and the failover order. The connection itself is a provider row in `providers.db` and the config file. The secret is an encrypted [Vault](vault.md) item, referenced from the profile as `keyRef`, `tokenRef` or `oauthRef`.

Auth methods are declared by provider plugins, not by a fixed list: `ProviderAuthKind` in `runtime/src/plugins/types.ts` is `oauth`, `api_key`, `token`, `device_code` or `custom`. The `providers.available` RPC builds the connectable catalogue from the loaded plugin registry at read time.

| Provider id | Auth kinds |
|---|---|
| `anthropic` | `api_key`, `token` |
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

`custom` takes any OpenAI-compatible or Ollama endpoint by base URL. The subscription sign-ins for `anthropic`, `openai-codex` and `xai` run through the runtime's own PKCE flow (`onboard.oauth.start`, `runtime/src/agents/auth-profiles/oauth-start.ts`) rather than a plugin auth kind; [Providers](../operate/providers.md) walks through it.

Every provider and account also has a kind, which every surface that shows or chooses one names beside it: `api` ("API", an API key billed per token), `subscription` ("Subscription", a plan or sign-in) or `included` ("Included", provided with Player One). The rule is `runtime/src/canon/account-kind.ts`, with a UI copy in `ui/src/lib/accountKind.ts` held to it by a parity test. The answer comes from the provider's catalogue file: `included: true`, else its `billing`, and where it bills both ways the account decides. A provider reads Subscription when any stored account does, and a chain entry pinned to one account (`provider/model@profile`) reads that account's own kind.

The one Included provider is Player One Provider (`player-one-voice`, `runtime/src/canon/player-one-voice.ts`, since v0.3.259): the platform's own voice key, linked at boot, which transcribes voice notes and does nothing else. `providers.available` leaves it out, `providers.set` and `providers.connect` refuse it, and every chat surface refuses its id through `isVoiceOnlyProvider`: the chat model resolver, a pick, a routing chain entry, the provider order, `modelPicks` and the raw protocol proxy. The key itself is never read from the environment as a provider API key. See [Voice](voice.md) for where it sits in the transcription order.

A connection serves every kind of model its provider offers, not only chat. The kinds a provider's catalogue file offers (`chat`, `image-generation`, `embedding`, `judgement`, `web-search`, `speech`, `transcription` and `realtime-voice`) are read by `curatedProviderOffers` and shown on the Providers page as "Offers: ..."; a subscription sign-in serves chat alone, and every other kind needs an API-key account. Every part other than chat's own dispatch takes its key and endpoint from the connection through one seam and from nothing else, and a feature whose provider is not connected says so as a value and is told to the operator by one bell notice. [Providers](../operate/providers.md#one-connection-for-every-kind-of-model) has the seam, the parts that ride it and the re-add notice.

## The catalogue

The model rows live in the catalogue under `runtime/src/catalog/models/`: `index.jsonc` and one JSONC file per provider. The index carries the provider order and a whole-number `revision` that rises with every change, and `revision-lock.jsonc` fails a test and the publish gate when content changes under an unchanged revision. The catalogue is published, signed, at models.1p.dev, so an installation refreshes it without a deploy: `runtime/src/catalog/catalogue-refresh.ts` checks the index at boot and every 30 minutes, verifies its signature against the key the build ships, fetches only the provider files whose hash changed, all or nothing, and swaps the catalogue in hand without a restart when the revision is higher than the one it holds. A compiled-in copy (`bundled-catalogue.generated.ts`) serves until a newer one verifies. The source's revision runs ahead of what models.1p.dev serves until the next publish. `runtime/src/catalog/curated-models.ts` holds no data: it is the typed API over the catalogue in hand. A row carries its metadata, cost, context window, effort surface and capability grades. A capability grade is `native`, `limited` or `unsupported` on each of the roles `agentic`, `chat`, `tool-use`, `coding`, `reasoning`, `passthrough`, `vision`, `translate` and `image`. A provider's `account` block says how its accounts bill, and a routing write that moves a lane off plan-served models returns a billing warning.

Beside `models`, a provider file carries a block for each kind that is not a chat row: `speech`, `transcription`, `realtime`, `embedding` and `search` (`MODEL_KINDS` in `runtime/src/catalog/catalogue-format.ts`). An image model and a decision model are chat rows with a grade. A `search` row is a search product with no chat model behind it (Brave's, Kimi's, Perplexity's search) and is priced per 1,000 calls (`perThousandRequests`). A provider with no chat models at all, such as Voyage, ElevenLabs, Deepgram, Groq, Brave, Exa, Tavily or Firecrawl, has a file with `"models": []` and the blocks it offers, and a connect card. A decision provider's file names the wire its decision rows speak (`judgementApi`, with `judgementPath` where the endpoint is not at the wire's usual place, and `judgementLimits` on each row), which the judge reads instead of keeping a provider list; see [Providers](../operate/providers.md#decision-model-connections). The strict read refuses a decision provider with no wire, while the lenient read a runtime applies to a newer catalogue drops what it does not know (an unknown block, wire or field) and keeps its own adapters, so an older runtime lists nothing it cannot call.

`agentic` is the load-bearing grade: whether a model can drive an autonomous, tool-using loop. The router never picks a `limited` model as an implicit default, and pickers mark a chain containing one.

Those rows are registered into a model registry rebuilt for every resolution, and credential-gated providers only when a credential exists, so an id from an unconnected provider cannot resolve and then fail auth.

### Grades

Every chat model also has two groups of grades, each 0 to 10 on one scale across every provider. `gradesOf(row)` in `curated-models.ts` projects them as `{ global, provider }`, and the `models` tool, the model information card and the picks by need read them there.

- **The model itself** (`global`): overall, reasoning, coding and agent, written once per model family in `index.jsonc`, and the same on every provider that serves it. They come from Epoch AI's independent benchmark results (CC BY 4.0), through `runtime/scripts/models-catalogue/import-epoch.mjs`, and from the maker's own published results, marked maker-reported, until Epoch has the model. The family's reference speed is its speed on the maker's own API.
- **The model on this provider** (`provider`): power and speed, graded from Artificial Analysis's measurements; cost, from the row's price; and relative cost, computed at run time against the provider's other models. A plan row that costs $0 per token takes its relative cost from the maker's list price, so it says how fast the model uses the plan.

Each chat provider's file also says how it bills (`billing`: per token, by plan, or both, and what happens past a plan) and where its speeds come from (`speedSource`: measured on that host, the provider's own figure, or borrowed from another host). The catalogue publishes only its own grades, never a source's raw scores, and credits the sources in `rankingSources`, which the card shows. The picks by need (`cheap` for titles and summaries, `fast` for search ranking) read only the provider group. The rules for writing grades are in the `models-runbook` dev-skill.

### Superseded, removed and paused models

Beside its current rows a provider file carries `superseded` (a dropped id and the current row that replaces it, one step, on the same provider), `removed` (patterns for models withdrawn with no replacement, whose pins are dropped rather than moved) and `disabled` (rows paused whole, so they can come back unchanged). A saved choice follows a supersession on its own. Since v0.3.275 `bringModelRoutingCurrent` in `runtime/src/gateway/player-one-boot.ts` does it before anything can resolve a route: the boot awaits it ahead of the boot sequence, the plugins, the listener and the router's first prime, and it confirms the catalogue in hand, rewrites the config's pins, then moves the routing store's chains off superseded models. Each half is fail-open, and the router's prime and every catalogue refresh run the chain migration again.

Claude Sonnet 5.5 shows the rule at work. It succeeds Sonnet 5 where it costs the same: on Anthropic's own API, Anthropic on Vertex, OpenRouter and Vercel AI Gateway. Venice prices it higher, OpenCode Zen does not list it, and GitHub has not published its Copilot id, so those three keep Sonnet 5; Copilot gains a Sonnet 5.5 row once a Copilot account or GitHub's docs give its id.

### Request shape

A row also says how a request to it is shaped, so a new model's request quirk is a catalogue change rather than a release (v0.3.273, revision 177). The fields are `thinkingOff` (how an adaptive row sends the `off` and `minimal` levels: `disabled`, or `between_tools` with the highest effort that setting accepts), `refusedParams` (sampling parameters the model refuses), `refusedToolTypes` (versioned tool types it refuses), `thinkingBinding` (`prefix`: its thinking blocks are bound to the unedited conversation before them) and `signInClientVersion`, beside a provider's `signIn.clientVersion` (the client version the sign-in route asks for, never below the compiled-in floor). The strict read and the publish gate check each one, and a row from a catalogue published before them reads by the rules they replaced.

One module, `runtime/src/agents/pi-embedded-runner/anthropic-request-shape.ts`, turns those facts into the request on every path to an adaptive Claude row: a chat turn, a simple completion (the provider probe, titles, the spoken-reply summary) and the protocol proxies. What a row refuses is stripped or rewritten, with one log line per model and kind, rather than sent for a 400. The shaper also owns the thinking binding: every adaptive request to a binding model carries `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with the binding-controls beta, so an edit the runtime could not avoid costs the reasoning in that block rather than the request. `thinkingBlockBinding()` beside it is the one place that value is decided, and `PLAYER_ONE_THINKING_BINDING_MISMATCH=error` asks for the refusal instead, for tests. A custom provider's model, which the catalogue does not carry, takes its binding from any curated row naming the same model.

Whether thinking blocks are sent back at all is a separate switch. The built-in Claude routes (`anthropic`, `anthropic-vertex`, `amazon-bedrock`, `github-copilot`) strip them before dispatch (`dropThinkingBlockModelHints` in `runtime/src/agents/provider-capabilities.ts`), and `models.thinkingReplayByProvider` sends them back for the providers it names. It is off unless an operator sets it; [Providers](../operate/providers.md) covers turning it on.

### Context windows

A model is its provider plus its id, and one id can have a different context window on each provider that serves it. The context-window cache in `runtime/src/agents/context-cache.ts` is keyed by `contextWindowCacheKey(provider, id)`, and every reader asks `resolveContextTokensForModel` with the provider: config, then the catalogue, then that provider's cached window, and the bare id only when every provider that knows it gives the same window (v0.3.275, #589). A compiled `resolvedModel` per agent, so that display reports what dispatch decided, is #896 and still open.

## Choosing a model for a turn

Routing data is not configuration. Rules, model lists, the default chain, per-chat routes, provider order and unavailable-model flags are rows in `<state>/routing.db` in the state directory, written only by the runtime process. Changes apply from the next message, with no restart.

`resolveRoute` in `runtime/src/agents/routing/router.ts` is the only door: chat commands, auto-reply, the HTTP endpoint and the simulator all go through it. It returns a chain plus a `source` naming the tier that won, in this order.

1. `activation`: a temporary scoped route pushed by `routing.activate`. Live voice owns one of these.
2. `session`: the chat's own per-chat route.
3. `rule`: the ordered rule list, first match wins, a rule's conditions ANDed together.
4. `capability`: the built-in fallback. A run whose `scope` names a known role, such as `coding` or `reasoning`, routes to that role's agentic models with no rule written.
5. `default`: the catch-all chain.
6. `platform`: nothing configured, so the first provider's flagship: its `recommended` row, else its first `agentic` model. First provider is the operator's order on Admin > Providers (`/admin/providers`).

A `need` source sits between `rule` and `capability`: a background job that asks for a need (`cheap` or `fast`) and matches no operator rule gets the need tier's pick on the job's own account (`runtime/src/agents/routing/needs.ts`). The built-in default rules name those jobs; `routing.get` returns them as `defaultRules` with `overriddenBy`, and Advanced Routing lists them under Default rules with an Override button. The search ranker tries an operator rule, then the connected judgement model, then the fast pick (`chooseRankerModel`). Tiers 3 to 6 are filtered to connected, not-switched-off providers; the first two are not, being an explicit choice. A model pinned in the chat sits above all of this: the pin becomes the primary candidate and the resolved chain supplies its fallbacks.

The operator can also keep single models out of automatic use: the lower Not routable list on Agent Models (`routing_not_routable_models` in the routing store, written by `routing.model.setNotRoutable`, read by `routing.get` as `notRoutableModels`). A model there is never chosen by the default, a role, a need, Auto or a fallback (`model_not_routable` in `dropped`, so Simulate says so), and still serves when chosen on purpose: a pin, a chat's own route, the first model of a rule. `canon/model-routability.ts` holds the rule and composes it with the account's place in one function, `resolveRowRoutability`, which the router, the fallback walk and the `models.list` annotation all ask. `routing.set` refuses a chain that lists one as a fallback (`model_not_routable_in_chain`, non-regressive like the other diagnostics), and an agent's pin to one, or a job's model, asks the operator first (`models` action `ask_pin`, permission request kind `model-pin`; the yes is one grant, `agents/model-pin-approval.ts`).

Rule conditions are predicates: `agent`, `surface` (`ui`, `fold`, `cli`, `voice`, `extension`, `messaging`, `api`), `voice`, `task` (`job`, `flow`, `run`), `job`, `flow`, `channel` and `scope`. `scope` is the caller-declared purpose of a run (`auto-title`, `test`, `aa`, `subagent`, `flow-runtime`, `coding`, `reasoning`, `flowdown-lint`, `harness:<name>`), which an agent id cannot express: `passthrough` serves provider probes and search traffic at once, and chat titles resolve under the chat's own agent. A run carries both an agent and a surface, so a broad per-agent rule above a surface rule swallows that surface.

Admin > Agent Models (`/admin/models`) holds the default chain, Effort (`/admin/models/effort`), the rules and the default rules on Advanced Routing (`/admin/models/routing`), Simulate (`/admin/models/simulate`), which resolves a full context and reports the winning `source` (`need` included) and `matchedRuleId` without sending anything, and Web Search (`/admin/models/web-search`), which sets `tools.web.search.provider`. The runtime's own OpenAI-compatible surface at `/v1` runs a request as an agent's turn: a qualified `provider/model-id` in its `model` field overrides the route, and anything else leaves the choice to routing. The LLM endpoint at `/proxy/openai/v1` takes no route at all and runs exactly the model named. See [The LLM endpoint](../reference/llm-endpoint.md), [Voice](voice.md) and [Coding harness](coding-harness.md).

### Auto: the decision model picks a chat's model

A chat started on Auto (the picker's Auto row, sent as `sessionOverrides.autoModel` and stored as `autoModelPending`), or one whose route is an Auto pick (a rule or the default written `{ auto: true, models? }`, which the router reports as `autoPick` on a route from `rule`, `default` or `platform`), asks the decision model once, before its turn, which model and effort should run it. `runtime/src/agents/auto-model/` builds the question: the eligible models (connected, not ignored, `agentic: native`) listed once each by their catalogue family, each connected account's kind, and the routing table as text, with the prompt cut to 12,000 characters. It asks through the decision service (`runtime/src/judge/`), so whichever decision model is connected answers. The winner is pinned on the row the operator's provider order puts first, with `modelInitiatedBy: "auto"`, and the stored pin then goes through the ordinary checks. The effort answer only moves the level routing already sets for that model (the chain entry's `[level]`, else the agent, per-model, global and catalogue defaults), never replaces it (`auto-model/effort.ts`, operator, 2026-11-11): it lowers it to the model's `low` only when the decision model holds the request at least 0.9 likely to need little thinking (`AUTO_EFFORT_LOWER_MIN`), raises it to `high` or `max` when that is the answer, never moves it the other way, and otherwise keeps it; a model with one fixed level is left as it is. A failure, an option it was not given, or a winning probability under `AUTO_MIN_PROBABILITY` keeps routing's own model. Either way the chat records `autoModelAsked` and is not asked again. The `models` tool's `recommend` action reads the same inputs for an agent asked to find a model, and only recommends.

## Availability

"Do not use this" is an explicit operator act at three levels, each stored where its domain lives: an account switched off on its row, for a duration or until turned back on; an ignored model; a provider's enabled switch. The behavioural contract is `runtime/src/canon/RULES.md`.

Automatic states are never stored or cleared like operator intent. When several hold at once the reported verdict is the highest of: operator disable, agent disable, an injected fault from a drill, a deliberate usage cooldown, an automatic failure disable, a transient failure cooldown, then an OAuth refresh backoff. Every verdict is recomputed from durable state at read time, so a lapsing timer cannot fake a re-enable. A disabled account is still maintained by background refresh, and disabled and ignored entries stay visible and unusable, with the true reason at their own level.

## Failover

A provider's bare 404 with nothing but the reason phrase is classified as a missing model, which benches no account and lets the chain walk on; and when a terminal walk's attempts were all classified but disagree, the card names the real causes in canon's ranking, requested model first, rather than degrading to an unreadable-error verdict (#686).

Failover runs at two levels, and the account level is exhausted first. On any dispatch failure, every usable sibling account of that provider is tried, at credential resolution and at the prompt stage alike, before the walk moves to the next model in the chain. The exceptions are where another account cannot help: the provider is switched off, the operator switched the account off, or the failure is a model property such as context too small or model not found. A terminal OAuth refresh failure is a standing exclusion with no timer, lifted only by a reconnect; a drain error stops the walk, because nothing is usable while the runtime restarts.

A fallback is not a pick. The session's stored selection is promoted to the served model only when the failure was durable (`billing`, `auth`, `auth_permanent`, `model_not_found`); a transient fault leaves it alone, so the next turn re-resolves from the chain primary. Where routing goes around a model the operator chose, a displacement card renders every turn until they change it, carrying the ordered trace of the walk and one composed explanation. Routing past a model they ignored, or a provider they switched off, on a default selection is silent.

## Effort

Effort, the thinking level, is separate from model choice. `EffortLevel` runs `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `adaptive`, and each catalogue row declares the levels it supports and its default. Since September 2026 the level is also part of the route: every model entry in a chain may carry its own, written in brackets after the model, `provider/model[high]`, and the entry's level follows the entry, so a chain of a primary at `high` and a fallback at `medium` runs the fallback at `medium` when it answers. The same grammar serves the default chain, a rule's chain, an agent's own chain, a named list and a per-chat route, because one chain editor (`ui/src/components/ModelRoutingEditor.tsx`, entries parsed by `ui/src/lib/chainEntry.ts`) and one parser (the canon grammar, where `[default]` drops away and a bad token is refused at the write boundary with the vocabulary) serve them all.

Where a row starts is a catalogue policy in code, not a habit (`platformEffortFloor` in `runtime/src/catalog/curated-models.ts`, ruled on 2026-11-12: never default a row to its maximum or minimum level, and pick the middle when unsure). A row that has a rung above `high` starts at `high`; any other row starts in the middle of its own ladder, the upper middle of an even one, and never at its top or bottom rung while it has more than one, so a low, medium and high row starts at `medium`. `off` is an absence and `adaptive` a delegation, so neither is a rung, and a row that declares `adaptive` keeps it. The floor is a minimum and not an assignment: a row that deliberately starts higher keeps its own value. Catalogue revision 215 moved the 61 rows that started at their top rung down to the floor (43 from `high` to `medium`, 17 with a rung above `high` from `max` to `high`, and one from `xhigh` to `medium`), and left the twelve rows that offer only `low` and `high` at `high`, since they have no middle. A row that has to start at its top says why in its comment, and the `models-runbook` dev-skill has the rule.

The order is owned once, by `runtime/src/canon/thinking-precedence.ts`, a pure function over gathered inputs, and every attempt on every path asks it through `resolveAttemptThinking` in `runtime/src/agents/thinking-resolution.ts`: the main runner inside its fallback callback per candidate, cron per candidate, and the messaging reply path per attempt. The ladder is: a one-off level on the command; a phone turn's forced `off`, kept above the chat's level for now so a call never inherits `high` from the chat; the chat's own level (the composer chip, `/think`, a session override); the chain entry's level for the model being tried; the per-agent default (`agents.list[].thinkingDefault`, now one slot on every path); the per-model default and then the global default from Admin > Agent Models > Effort (`/admin/models/effort`); the catalogue default; and last the model's own list, which clamps with a notice and never changes. The resolver returns `{ level, source, requested?, allowed }`, reporting rather than throwing; the interactive-explicit error for a level a model cannot take stays with the callers that own a user, checked once against the primary before the walk. A swap to a different model clears the chat's own level, so the new model runs at its routing entry's level or its defaults; a patch that names a level together with the model keeps that level; re-picking the model the chat is already on changes nothing (ruled 2026-09-04, pinned in the `sessions-patch` suite).

The session state behind the composer chip, `whoami` and `sessions.patch` resolves the session's route the same way and reports the tier that answered (`thinkingLevelSource`), the rule when there is one, and the route's per-entry map; `chat.activity` and `chat.history` carry them, so the chip tags a route-set level as `route` beside the catalogue's `default`, and the model picker's rows show the level each model would land on, entry level first. `routing.test` returns, beside the route, an `effort` row per chain entry computed by the same ladder with no chat input, naming the model, the level, its source tier, the rule and the pre-clamp level when the model clamped it; the `routing` tool's `simulate` action passes those rows through as `{ route, effort, note }`, and the Simulate tab renders them as its Effort block. The `models` tool's `levels` action answers which levels one or more models accept, with each catalogue default and the configured default, without the catalogue, which is the read an agent makes before writing a level on an entry. A coding harness run through an operator's `harness:<name>` rule takes the level on that rule's entry (`runtime/src/agents/harness-model.ts`), clamped the same way and passed to codex as its thought level, with `high` when the entry carries none.

## Images

Admin > Image Models has two tabs, each its own route. Generation (`/admin/images`) sets `agents.defaults.imageGenerationModel`, which the `image_generate` tool falls back to when the caller names no model; it lists the catalogue's image-generation rows of every provider, greyed where the provider is not connected, plus the rows of a connected uncurated provider, marked imported. Vision (`/admin/images/vision`) sets `agents.defaults.imageModel.primary` from `models.purposes` (`image-description`): the model that describes an image an agent is sent when its chat model cannot see images. Automatic clears either setting, and the `models` tool's `set` writes the same keys. Image generation is billed per image. Generation runs on the provider's connection, through the seam, and so does transcription: a candidate whose connection cannot serve fails as an attempt with the plain sentence naming the Providers page and the next is tried, and the one adapter that does not use a connection, ChatGPT's Codex images, runs on the ChatGPT sign-in (`ImageGenerationProvider.auth`: `connection`, `sign-in` or `none`). Image description runs on a chat model through chat's dispatch, so a Claude or ChatGPT sign-in still describes images.

## Usage accounting

Accounting lives in its own durable `usage.db`. Each attributable call writes an append-only event and updates its daily rollup in the same transaction. Sources are `proxy-call`, `session-turn` and `system-call`, the last being work the installation does for itself, such as compaction. Only an `ok` outcome is billed into spend, so failed attempts stay inspectable without inflating totals.

Per-call events are kept for 30 days with a one-million-row backstop (`runtime/src/gateway/usage-db/schema.ts`); daily rollups are permanent. `usage.summary` serves totals and the per-model and per-agent breakdowns from rollups alone, with no transcript scan; `usage.log` pages the per-call rows. Admin > Usage (`/admin/usage`) renders the first over Today, the last 7, 30 or 90 days or All Time, its chart opening on Tokens, and its API calls tab (`/admin/usage/calls`) the second. Recording is best-effort: a failure there must never fail the turn. A turn a subscription or plan serves is recorded at $0 (`runtime/src/agents/account-plan-cost.ts`); figures recorded before that change stay the API-equivalent estimates they were, which the page's notice says.

## First run and connecting

A new installation asks for a provider before anything else. The web UI gates on `onboard.status`, which reports `hasCredentials` from the auth profile stores, the provider rows and the config's provider blocks; until that is true it holds on provider setup.

Setup is agent-first. The assistant connects, reorders and removes an API-key or custom provider through the `providers` tool, and sets provider order with the `routing` tool's `set_provider_order`; subscription sign-in and sign-out run in the browser, and no tool performs them. The pages are where accounts are seen, tested and reordered: cross-provider order sets which flagship the implicit default leads with, and dragging a provider's account cards sets the failover order.

## Model news

A catalogue revision can carry news for customers, which the catalogue keeps as a history of up to 20 items. `models.news` serves every item newer than a given revision. The UI keeps the newest revision the operator has seen in the `ui.prefs` bucket as `modelNews.seenRevision`, so the news shows once per operator across devices, in a **Model updates** box on the next page opened (`ui/src/lib/modelNews.ts`). Every way out of the box records the revision, and the write is echoed as `ui.prefs.updated`, closing it on other tabs and devices.

## Related

- [Configuration](../runtime/configuration.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Vault](vault.md)
- [Voice](voice.md)
- [Coding harness](coding-harness.md)
- [The LLM endpoint](../reference/llm-endpoint.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Providers](../operate/providers.md)
- [Models and providers](https://docs.1p.dev/parts/models/), the customer page this explains
