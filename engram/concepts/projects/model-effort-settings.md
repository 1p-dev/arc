---
created: 2026-07-24
updated: 2026-09-30
---
# Model Effort Settings

Effort (the "thinking level") is a single value with one owner per layer: the curated catalogue owns what each model can do and where it starts, config owns the instance-wide defaults, and the session store owns an explicit per-chat override. The gateway is authoritative for both the resolved value and its provenance; the UI and the agent tools only display what the gateway resolves.

Related: an internal note, [[model-selector-ui]], an internal note.

## Precedence

The canonical order is `runtime/src/canon/thinking-precedence.ts`, with inputs gathered per attempted model by `resolveAttemptThinking` in `runtime/src/agents/thinking-resolution.ts`. Main turns, messaging replies, cron and simulations use the same rule. The old per-agent/display/dispatch divergence was repaired, not an open July exception.

Precedence is one-off command level, explicit command/phone forced-off input, chat override, attempted chain entry's level, per-agent default, per-model default, global default, then catalogue default. The selected model's supported levels clamp the answer with provenance and a notice. Phone forced-off stays above the chat level by decision; on an always-thinking model it still clamps to the model's lowest valid level.

A chain entry can carry `provider/model[high]`; the level follows that entry on fallback rather than inheriting the primary's. The canon grammar is shared by every chain editor; `[default]` clears the entry level. A model switch clears the old chat effort unless the same patch supplies a new level; re-picking the current model is a no-op. Explicit interactive unsupported-level rejection remains at the caller boundary, not inside the pure resolver.

`chat.activity`, `chat.history`, `sessions.patch` and `whoami` expose effective level and `thinkingLevelSource`; the picker uses each candidate's route-entry level before its defaults. `routing.test` and the Simulate tab show the same per-entry ladder without chat inputs. `models levels` reports accepted and configured levels without loading the entire catalogue. See [models subsystem](../../../docs/technical/subsystems/models.md) and an internal plan.

## Catalogue defaults

The provider JSONC row owns supported levels, provider-native behavior and Player One's fresh-session default; `curated-models.ts` is the typed reader. `native` and `default` are not interchangeable. Current adjustable flagship rows start at high, superseding the July medium-default policy recorded in the dated events. A background cheap/fast pick uses `pickEffort`, not the interactive default.

Opus 5.5 has always-on adaptive thinking: no off or minimal, and forced tool choice is refused. An off request clamps to low. The September 22 note's Sonnet 5 exception was correct then; current Sonnet 5.5 has superseded it and its live row must be consulted rather than carrying the predecessor's off behavior forward. GPT-6 API and Codex rows distinguish native medium from Player One high, with surface-specific ladders. Codex Ultra is a subagent mode, not a model reasoning level; the old GPT-5.6 ultra-row rule is retired.

Snapshot matching must not let a newer prefix-extending model inherit an older row's incompatible request controls. Supported effort, sampling refusals, forced-tool restrictions and thinking-binding controls feed the central Anthropic request shaper on chat, simple-completion and proxy surfaces. Read [models-runbook](../../../dev-skills/models-runbook/SKILL.md) for the authoring contract. Runtime reasoning replay remains separately gated as described in an internal note. Amazon Bedrock Converse rows send their level through a per-row mechanism (`compat.bedrockReasoning`: `reasoning-config`, `reasoning-effort` or `reasoning-object-effort`) written by `bedrock-request-shape.ts`, with the default written out at every level and an unsupported field ignored silently by some models; see an internal note.

## The Effort settings tab

The Agent Models settings page gained a dedicated Effort tab at `/admin/models/effort`. The route contract is `ui/src/components/settings/model-tabs.ts`, which exports `MODELS_SUB_TABS`, `modelsSubTabFromWildcard`, `modelsSubTabPath` and `modelsSubTabDescription`. There are four tabs; `/admin/models`, `/admin/models/routing` and `/admin/models/simulate` are preserved exactly. In `MODELS_SUB_TABS` the order is Default, **Effort**, Advanced Routing, Simulate, so Effort renders second even though it was the fourth tab added.

