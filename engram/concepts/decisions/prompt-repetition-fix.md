---
created: 2026-02-25
updated: 2026-02-25
---
# Prompt Repetition Fix (before_prompt_build)

Fixed a critical context pollution issue where the full ~2000-word job system prompt was repeated before every user message in the coordinator's transcript.

## Problem

The `before_prompt_build` hook injected the full job system prompt as `prependContext` on every message turn. In the gateway, `prependContext` is prepended to `params.prompt` (the user message text) every turn (line 1036-1037 of `attempt.ts`). This meant the entire instruction set appeared before every single message.

## How the gateway hook injection works

The `before_prompt_build` event provides two injection points:

| Field | Behaviour |
|-------|-----------|
| `prependContext` | Prepended to `params.prompt` (the user message) every turn |
| `systemPrompt` | Overwrites the session's system prompt slot via `setSystemPrompt` |

Both fire every turn. The event shape is `{ prompt: string; messages: unknown[] }` where `messages` is the existing session history (empty on first turn).

## Fix

Check `event.messages.length` to detect first vs subsequent turns:

- **First turn** (no messages): inject full `buildJobSystemPrompt` as `prependContext`
- **Subsequent turns**: inject only a one-line status summary: `[Job "<title>" status: N pending, N in progress, N done, N failed | Job ID: <id>]`
- **Subagent sessions** (session key matches `agent:<id>:subagent:job-<jobId>-<runId>`): skip `prependContext` on first turn entirely because the spawn message already contains the full instructions

Same pattern applied to task workers: full context on first turn, one-line status on subsequent turns.

## Announcement verbosity

Related fix: subagent announcements included the full spawn prompt (hundreds of words) because `taskLabel` fell back to `params.task` (the entire spawn prompt) when no `label` was provided.

**Plugin-side fix:** Updated delegation workflow in `job-prompt.ts` to instruct the coordinator to always include a short `label` (the task title) when calling `sessions_spawn`.

**Gateway-side fix identified but NOT applied:** truncate `taskLabel` to 200 chars in `subagent-announce.ts`. Not applied because the `openclaw/` submodule is reference-only.

## Files changed

- `plugin/index.ts` -- `before_prompt_build` hook updated with turn detection
- `runtime/src/jobs/model/prompt.ts` -- label instruction added to delegation workflow
