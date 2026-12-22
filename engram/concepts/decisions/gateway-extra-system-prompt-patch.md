---
created: 2026-03-03
updated: 2026-03-03
---

# Gateway Patch: extraSystemPrompt Hook Support

A runtime patch to the Player One gateway that enables `extraSystemPrompt` as a return field from the `before_prompt_build` plugin hook. The plugin now uses this instead of `prependContext` for all job orchestration context injection.

## Problem

The gateway `before_prompt_build` hook only supported two return fields:

| Field | Behaviour | Problem |
|-------|-----------|---------|
| `prependContext` | Prepended to user message text | Pollutes chat history, visible in message bubbles, accumulates in session JSONL |
| `systemPrompt` | Overwrites entire system prompt | Destroys skills, tools, agent identity |

Neither option was suitable for injecting job orchestration context cleanly.

## Solution

**Gateway patch** (`engram/concepts/decisions/gateway-patches/gateway-extra-system-prompt.mjs`): patches two locations in `dist/pi-embedded-CQnl8oWA.js`:
- `resolvePromptBuildHookResult()` -- passes `extraSystemPrompt` through from hook result
- Hook result consumption block -- appends `extraSystemPrompt` to `systemPromptText` under a `## Job Context` heading

**Plugin change**: all `{ prependContext: ... }` returns in the `before_prompt_build` handler changed to `{ extraSystemPrompt: ... }`.

**Bug fix**: the `buildCoordinatorContext` fallback (no-runs path) was missing an `isFirstTurn` guard, causing the heavy coordinator prompt to be injected on every turn. Now gated.

## Maintenance

- Patch must be re-applied after every Player One update
- Idempotent (safe to re-run)
- See an internal note for instructions

## Upstream Issues

- openclaw/openclaw#26914 -- ephemeralContext (open, no PRs)
- openclaw/openclaw#23430 -- hook context injection (open, no PRs)
- openclaw/openclaw#21577 -- prependContext as user message (closed, display-only fix)

When upstream implements a proper ephemeral context field, this patch can be retired.

## History

- 2026-03-03: Initial implementation -- patch + plugin migration from prependContext to extraSystemPrompt