The tab is not a separate page: `ui/src/components/settings/RoutingSection.tsx` reads `subTab = modelsSubTabFromWildcard(wildcard)` and renders `{subTab === "effort" && <DefaultEffortCard connectedModels={connectedModels} />}`. The card itself lives in `ui/src/components/settings/DefaultEffortSection.tsx` (about 518 lines).

Behaviour:

- Writes only `agents.defaults.thinkingDefault` or `agents.defaults.models[ref].params.thinking`. Config keys and precedence were unchanged by the move.
- Reads via `config.get`, writes via `config.patch` with `acknowledged_skills_loaded: true` and a fresh `baseHash` re-read immediately before the patch.
- Subscribes to `config.changed` and reloads, so a Site Assist or external tool edit appears without a page refresh.
- There is no Save button.
- The per-model picker offers only connected models with `hasAdjustableEffort(m.effort)` (`ui/src/lib/effort.ts`: `levels.length > 1`) that are not already in the override list. It is searchable across display name, raw name, provider, family label, `provider/model` ref and tagline; grouped by `groupModelsByFamily`; sorted recommended-first within each family; and each row shows the friendly name, the exact `provider/model` reference, the catalogue default and the supported levels. Existing and stale overrides remain removable.

## Session-level effort

`runtime/src/agents/tools/models.ts` `action: "switch"` changes a session's thinking level through the gateway-owned `sessions.patch` path. `thinkingLevel` is accepted independently or alongside `model`, so a combined model-and-effort change is atomic. `thinkingLevel: "default"` clears the session override. `action: "list"` exposes the model-specific supported set as `effort.levels`, and `current` carries the session's effective `thinkingLevel`, its override provenance and `fastMode`. Existing model-only calls remain valid.

Explicit tool writes set the `sessions.patch` option `rejectUnsupportedThinkingLevel`. In `runtime/src/gateway/sessions-patch.ts` the reconcile block runs when the patch touches `thinkingLevel` or `model`; if `reconcileThinkLevel` changed the level and `rejectUnsupportedThinkingLevel === true` and `"thinkingLevel" in patch`, the patch is rejected with `thinkingLevel X is not supported by <provider>/<model> (use a|b|c)` before the session store changes. Every other session-patch caller keeps the established clamp-and-notice policy for inherited or non-strict effort changes. That touch guard (`patchTouchesEffort = "thinkingLevel" in patch || "model" in patch`) exists so an unrelated patch (a label rename, `fastMode`, `sendPolicy`) never rewrites a pre-existing out-of-spec level or emits a spurious "Thinking level set to X" agent event. `model` is one of the two triggers rather than a suppressor: a model switch is included precisely because it can make an inherited level out-of-spec, so the `"model" in patch` disjunct adds a reconciliation case and must not be removed.

Session-level `models.switch`, model routing, dispatch, the main chat picker and per-route effort were deliberately left alone by the Effort tab and instance-default work.

## Instance-wide defaults from the agent

`runtime/src/agents/tools/models.ts` exposes four actions: `list`, `switch`, `effort_defaults`, `set_effort_default`.

- `effort_defaults` reads the global default and the enriched per-model overrides without exposing unrelated config.
- `set_effort_default` sets the global default when `model` is omitted, or a per-model default when `model` is supplied. `thinkingLevel: "default"` clears the relevant field.
- Validation order in `executeSetEffortDefault` matters: the level is checked against `THINKING_LEVELS` first, then (when a model was named) `models.list` is fetched and `resolveCatalogModel` canonicalises the ref, then the requested level is checked against that model's live `effort.levels`. Ambiguous bare ids and unsupported levels fail before any `config.get` or `config.patch`.
- A stale override can still be cleared after its model leaves the catalogue: on `unknown_model` *and* `clear`, the tool falls back to `config.get` plus `resolveConfiguredOverrideRef` to find the configured ref.
- These actions do not change routing or the calling session's override.

`runtime/assets/skill-data/ui-models/SKILL.md` and `runtime/assets/skill-data/config-routing/SKILL.md` carry the operator-facing guidance. `config-routing` adds the rule that an effort change is a separate write: never silently change instance effort when the operator asked only for a route change, and read back both `list` and `effort_defaults` afterwards because route simulation proves the chain, not its effective effort.

