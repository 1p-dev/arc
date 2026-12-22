---
created: 2026-03-25
updated: 2026-03-25
---

# Default Model Mismatch on Onboarding

**Status:** Fixed (2026-03-25)

## Problem

When a user connects a non-Anthropic provider (OpenAI, OpenRouter, Google, xAI), agents fail because the default model is hardcoded to `anthropic/claude-opus-4-6`. Three separate onboarding flows had the same gap, plus a stale-model bug on provider switch.

## Root cause

`ops/deploy/openclaw.json` (seeded config) has no `agents.defaults.model` section. Player One's `resolveConfiguredModelRef` in `src/agents/model-selection.ts` falls back to hardcoded `anthropic/claude-opus-4-6` (from `src/agents/defaults.ts`). The fallback logic at lines 315--336 checks `models.providers` but env-var-based providers do not populate that.

## Bugs (4)

1. **Token/OAuth flow** (`plugin/src/onboard-auth.ts`): hardcoded `"anthropic/claude-sonnet-4-6"` as `DEFAULT_ANTHROPIC_MODEL` regardless of which provider the user connected.
2. **API key flow** (`ui/src/components/setup/ProviderSetupScreen.tsx`): set the env var via `config.patch` but never set `agents.defaults.model.primary`.
3. **Custom provider flow**: same as API key -- no model set.
4. **Stale model on switch**: connecting Anthropic first, then switching to OpenAI, left the old unreachable Anthropic model configured.

## Fix

### plugin/src/onboard-auth.ts

- `defaultModelForProvider(provider)` mapping: anthropic -> sonnet-4-6, openai/codex -> gpt-4.1, openrouter -> openrouter/anthropic/claude-sonnet-4-6, google -> gemini-2.5-pro, xai -> grok-3
- `modelProvider(model)` helper extracts provider prefix from "provider/model" strings
- Token and OAuth flows use the mapping instead of hardcoded Anthropic
- `patchGatewayConfig` detects stale models: if current model's provider has no auth profile, updates to match newly connected provider

### ui/src/components/setup/ProviderSetupScreen.tsx

- `defaultModel` field added to `ProviderDef` interface
- All API key providers carry `defaultModel`
- `handleSaveKey` reads current config via `config.get`, includes provider's `defaultModel` in `config.patch` if `agents.defaults.model.primary` is not set
- `handleSaveCustomProvider` similarly sets `providerId/modelId` as default

## Key files

- `plugin/src/onboard-auth.ts` -- provider model mapping, stale detection
- `ui/src/components/setup/ProviderSetupScreen.tsx` -- UI-side model patching
- `runtime/src/agents/defaults.ts` -- hardcoded defaults (read-only)
- `runtime/src/agents/model-selection.ts` -- resolveConfiguredModelRef fallback (read-only)
- `ops/deploy/1p.json` -- seeded config, no model section (not modified)

## History

- 2026-03-25: Identified and fixed all 4 bugs across token, API key, custom provider, and provider-switch flows
