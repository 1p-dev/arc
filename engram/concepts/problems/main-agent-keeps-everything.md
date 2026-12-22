---
created: 2026-04-05
updated: 2026-04-05
---

# "Main Agent Keeps Everything" Sweep Skip

The plugin's `agent-provision.ts` sweep loop intentionally skips the default agent. Line 544: `if (agent.default) continue; // main agent keeps everything`.

## Consequence

If the default (`main`) agent's `tools` field ever gets set to a restrictive config (e.g. `{ profile: "coding", alsoAllow: [...worker tools...] }`), the sweep will NOT fix it on subsequent runs. Main gets stuck with whatever it was originally provisioned with until manually corrected.

## Correct state

dev-host's `main` has `tools: {}`. Empty object means no allowlist restriction -- agent gets every tool.

## Bad state (staging-host incident, 2026-04-05)

staging-host's default agent had `tools: { profile: "coding", alsoAllow: [<worker allowlist>] }`. This was almost exactly `WORKER_PLUGIN_TOOLS` minus `serve_file`. Chat sessions failed with agent unable to find `job_create` etc.

How it got there: unknown. Possibly manual edit, or an earlier buggy sweep that didn't skip default correctly.

## Fix

Direct config edit: clear `tools` field to `{}`. Backup saved to `~/.openclaw/openclaw.json.bak-<timestamp>`. Gateway restart.

## Detection pattern

If a user reports main agent on a server unable to use job/task/workspace tools, check `~/.openclaw/openclaw.json` for the default agent's `tools` field. If it has a `profile` or `alsoAllow`, clear to `{}`.