The force-loaded `nano-misc` skill tells an agent that when the operator is frustrated or the problem remains unsolved it may offer a higher thinking level: check the current model's levels with `models({ action: "list" })`, ask permission, then `models({ action: "switch", thinkingLevel: "<level>" })` only after agreement. Repo source is `runtime/assets/skills/nano-misc/SKILL.md` (last bullet but one). Note that the deployed volume copy at `.docker-files/volumes/openclaw/skills/nano-misc/SKILL.md` is untracked and stale, and does not contain this line; do not verify skill content against the volume.

## Gateway-authoritative value and provenance

A live check on 2026-07-22, with no global default, one ChatGPT model set to `max` and another set to `medium`, found the persisted config correct but every row in the chat picker showing the current model's `max`, and switching models left the effort chip at `max`. The UI had only the effective session level and no provenance, so it treated an inherited default as an explicit session override. A model-only `sessions.patch` response returned the raw session entry rather than the newly resolved effort, so the chip could not correct itself immediately.

The fix made the gateway authoritative for both value and provenance:

- `models.list` and `models.get` stamp each row with `configuredEffort` via `withConfiguredEffort` in `runtime/src/gateway/server-methods/models.ts`, which calls `resolveThinkingDefault` per row. The field is declared on `ModelCatalogEntry` in `runtime/src/agents/model-catalog.ts`.
- `chat.activity` and legacy `chat.history` return `thinkingLevelIsOverride` alongside the level (`runtime/src/gateway/server-methods/chat.ts`, both call `resolveSessionThinkingState`).
- `sessions.patch` returns a `resolved` block with `modelProvider`, `model`, the effective thinking level and `thinkingLevelIsOverride`, and its `sessions.changed` event carries `effectiveThinkingLevel` plus `thinkingLevelIsOverride` (`runtime/src/gateway/server-methods/sessions.ts`).
- `resolveSessionThinkingState` is the shared helper that owns the precedence calculation, so there is one implementation rather than one per surface.

On the UI side, `ui/src/lib/effort.ts` `displayedModelEffort(activeLevel, activeLevelIsOverride, spec, configuredDefault)` passes `activeLevel` through only when `activeLevelIsOverride === true`, otherwise falling through `landingEffort` to the model's `configuredEffort`. `ui/src/components/chat/EffortMenu.tsx` renders nothing at all when `hasAdjustableEffort(spec)` is false. Current policy clears the chat effort on a different-model switch unless the patch supplies a level too; an inherited session displays the candidate's route level or resolved default. The July sticky-effort behavior is historical. `ui/src/contexts/ChatModelContext.tsx` prefers `payload.resolved.thinkingLevel` / `thinkingLevelIsOverride` and keeps a compatibility fallback to `entry.thinkingLevel` for older gateway payloads.

The agent-facing tools report the same thing. `runtime/src/agents/tools/whoami.ts` and the `models` tool both emit `thinkingLevel` and `thinkingLevelIsOverride`, sourced through `getResolvedSessionEffort` in `runtime/src/agents/tools/session-effort.ts`, which calls `chat.activity` and leaves `isOverride` as `null` on older gateways that do not return provenance. `providers_info` deliberately stays provider/account-only, because it has no model selection to which an effort value could truthfully apply.

## Catalogue must not be narrowed by config

`agents.defaults.models` may extend model configuration but must never narrow the selectable curated catalogue or resurrect dropped curated ids. Superseded keys migrate to successor keys with the successor's existing settings taking precedence; only uncurated providers can gain config-only synthetic rows. The rule is stated at `runtime/src/agents/model-selection.ts` around the `buildAllowedModelSet` doc comment: "Those entries can extend the gateway catalogue, but must never narrow it." A curated dispatch snapshot is merged into the configured catalogue and deduped, so the merge is a no-op on a config that still carries curated rows and supplies them on one that does not.

Confirmed live on 2026-07-22 by a dedicated gateway test: `models.list` returned every curated ChatGPT model while `agents.defaults.models` contained only one configured row, a disposable session accepted and persisted a switch to another catalogue model, and typed Trash cleanup was verified.

