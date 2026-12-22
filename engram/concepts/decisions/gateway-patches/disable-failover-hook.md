# disable-failover-hook

- **Source**: `src/auto-reply/reply/agent-runner-utils.ts`
- **Was**: `gateway-disable-failover-hook.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Disables model failover for passthrough provider tests so only the target provider is tried.

## Why

The `before_model_resolve` hook sets `providerOverride` and `modelOverride` for passthrough test requests (session key `agent:passthrough:test:X/Y`). However, the gateway's failover system (`runWithModelFallback`) still iterates all configured model candidates when the overridden provider fails. This causes confusing errors like "All models failed: anthropic/claude-sonnet-4-6: rate limit" when testing a non-Anthropic provider -- the error message lists Anthropic model names because they are the configured defaults, even though the actual API call went to the correct provider.

## What it patches

ALL dist files containing `resolveModelFallbackOptions(run)`:

- `model-selection-*.js`, `pi-embedded-*.js`, `reply-*.js`, `compact-*.js` (top-level)
- `plugin-sdk/dispatch-*.js`, `plugin-sdk/reply-*.js`

Adds an early return when `run.sessionKey` starts with `agent:passthrough:test:`, returning `fallbacksOverride: []` so the outer fallback loop has only one candidate (the overridden model).

## Sentinel

`/* patched:disable-failover-hook */`

## Remove when

Upstream openclaw supports a `disableFailover` field in the `before_model_resolve` hook return value, or passthrough tests are handled differently.
