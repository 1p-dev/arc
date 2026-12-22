---
created: 2026-03-06
updated: 2026-09-30
---

# Model Selector UI

Chat composer model selector with immediate switching, slash command palette, and effective model display.

Related: an internal note.

## Components

### ModelPickerModal (`ui/src/components/ModelPickerModal.tsx`)
Full-screen model picker extracted from AgentDetail. Multi-column layout (one column per provider), horizontal scroll, tier-based sorting, search in header bar. Takes `models` and `connectedProviders` as props from its host surface (AgentDetail, RoutingSection and friends), so its data comes from the caller's `useConnectedModels()` -- the auto-fetching default. Also exports the shared helpers `formatContextWindow`, `getModelFitStatus` and `isModelFresh` that the composer picker (`ModelMenuPopover`) reuses, plus `modelVersion` (exported, but consumed by `ProvidersSection.tsx`, not the composer). `sortModels` stays module-private to this file (used only by its own family sort).

### ModelMenuPopover (`ui/src/components/chat/ModelMenuPopover.tsx`)
Compact model picker in the chat composer. Renders as a `DropdownMenu` on desktop and as a flat `Drawer` bottom sheet on mobile, because nested side-opening submenus overflow a phone viewport (160px menu + 192px submenu will not sit side by side).

It subscribes with `useConnectedModels({ autoFetch: false })` and calls `ensureConnectedModelsFetched(gw)` from the open handler, so mounting the chip does not pull the roughly 120 KB `models.list`; the current-model label comes from a single-model lookup (`useSingleModelLookup`) instead. Clicking a row applies immediately through `ChatModelContext` (no slash-command turn). Rows whose context window cannot hold the current thread are disabled with a "Compaction Needed" badge using the same 1.15x margin as the server-side guard -- a no-round-trip UX hint, the server still refuses if one slips through. When runs land on a fallback the trigger shows an amber "Selected X, running on Y" warning sourced from `modelFallback`. Effort and fast-mode controls live in the sibling `EffortMenu` (the effort zone of the split chip), applied live via `sessions.patch`.

Superseded 2026-06-01: this replaced `ui/src/components/chat/ModelSelectorButton.tsx`, deleted in commit `0efd3590b`. Any reference to `ModelSelectorButton` is historical.

### SlashCommandPalette (`ui/src/components/chat/SlashCommandPalette.tsx`)
Floating command palette triggered by typing `/` in the composer. Commands grouped by category. Autocompletes on Tab/Enter only when no arguments typed -- so `/verbose on` + Enter submits, does not autocomplete.

### ChatModelContext (`ui/src/contexts/ChatModelContext.tsx`)
Context providing `activeModel` state and `selectModel()`. `selectModel(modelId)` applies the session-level override via `sessions.patch` on a live chat; on a not-yet-started chat it only records the choice and the first `agent` call carries it as `sessionOverrides`. `restoreModel(modelId)` sets `activeModel` (and the confirmed-settings ref) without applying, used by `AgentRuntimeProvider` on session load to restore server-side overrides. The same context also carries `activeEffort`/`activeFast`, `selectEffort`, `pendingApply`, `applyError` and `modelFallback`.

Superseded 2026-07-05 (commit `35d6ab14c`, patch-based chat settings phase 3a): selection used to send `/model provider/id` as its own chat message through a ref-wired send function from `AgentRuntimeProvider`, with a `displayText` mechanism that hid the provider prefix in the bubble (showing `/model claude-sonnet-4-6` instead of `/model anthropic/claude-sonnet-4-6`), and `restoreModel(provider, model)` restored overrides from the `providerOverride`/`modelOverride` fields of `chat.history`. What went away is the picker sending a `/model` chat turn; the wire mechanism is now `sessions.patch`. The `/model` command itself is still live for manual use -- it is listed in `SlashCommandPalette.tsx` and registered by the gateway (`commands-registry.data.ts`, `textAlias: "/model"`).

