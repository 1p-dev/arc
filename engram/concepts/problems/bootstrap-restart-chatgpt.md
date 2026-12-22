---
created: 2026-04-02
updated: 2026-04-02
---

# Bootstrap restart fails with ChatGPT

## Problem

Onboarding did not complete when ChatGPT was the LLM provider. The gateway failed to restart properly after bootstrap, causing the onboarding flow to loop.

## Root cause

The `site_admin(action: "restart")` tool is indirect -- it writes a timestamp to `openclaw.json` which triggers the config file watcher. The tool returns immediately but the actual restart is async. The original BOOTSTRAP.md instructions were ambiguous:

- Fire-and-forget restart with no verification
- Vague "edit AGENTS.md" instruction
- No warning about the WebSocket drop after restart

ChatGPT would send messages after the restart call (connection already dead), or skip the `workspace-state.json` write entirely, causing the gateway to re-seed BOOTSTRAP.md on restart and loop onboarding.

## Fix

Rewrote the "When You're Done" section of `ops/deploy/templates/BOOTSTRAP.md`:

1. **Sequential steps with gate conditions** -- each step is a named subsection
2. **Read-back verification** -- re-read `workspace-state.json` to confirm `onboardingCompletedAt` was written before proceeding
3. **Ordering rationale** -- callout explaining the gateway re-seeds BOOTSTRAP.md if the field is missing
4. **Exact content to remove** -- literal 4 lines to delete from AGENTS.md with workspace path
5. **User warning before restart** -- must send disconnect warning before triggering restart
6. **Async mechanism documented** -- WebSocket drop, no messages possible after restart
7. **Troubleshooting table** -- recovery steps for common failure modes

## Lesson

Non-Anthropic LLMs need more explicit, sequential instructions with verification gates. Fire-and-forget async operations must document the invisible behaviour (WebSocket drop, no response possible). Always assume the LLM will try to continue after an async call unless explicitly told it cannot.

## Status

Resolved (2026-04-02).
