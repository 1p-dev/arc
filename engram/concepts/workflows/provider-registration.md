---
created: 2026-03-09
updated: 2026-03-13
---

# Provider Registration (UI)

When adding a new LLM provider to the Settings UI, four files must be updated:

1. **`ProviderSetupScreen.tsx`** -- add to `PROVIDERS` or `API_KEY_PROVIDERS` array (env var name, placeholder)
2. **`ProvidersSection.tsx`** -- add to `PROVIDER_DISPLAY`, `PROVIDER_TO_SETUP_ID` mapping
3. **`ModelsSection.tsx`** -- add to `PROVIDER_DISPLAY`, `PROVIDER_COLOR`
4. **`ModelPickerModal.tsx`** -- add to `PROVIDER_DISPLAY`, optionally add `FRESHNESS_RULES`

## Model freshness filter

`ModelPickerModal.tsx` has a `FRESHNESS_RULES` array: per-provider regex rules where first match wins. `true` = keep, `false` = hide. Models with no matching rule are kept by default. Server-side equivalent is `live-model-filter.ts` using `isModernModelRef()`.

## Drag + button interaction

Buttons inside `draggable` elements need `stopPropagation` on both `onClick` and `onMouseDown` to prevent drag handlers from capturing click events.

## OpenRouter model freshness audit (2026-03-06)

Expanded `FRESHNESS_RULES` for `openrouter` provider to cover ~280 models. ~115 kept (latest flagships per provider), ~165 removed (superseded, old gen, niche RP/community). Key providers covered: Anthropic, OpenAI, Google, Meta, DeepSeek, Qwen, Mistral, x-ai, Cohere, MiniMax, and others. Rules need updating as new model generations release.

## History
- 2026-03-06: OpenRouter model freshness audit (~280 models reviewed)
- 2026-03-09: Created from xAI provider addition session
