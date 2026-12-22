---
created: 2026-03-26
updated: 2026-06-20
---

# Native Skills Prompt Suppression

User-installed and bundled Player One skills leak into the agent system prompt via Player One's native `<available_skills>` XML injection, competing with the plugin's own tiered skill system.

## Root cause

Player One loads skills from 6 sources (bundled, managed, workspace, etc.) and injects non-DMI skills into `<available_skills>` in `resolveWorkspaceSkillPromptState()` (`src/agents/skills/workspace.ts`). The plugin's skills all have `disable-model-invocation: true` in SKILL.md frontmatter, but user-installed and bundled skills do not. The old comment "all skills have DMI" only applied to plugin-managed skills.

This was always latent but became visible after an earlier fork rebase to v2026.3.23-2.

## Fix

Set `skills.limits.maxSkillsInPrompt: 0` in `openclaw.json` during `ensureSkillsEnabled()` in `runtime/src/agents/skills/sync.ts`. This uses Player One's own config to suppress native injection entirely. The plugin's `before_prompt_build` hook exclusively manages all skill visibility.

Key details:
- Config path: `skills.limits.maxSkillsInPrompt` (verified in `runtime/src/agents/skills/workspace.ts` lines 135--146)
- Uses `??` (nullish coalescing), so explicit `0` is respected (not treated as falsy)
- Effect: `params.skills.slice(0, Math.max(0, 0))` produces an empty array -- no native skills in prompt

## Timing gotcha

The plugin writes the config during its `register()` phase, but the gateway may have already loaded the config by then. The first startup after a fresh install will not suppress native skills -- the second restart will. The deploy script already restarts, so this is acceptable for normal workflows.

## Design principle

Third-party or user-installed skills cannot be expected to have `disable-model-invocation: true` in their frontmatter. The system must handle suppression at the config level, not rely on per-skill flags.

## Stale Snapshot Clearing

After any skills visibility or config change, existing sessions may keep a stale skills snapshot. The snapshot now lives in the SQLite session store, not `sessions.json`, so old recipes that delete keys from every JSON transcript are stale. Clear or patch the session-store field through the current store API.

Re-verify native suppression after upstream gateway bumps. The two fragile points are the config schema for `skills.limits` and whether `resolveSkillsLimits` still treats explicit `maxSkillsInPrompt: 0` as zero rather than defaulting it.

## Verification

Section 7 added to dev-skills/updating-player-one/SKILL.md: "Verify skills prompt suppression". Includes SSH commands to verify `maxSkillsInPrompt: 0` is set and no native skills leak. Documents what can break this (upstream config schema changes, `resolveSkillsLimits` changing its handling of 0).
- 2026-06-20: Added SQLite session-store snapshot clearing and upstream re-verification hazards.
