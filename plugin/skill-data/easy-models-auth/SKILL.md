---
name: agency-models-auth
description: "LLM providers, authentication methods (OAuth, API keys, tokens), model selection, freshness filtering, default models."
metadata:
  openclaw:
    emoji: "🔑"
disable-model-invocation: true
---

# Models & Authentication

The platform supports multiple LLM providers with different authentication methods. Models are selected per-session, per-agent, or globally.

## Onboarding (two stages)

### Stage 1: Provider Auth (OnboardingGate)

Blocks the UI until valid LLM credentials exist. `onboard.status` RPC checks `auth-profiles.json`.

**Authentication methods**:

| Method | How it works | Providers |
|--------|-------------|-----------|
| **Token paste** | User pastes an API token directly | Anthropic, OpenAI, Google, xAI |
| **Browser OAuth (PKCE)** | Redirects to provider sign-in page | Anthropic (code flow), OpenAI Codex (redirect flow) |
| **CLI auth** | Run `openclaw auth` in terminal | Any provider with CLI support |
| **API key** | Custom environment variable name | Any provider |
| **Custom provider** | OpenAI-compatible endpoint URL | Any OpenAI-compatible API |

**Auth RPCs**: `onboard.auth.token` (paste), `onboard.oauth.start` / `onboard.oauth.callback` (OAuth).

### Stage 2: User Bootstrap (BOOTSTRAP.md)

Collects user identity via a form: name, agent name + emoji, role, work types, writing language, communication style, timezone, preferences. Agent updates IDENTITY.md, USER.md, SOUL.md, and `openclaw.json`.

**Status check**: `onboarding.status` gateway RPC; client caches in localStorage key `aa:onboarded`.

## Supported providers

OpenClaw supports 30+ model providers. The main ones used:

| Provider | Config key | Auth method | Default model |
|----------|-----------|-------------|---------------|
| Anthropic | `anthropic` | Token / OAuth PKCE | `anthropic/claude-opus-4-7` |
| OpenAI | `openai-codex` | Token / OAuth (redirect) | `openai-codex/gpt-5.4` |
| OpenRouter | `openrouter` | Token | `openrouter/anthropic/claude-opus-4-7` |
| Google | `google` | Token / CLI | `google/gemini-3.1-pro-preview` |
| Google Vertex | `google-vertex` | CLI / Service account | (same as Google) |
| xAI | `xai` | Token | `xai/grok-3` |
| Custom | (user-defined) | API key + base URL | (user-specified) |

**Important**: `env.vars` in config are NOT injected into the process environment. `onboard.status` checks real env vars, so keys stored only in `env.vars` are invisible to provider detection.

## Auth profiles

Credentials stored in `auth-profiles.json` (one per agent directory). All agents share credentials via symlinked files pointing to a canonical copy.

### Symlink centralisation

All `auth-profiles.json` files symlink to a single canonical file. Prevents credential divergence across agents. Self-healing reconciliation runs on every startup.

### Known issues (11 root causes found)

OAuth token death was a recurring problem. Key fixes:
- Global refresh lock + cache clear prevents concurrent refresh races
- Proactive refresh (2h before expiry) prevents expired-token errors
- Manual refresh RPC available via UI
- Cross-volume Docker symlink write loss can silently break credential sharing
- ESM debug log was causing import-time side effects

## Model selection

### Resolution chain

```
Session override (via /model command) > Per-agent model > Global default (agents.defaults.model.primary)
```

### How to change models

1. **In chat**: type `/model provider/model-id` -- switches immediately for the current session
2. **Per-agent**: Settings > Agent Detail > model field, or `agents.update` RPC
3. **Global default**: Settings > Models section, or `config.patch` for `agents.defaults.model`

**Config gotcha**: always send model in object form `{ primary: "..." }` via `config.patch` to bypass legacy migration that creates unwanted catalogue entries. `agents.update` writes directly without migrations.

### Model selector UI

- **ModelPickerModal**: full-screen picker, multi-column layout (one per provider), tier-based sorting, search
- **ModelSelectorButton**: compact button in composer footer showing active model
- **SlashCommandPalette**: `/model`, `/verbose`, and other commands
- **ChatModelContext**: provides `activeModel` state and `selectModel()`, wires to AgentRuntimeProvider

### Freshness filtering

`FRESHNESS_RULES` in `ModelPickerModal.tsx` -- per-provider regex rules that hide superseded/old models:

- **Anthropic**: keeps latest Claude models
- **OpenAI**: keeps latest GPT models
- **OpenRouter**: ~115 kept from ~280 (latest flagships), ~165 removed
- **Google**: keeps Gemini 3.x all, Gemini 2.5 Pro/Flash GA; blocks Gemini 1.5, 2.0, dated previews
- **xAI**: keeps grok-4.20 (beta), grok-4.1 (fast), grok-code; removes old grok-4 variants

### GCP toggle

Cookie-backed checkbox (`agency-show-gcp`) in model picker. Off by default. Filters out all `google-vertex` models when off.

### Reasoning extraction

`parseAssistantTaggedText()` extracts `<think>...</think>` blocks and `{"type":"thinking","thinking":"..."}` JSON blocks as reasoning content. `<final>` tags are stripped (inner content kept). Reasoning appears in collapsible activity groups in the UI.

## Passthrough agent (credential testing)

Used to test provider credentials without the overhead of a full agent:
- No system prompt (overridden to `"."` via `before_prompt_build`)
- All tools denied: `tools: { deny: ["*"] }`
- Session key format: `agent:passthrough:test:<provider>/<model>`

## Credential testing UI

Settings > Providers tab. Tests each connected provider by sending a minimal message to the passthrough agent. Fast-fail + failover disabled during tests. Cooldown reset after provider changes.

## Key files

- `plugin/src/onboard-auth.ts` -- OAuth flows, credential storage, `defaultModelForProvider()`
- `ui/src/components/setup/ProviderSetupScreen.tsx` -- onboarding UI
- `ui/src/components/ModelPickerModal.tsx` -- model picker with freshness rules
- `ui/src/contexts/ChatModelContext.tsx` -- model selection state
- `ui/src/components/settings/ModelsSection.tsx` -- global model config
- `engram/concepts/decisions/anthropic-oauth-pkce.md` -- OAuth PKCE reference
- `engram/concepts/decisions/onboarding-system.md` -- full onboarding reference