Exposes `effectiveModel` (session override > routed model > legacy per-agent `model` field > global default -- see the resolution chain section below) alongside `activeModel`.

### useConnectedModels (`ui/src/monitors/hooks.ts`)
Joins `models.list` + `onboard.status` (+ `config.get`) to show only models from connected providers. Catalogue rows stay broad; picker visibility is credential-gated UI-side from `onboard.status`.

There is ONE module-level snapshot (`connectedState`) with a subscriber set, so the composer picker and the settings / model-routing picker can never show divergent lists. `autoFetch` (default true) controls whether mounting kicks the shared fetch; the composer chip passes `false`.

The hook refetches on mount, gateway reconnect, `config.changed`, and whenever the retained catalogue revision has moved (below). For live debugging, the browser exposes `window.gatewayClient`, so the operator-scoped data can be checked with `gatewayClient.request("models.list", {})` and `gatewayClient.request("onboard.status", {})`.

Two provider-set subtleties live here and are easy to break:
- `PROVIDER_ALIASES` aliases `google` <-> `gemini` only. `google-vertex` is
  deliberately NOT aliased: it is a separate provider with Vertex service-account auth, and aliasing it lit up Vertex's full uncurated Gemini catalogue as "connected" on a `GEMINI_API_KEY`-only box.
- `CURATED_INJECTED_PROVIDERS` (`anthropic`, `openai`, `openai-codex`) are the
  keyless curated injections that must NOT light up the picker on their own. Every other keyless provider (Ollama Cloud, a custom local endpoint) still counts as connected.

### Retained model-catalogue revision (2026-07-22)

Both the composer picker and the main picker could stay stale after `providers.db` changed, while an ordinary page reload made the new providers appear. The pickers already shared one snapshot and listened for the gateway's `config.changed` signal, but those listeners only existed while a hook consumer was mounted. A provider change made while every picker was unmounted was therefore lost: when a picker mounted later the shared snapshot still looked loaded, so neither the auto-fetching main picker nor the composer chip's deferred `ensureConnectedModelsFetched` path asked for fresh data.

The invalidation token is now retained independently of picker mounts:

- `ui/src/gateway/modelCatalogRevision.ts` -- a module-level counter with
  `markModelCatalogChanged()` and `getModelCatalogRevision()`. Deliberately not an event listener, so it survives periods with no picker mounted.
- `ui/src/gateway/store.ts` -- the always-live gateway store bumps it in both
  `gatewayClient.onStatus` on `"connected"` (every successful connection, alongside `invalidateServerConfig()` and `invalidateWorkspaceList()`) and in the `gatewayClient.on("config.changed")` handler.
- `ui/src/monitors/hooks.ts` -- `fetchConnectedModels` reads the revision at
  request time, dedupes against `connectedInflightRevision`, and on success records `connectedSnapshotRevision = catalogRevision`. Both the `useConnectedModels` mount path and `ensureConnectedModelsFetched` compute `stale = connectedSnapshotRevision !== getModelCatalogRevision()` and refetch only when stale (or still `loading`). A catalogue change during an older in-flight request supersedes it through the pre-existing `connectedGen` generation guard.

This preserves the deliberate deferred catalogue load on the home and new-chat routes. Mounting the chat model chip still does not download the roughly 120 KB model list; opening it fetches only when the list has never loaded or its revision is stale. Both picker surfaces keep reading the same refreshed snapshot.

`refreshConnectedModels` (reconnect and `config.changed`) additionally calls `invalidateServerConfig()` itself, not just in `store.ts`, so the refresh is correct regardless of the order the two listeners fire in.

Regression coverage: `ui/src/test/connected-models-refresh.test.tsx` loads the snapshot, unmounts every consumer, changes the provider set plus the retained revision (`markModelCatalogChanged()`), mounts a consumer again and asserts the new provider's model appears without a page reload. Full detail: an internal note (`model picker retained catalogue revision`).

### Provider Families

