---
created: 2026-04-16
updated: 2026-04-16
---

# Prompt token estimator

Shared UI utility + actual-vs-estimate distinction for token counts displayed in the Prompt tab.

Location: `ui/src/lib/estimateTokens.ts`.

## Why a shared util

Three UI components (`PromptInspector.tsx`, `PromptTab.tsx`, `PromptConfigEditor.tsx`) each had their own `estimateTokens(chars)` using `Math.ceil(chars / 3.5)`. That ratio over-counts Claude tokens on English+markdown by ~15% -- operator reported 6.0k displayed for a ~5.1-5.5k real prompt. The triplication also meant any future fix would drift across files. Shared util introduced on 2026-04-16 (fourth slice); server-side `Math.ceil(chars / 3.5)` in `plugin/index.ts` prompt-inspect section computations bumped to `/4` in the same pass.

## Exports

```typescript
// Smarter: blends char- and word-based counts. Use when raw text is available.
// ~5-10% of real BPE on mixed markdown prose.
estimateTokensFromText(text: string | null | undefined): number

// Char-only fallback for aggregated totals. Anthropic's rule of thumb.
estimateTokens(chars: number): number

// "1.2k" / "520" display helper.
formatCount(count: number): string
```

Internals:

- `estimateTokens(chars)` -- `Math.ceil(chars / 4)`. Zero/negative returns 0.
- `estimateTokensFromText(text)` -- 55/45 blend: `Math.ceil((chars / 4) * 0.55 + words * 1.5 * 0.45)`. Chars carry slightly more weight so content without whitespace (long URLs, minified JSON) isn't undercounted.
- `formatCount(count)` -- `>= 1000` -> `${(count / 1000).toFixed(1)}k`, else `String(count)`.

## Ratio choice

`chars / 4` is Anthropic's published rule of thumb for English prose. Character budget varies by content mix:

| Content | Ratio (chars per token) |
|---|---|
| Pure English prose | 4-5 |
| Mixed English + markdown | ~4 |
| Code / JSON / markup | 3-3.5 |
| Single long word / URL | varies |

`chars/3.5` is closer for dense code-heavy content but overshoots for the prompts the Agency UI displays (system prompt + bootstrap + skills + tool schemas is mostly markdown + English prose). Using `chars/4` for both per-section aggregates and the char-only fallback gives the right ballpark; `estimateTokensFromText` refines it with the 55/45 blend where the raw text is retained.

## Actual vs estimate -- don't conflate

The capture system now surfaces real `inputTokens` + `outputTokens` from the Anthropic `usage` payload (via the plugin's `llm_output` hook -- see [Prompt Config System](../decisions/prompt-config-system.md)). Easy to assume the estimate is now redundant. It is NOT.

`inputTokens` from the provider = FULL LLM input:
- system prompt
- tool schemas
- conversation history
- current user message

The UI's "system prompt" display is just the system prompt body. Main agent with 81-message history on dev-host: actual `inputTokens` was 52,567; system prompt alone ~5.1k tokens. Replacing the per-section estimate with `inputTokens` would make totals look doubled relative to the visible breakdown -- user flagged this as "counting it all 2x" on first wiring.

The UI therefore keeps two distinct surfaces:

1. **Per-section estimates** (char/text-based): "system: X chars * ~Y tok". Describes what the UI is actually rendering. Adds up to match visible content.
2. **Actual "last turn" pill** (real `usage`): "last turn: Z tok in, W tok out". Green pill with tooltip explaining it includes conversation history not shown above.

Both are correct for what they claim; neither is derivable from the other.

## Effective input tokens -- three buckets

Player One forwards the Anthropic usage object as `{ input, output, cacheRead, cacheWrite, totalTokens }`. These are the post-caching buckets:

- `input_tokens` / `input` -- new uncached tokens this turn
- `cache_read_input_tokens` / `cacheRead` -- cached-from-prior-turn
- `cache_creation_input_tokens` / `cacheWrite` -- new this turn and being written to cache

All three are mutually exclusive per-token and all three contribute to what the LLM actually processed. **Effective input for display = `input + cacheRead + cacheWrite`.** Using `usage.input` alone gives tiny numbers when prompt caching hits (which is most turns on stable system prompts).

## Non-obvious facts

- **Polling a fresh capture can return pre-LLM state.** `llm_input` writes the capture BEFORE the LLM call (`capturedAt` set, `inputTokens: null`). `llm_output` updates it a few seconds later. A poller that returns as soon as `capturedAt >= startedAt` gets nulls. Wait 5-10s OR poll until `inputTokens != null`.
- **Server-side section estimator also uses `/4` now.** The `prompt-config.inspect` RPC computes per-section token counts plugin-side; updated from `Math.ceil(chars / 3.5)` to `/4` for consistency with UI rendering.
- **Three components import the shared util**: `PromptInspector`, `PromptTab`, `PromptConfigEditor`. When adding new prompt-display surfaces, import from `@/lib/estimateTokens` -- don't redefine.
- **`formatCount` is the display helper**, not a token function. Use it when showing either char or token counts.

## Files

- `ui/src/lib/estimateTokens.ts` -- util + JSDoc with semantics
- `ui/src/components/PromptTab.tsx` -- primary consumer
- `ui/src/components/PromptInspector.tsx` -- secondary consumer
- `ui/src/components/PromptConfigEditor.tsx` -- editor summary stats
- `plugin/index.ts` -- `llm_output` hook + `prompt-config.inspect` section computations

## History

- 2026-04-16 (fourth slice): Created. Replaced three local `Math.ceil(chars / 3.5)` copies in the UI with shared `/4` util; server-side estimator also bumped. Paired with `llm_output` hook wiring for real `usage` counts; UI shows estimate + actual as distinct pills to avoid conflation.
