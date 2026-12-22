---
created: 2026-04-02
updated: 2026-04-02
---

# WhatsApp Skill Prompt Bloat

The `whatsapp-connect` skill (5,932 chars / ~1,500 tokens) was force-loaded into every agent's system prompt on every turn -- main, coordinator, general, writer, researcher, all of them. Total system prompt was 64,529 chars (~16k tokens).

## Root cause

`createWhatsAppConnectTool()` in `plugin/src/tools/whatsapp-connect.ts` had an auto-promotion side effect: on tool creation (not invocation), it called `promoteSkill(sessionKey, "whatsapp-connect", content)`. Since tools are registered for every session, this promoted the full SKILL.md into `globalThis.__skillPromotions` for every session key.

Session-loaded skills are read per (agentId, sessionKey) from the session index (`getLoadedSkills`), so a promotion reaches only the session that made it. The bug was a promotion map keyed by sessionKey on `globalThis`, which persisted for the gateway's lifetime and made every agent's visibility resolution pick the promotion up and inject the full skill content.

## Fix

Removed the auto-promotion entirely from `createWhatsAppConnectTool()`. The skill is already hinted for the main agent via `ROLE_HINT_DEFAULTS.main` in `prompt-config.ts:126` -- the agent sees the name/description/path in the Available Skills table and can read the full SKILL.md on demand.

## Investigation method

1. Read `.prompt-capture.json` from agent workspace on build-host (`~/.openclaw/workspaces/<agent>/.prompt-capture.json`) -- the `llm_input` hook's persisted capture of the actual system prompt sent to the LLM
2. Parsed section headings and sizes to find `whatsapp-connect` in the Force-loaded Skills section
3. Checked `journalctl` for `[skills-visibility]` log lines confirming every agent had it force-loaded
4. Checked deployed bundle on build-host to confirm old code was still running

## Lessons

- **Always check the actual captured prompt on the gateway** rather than reasoning from source code alone. The code analysis missed the runtime promotion path.
- The `globalThis.__skillPromotions` map leaks across all sessions -- a promotion in one session affects all sessions for that gateway process.
- `[skills-visibility]` log lines in journalctl show exactly what's force-loaded and hinted per turn.
- Tool creation side effects (like `promoteSkill`) are dangerous because tools are created for every session. Keep tool factories pure; do promotion in response to actual invocation or via config hints.

## Related

- [Native skills prompt suppression](native-skills-prompt-suppression.md) -- different injection path (Player One native vs plugin promotion map), same symptom (bloated prompts)
- [Workspace plugin gotchas](workspace-plugin-gotchas.md) -- `globalThis` leaking pattern
