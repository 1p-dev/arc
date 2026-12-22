# Guard `/model` switch against context-window underflow

**Issue**: old tracker #67 — related: old tracker #66 (session-state divergence triggered by the cascading failure this patch prevents).

**Patch (earlier fork)**: `[patch] feat(commands): refuse /model switch when candidate context window can't hold the thread`.

## Problem

A user can type `/model <provider>/<model>` (or pick a model in the chat composer, which sends the same directive) on a long thread whose accumulated input tokens exceed the candidate model's context window. The directive handler accepts the switch unconditionally; the next agent run dies inside the runtime with a context-overflow error, and the session is left in a broken state that cascades into the four-surface recovery work tracked in #66.

The root user action (`/model X`) should not be the trigger that puts a session into an unrecoverable state. The user has no way to know which models are "too small" for their thread.

## Fix

In the directive-handling persistence path, run a fit check on the candidate model **before** calling `applyModelOverrideToSessionEntry`. When the candidate's known context window can't hold the current thread plus a 15% safety margin, refuse the switch and emit a clear refusal as a system event in chat.

Cache lookup (`MODEL_CONTEXT_TOKEN_CACHE`) is the source for the candidate's window. Cache misses (first-touch on a never-used model) are allowed: refusing on first-touch would block legitimate switches to models the runtime hasn't profiled yet. The actual LLM call surfaces a clearer error if the window really is too small.

Safety margin = **1.15x**: refuse when `required * 1.15 >= contextWindow`. Leaves ~15% headroom for one reply + system prompt additions per run. Tunable via the `MODEL_FIT_MARGIN` constant.

## Files

| File | Change |
|---|---|
| `src/sessions/model-fit-check.ts` | New module: `assertSessionFitsCandidateModel`, `formatModelFitRefusal`, `MODEL_FIT_MARGIN`. Pure: takes a session entry + candidate (provider, model, known ctx window) and returns `{ ok: true } \| { ok: false; refusal: { kind: "MODEL_TOO_SMALL"; candidate; candidateContextWindow; required } }`. |
| `src/sessions/model-fit-check.test.ts` | Unit tests covering: fresh session passes, fitting window passes, too-small refused, margin boundary refused, unknown window allowed (lenient on cache miss), zero window allowed. |
| `src/auto-reply/reply/directive-handling.persist.ts` | Inside the `if (modelResolution.modelSelection)` block in `persistInlineDirectives`, call `assertSessionFitsCandidateModel` with `lookupCachedContextTokens(candidateModel)` as the candidate window. On refusal: skip `applyModelOverrideToSessionEntry` entirely and emit a system event with `contextKey: "model-refused:<provider>/<model>"`. On success: apply the override as before. |
| `src/auto-reply/reply/directive-handling.model.test.ts` | New `describe("persistInlineDirectives /model context-window guard (old tracker #67)")` block with four integration tests: refusal path emits the event + leaves overrides unset; fitting candidate applies the override; fresh session (no `inputTokens`) is allowed; unknown candidate window (cache miss) is allowed. |

## What this patch does NOT do

- **Does not guard `sessions.patch` RPC.** Player One's bundled TUI and web UI use the `sessions.patch` RPC (in `src/gateway/sessions-patch.ts`) to switch models — that path is unguarded by this patch. Player One's UI does not use that RPC (it goes through `chat.send` → directive parser), so this isn't load-bearing for 1p. Adding a parallel guard there is a straightforward follow-up.
- **Does not suggest fitting models.** The refusal message is informative ("this thread is ~180k tokens; that model's window is 128k") but doesn't enumerate alternatives. Picker UX surfaces fitting models — the operator picks one and re-tries. A catalogue-aware suggestion list is a follow-up.
- **Does not enforce on unknown windows.** Issue #67's AC3 says "missing → refuse"; this patch is lenient (allow on cache miss) to avoid blocking first-touch switches to never-used-before models. Tighten by replacing the `ctx <= 0` early-return in `assertSessionFitsCandidateModel`.

## Companion UI changes

Same PR ships UI changes that mirror the server's enforcement at picker time:

- `ui/src/components/ModelPickerModal.tsx`: always-visible context-window pill (with "?" fallback for catalogue gaps), `MODEL_FIT_MARGIN`-aware hard-disable for too-small candidates with caption "Too small for this thread", thread-size banner at the top of the picker, fit-status sort (fitting models first per provider).
- `ui/src/components/chat/ModelMenuPopover.tsx`: parity hard-disable in the compact composer dropdown, context-window included in the per-row badge.
- `ui/src/components/assistant-ui/thread/composer.tsx`: reads `inputTokens` from the current `useAgentSessions(agentName)` row matching the composer's sessionKey, passes as `currentSessionTokens` to the popover. Lookup misses (deep-archive sessions, sub-agent routes) degrade gracefully — the prop falls back to `undefined` and the picker just drops the disable hint. The server-side guard remains the source of truth.

The 1.15x margin and the lookup field (`inputTokens`) are kept in sync between client and server. Anything important enough to refuse must agree on both sides; otherwise the picker shows a model as "OK" only for the server to refuse it, or vice versa.

## On upstream rebase

- If `persistInlineDirectives` is restructured, re-apply the guard call inside the model-directive block, **before** `applyModelOverrideToSessionEntry`. The structure assumes `resolveModelSelectionFromDirective` has already produced a candidate (provider, model) — patch sits between the resolve and the apply.
- If `lookupCachedContextTokens` is renamed or moved, re-target the import. If the cache is restructured to be per-provider+model (rather than just per-model), update `assertSessionFitsCandidateModel`'s `candidateContextWindow` lookup at the caller site.
- If upstream lands a model-fit check natively (catalog-aware, suggestion-producing), drop this patch and adopt upstream's structured error shape on the UI side.
