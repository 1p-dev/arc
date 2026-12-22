# fallback-retry-prompt

- **Source**: `src/commands/agent.ts`
- **Was**: `gateway-fallback-retry-prompt.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Preserves the original user message during model fallback retries instead of replacing it with a generic placeholder.

## Why

When a model fails (auth error, timeout) and the gateway falls back to another model, `resolveFallbackRetryPrompt` replaces the user's actual message with "Continue where you left off. The previous model attempt failed or timed out." The intent was to avoid duplicating the user message already in the transcript from the first attempt. However, the orphaned-user-message cleanup (lines 2364-2378 in `attempt.ts`) already removes the stale user message before re-prompting. So the fallback adds only the generic placeholder as a new user message, and the original is lost. On new sessions this is catastrophic: the fallback model sees only "Continue where you left off" with zero context and produces nonsensical responses.

## What it patches

Dist files containing `resolveFallbackRetryPrompt` (typically `agent-*.js`, `commands-*.js`, or `pi-embedded-*.js`). Replaces the hardcoded "Continue where you left off..." return with `return params.body` so the original user message is always preserved.

## Sentinel

`/* patched:fallback-retry-prompt */`

## Remove when

Upstream OpenClaw fixes `resolveFallbackRetryPrompt` to preserve the original message body. Check: `grep "Continue where you left off" runtime/src/commands/agent.ts` -- if the string is gone, the patch can be removed.