`ui/src/components/modelProviders.ts` groups raw provider ids into display families (`PROVIDER_FAMILIES`, in display order). Do not collapse distinct billing/auth types into the same family: direct OpenAI API (`openai`, per-token) and ChatGPT subscription (`openai-codex`, OAuth/plan-billed) must display separately even when they share `gpt-5.x` model ids. Kimi mirrors that split: `kimi`/`kimi-code`/`kimi-coding` (plan-billed) versus `moonshot` (per-token). Variants of the same product DO collapse: `google` + `gemini` + `google-vertex` into "Gemini", `ollama` + `cloud-ollama` into "Ollama".

## Dropped curated rows and allowlist repair

A dropped curated id must not appear as a synthetic “manual only” row with an unknown window. `buildAllowedModelSet` refuses missing ids of curated providers in allowlist keys and fallbacks; only current rows and their dated snapshots pass. Uncurated providers retain config-only extension behavior. This is a gateway fix, not a UI freshness filter.

`model-routing-check.ts` migrates `agents.defaults.models` and each agent's `models` keys through the catalogue successor, keeping existing successor settings ahead of migrated ones. A curated-provider key without a successor is removed; an uncurated-provider key is untouched. Config value repair alone does not fix phantom rows because the map's keys are themselves model references. See an internal note for transactional route and lazy pin repair.

## Model config fixes

Setting a model via Settings or per-agent AgentDetail triggered legacy migration `agent.model-config-v2` which converts string `model` to `{ primary, fallbacks }` AND creates a `models` (plural) catalog entry.

Fix: always send model in object form `{ primary: "..." }` via `config.patch` to bypass the migration. `config.patch` runs `applyLegacyMigrations`; `agents.update` writes directly without migrations.

### ModelsSection (`ui/src/components/settings/ModelsSection.tsx`)
Settings page component managing `agents.defaults.model` with primary + fallback list. Uses `config.patch` with object form.