## Control-plane write budget

`runtime/src/gateway/control-plane-rate-limit.ts` exports the frozen `CONTROL_PLANE_WRITE_RATE_LIMIT = { maxRequests: 10, windowMs: 60_000 }`. The allowance was raised from three to ten on 2026-07-22, because the Effort tab and the `models` effort actions each spend from it.

- The budget is shared by `config.patch`, `config.apply` and `update.run` (`CONTROL_PLANE_WRITE_METHODS` in `runtime/src/gateway/server-methods.ts`).
- It is a fixed window keyed by `resolveControlPlaneRateLimitKey`, which is `"<deviceId>|<clientIp>"`, falling back to appending `conn=<connId>` only when both parts are unknown.
- The 11th write in the window is refused with `ErrorCodes.UNAVAILABLE`, `retryable: true`, `retryAfterMs`, and `details.limit` rendered as `"10 per 60s"` from the same exported constant that enforces it, so the metadata cannot drift from the enforcement.

## Live verification gotchas

- **Do not poll live `sessions.list` with its broad `search` option.** `listSessionsFromStore` projects every gateway row before applying `search` and `limit`; rows without a stored runtime model call `resolveRoute`, and each resolution broadcasts `route.resolved` to every connected UI socket. The 2026-07-22 probe produced thousands of identical default-route frames in milliseconds. Use `session_index.search` for discovery, then a pre-projection `sessions.list` filter such as exact `label` or `agentId` only when the assertion needs gateway row fields. The reusable warning and safe recipe live in `dev-skills/router-testing/SKILL.md` (around line 261).
- If a terminated TSX wrapper leaves children behind, stop only `node.exe` processes whose command line contains the exact disposable probe path.
- **Unresolved harness symptom.** A combined gateway test invocation repeatedly timed out after its worker process disappeared while the wrapper remained alive, including under the serial low-memory profile. This must not be reported as a product-test pass. Continue with smaller direct Vitest invocations, and record the confirmed cause and reliable command in `router-testing` once isolated.

## Verification surface

Use the focused canon/attempt-resolution, catalogue-effort, session-patch, model-levels and UI effort suites for behavior changes. Follow [models-runbook](../../../dev-skills/models-runbook/SKILL.md) and the current testing router, not the retired /plugin commands in July history. This documentation reconciliation runs no code build or suite.

## Open items

- The stopped GPT picker investigation (2026-07-20) remains unexplained. A reported GPT selection failure showed no GPT provider attempt in the raw transcript: the inspected session began directly on Opus, contained no model-fallback system entry, and its stored model override was `null`. That evidence does not show GPT-5.5 or GPT-5.4 being unavailable; it indicates the selected GPT value was discarded before provider dispatch. The operator stopped the investigation there, so no cause was claimed and no code changed.
- The former per-agent precedence divergence is resolved by the shared canon ladder; do not recreate a second precedence table in a tool or display.
- Historical `ultra` tool-enum drift is not a current model requirement: Codex Ultra is not an effort level.

## History

- 2026-07-24: Folded the 2026-07-20, 07-21 and two 07-22 inbox notes into this doc. Verified against the tree and corrected the GPT effort default from `high` to `medium` (superseded 2026-07-21 by `b0b6ad2ed`), corrected the Effort tab's position in `MODELS_SUB_TABS` from fourth to second, and recorded the per-agent precedence divergence between the advertised contract and `auto-reply/reply/model-selection.ts`. Full verbatim detail is in an internal note, `21.md` and `22.md`; the originating catalogue refresh is in an internal note.
- 2026-07-24: Corrected the session-level reconcile rationale, which had inverted the code. The touch guard restricts reconciliation so unrelated patches never rewrite an out-of-spec level or emit a spurious "Thinking level set to X" event; the `"model" in patch` disjunct is a trigger, not the anti-spurious-event guard, so it must not be deleted (`sessions-patch.ts` lines 489-498). Also added the focused rate-limit test command (`server-methods.control-plane-rate-limit.test.ts`) so the control-plane write budget section is verifiable like the others.