### Effective model resolution chain
`ChatModelContext.tsx` computes `effectiveModel = activeModel ?? routedModel ?? agentModel ?? defaultModel`, i.e. in priority order:
1. **Session override** (`activeModel`) -- set via the composer picker / `sessions.patch`.
2. **Routed model** (`routedModel`) -- the Model Router's resolution for this agent, from `routing.test` with `{ agentId }` context. This supersedes the old per-agent config field.
3. **Legacy per-agent `model` field** (`agentModel`) -- read from the agents monitor list (`agents.find(a => a.id === agentId)?.model`); the in-code comment marks it a fallback for older payloads only ("the agents monitor used to carry a per-agent model from config; routing.test supersedes it").
4. **Global default** (`defaultModel`) -- `routing.test` with an empty `{}` context (the router's implicit default), NOT `agents.defaults.model` read directly from config.

Both `routedModel` and `defaultModel` come from `routing.test` (a pure simulation of the live resolution), refetched on `config.changed`, `routing.event` (excluding per-message `route.resolved` noise) and gateway reconnect. The router is the authority; see an internal note.

## Model freshness filtering (retired 2026-06-03)

Curation now lives at the GATEWAY, not in the UI. The player-one-models plugin curates `anthropic` / `openai` / `openai-codex` / `xai` / `google` / `cloud-ollama` / `zai` / `moonshot` / `kimi` via `suppressBuiltInModel` -- nine registered hooks (`plugin/extensions/player-one-models/index.ts`, which logs `all 9 curated suppression hooks registered`; the xai/zai/moonshot/kimi hooks are additionally auth-gated) -- so `models.list` already returns the curated set. All UI-side freshness and allowlist stopgaps were removed deliberately in commit `8a20447fb` so the picker shows EXACTLY what the gateway returns and a curation gap stays visible instead of being masked. `FRESHNESS_RULES` in `ModelPickerModal.tsx` is now an empty array and `isModelFresh()` is a no-op that always returns true; it is kept exported (and still imported by `ModelMenuPopover`) only so call sites did not need touching. OpenRouter is not yet gateway-curated; when it is, curate it in player-one-models rather than reintroducing a UI allowlist.

Historical detail on the retired UI rules, kept for archaeology: per-provider regex rules, first match wins, `true` = keep and `false` = hide, models with no matching rule kept by default. OpenRouter audit: ~280 models, ~115 kept (latest flagships), ~165 removed (superseded, old gen, niche). Providers with rules: `anthropic`, `openai-codex`, `xai`, `openrouter`, `google`, `google-vertex`. Google frontier models kept: Gemini 3.x (all), Gemini 2.5 Pro/Flash/Flash Lite GA; blocked: Gemini 1.5, 2.0, dated 2.5 previews, Live models. The OpenRouter Google regex used `gemini-3` (not `gemini-3.1`) to include Gemini 3.0 models. xAI rules (2026-03-24): keep grok-4.20 (beta reasoning/non-reasoning), grok-4.1 (fast variants), grok-code; remove grok-4 base, grok-4-fast, grok-4-0709, grok-4-fast-non-reasoning, multi-agent models.

### GCP toggle (retired 2026-06-03)

A cookie-backed checkbox (`agency-show-gcp`, off by default, same cookie pattern as `DevModeContext.tsx`) used to sit in the model picker header and filter out all `google-vertex` models before the freshness rules applied. It went with the rest of the UI stopgaps; the cookie no longer exists anywhere in the tree. Vertex visibility is now purely a matter of whether the provider is connected (see the `PROVIDER_ALIASES` note above).

## Reasoning extraction from tagged text

`parseAssistantTaggedText()` in `ui/src/lib/sanitize-text.ts`: extracts `{"type":"thinking","thinking":"..."}` JSON blocks and `<think>...</think>` blocks as reasoning; strips `<final>` tags (keeping inner content). Used by `ui/src/lib/message-converter.ts` when assistant content is a plain string, so reasoning appears in the collapsible activity group instead of leaking as raw tags. `sanitizeAssistantText()` also strips `<final>` for session previews.

## History
- 2026-03-06: Model selector, slash palette, immediate switching, useConnectedModels
- 2026-03-06: OpenRouter freshness audit (~280 models reviewed)
- 2026-03-06: Model config fixes (object form bypass), effective model display, ModelsSection
- 2026-03-23: Google/google-vertex freshness rules; GCP toggle (cookie-backed); reasoning extraction from `<final>`/`<think>` tags; OpenRouter gemini-3 regex fix
- 2026-03-24: xAI freshness rules tightened (keep grok-4.20/4.1/code, remove old grok-4 variants and multi-agent models)
- 2026-03-27: Session-level model override restore -- restoreModel() for /model overrides persisted in chat.history
- 2026-06-01: `ModelSelectorButton` replaced by `ModelMenuPopover` (desktop dropdown / mobile drawer)
- 2026-06-03: UI freshness rules and the GCP toggle retired -- the gateway (player-one-models plugin) is the sole curator
- 2026-06-25: Split OpenAI API and ChatGPT subscription display families and
  recorded the live client debugging path through `window.gatewayClient`.
- 2026-07-05: Model selection moved from `/model` slash-command turns to `sessions.patch`
- 2026-07-22: Retained model-catalogue revision (`modelCatalogRevision.ts`) so a provider change made while every picker was unmounted still refreshes on next mount or picker-open, without giving up the deferred ~120 KB catalogue load
- 2026-07-24: Doc reconciled against the tree -- retired mechanisms relabelled as history
- 2026-07-24: Corrected against code -- effective-model chain now states the `routing.test`-sourced routed model and empty-context default (legacy per-agent field is only a fallback); gateway curation enumerated as nine `suppressBuiltInModel` hooks (added cloud-ollama/zai/moonshot/kimi); `ModelPickerModal` exports fixed (`sortModels` is module-private, `modelVersion` feeds `ProvidersSection`); clarified the `/model` command is still live although the picker no longer sends a `/model` turn
