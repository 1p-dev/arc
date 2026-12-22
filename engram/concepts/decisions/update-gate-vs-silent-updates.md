---
created: 2026-04-16
updated: 2026-04-16
---

# Two update channels: silent prompt injection vs version-gate walkthrough

Two distinct update-delivery mechanisms coexist. They solve different problems and should not be merged.

Both channels now use per-turn prompt injection as their delivery mechanism -- the difference is audience and tracking. The walkthrough gate no longer uses a marker file; its state is purely the version comparison against `update-db.json`.

## Silent prompt-injection channel

- Location: `plugin/updates/{system,agent}/`
- Delivery: `plugin/src/updates.ts` scans at startup, injects via `before_prompt_build` on the first turn.
- Tracking: `applied_updates` SQLite table. One-shot per agent.
- Audience: the LLM only. User never sees the content.
- Use for: tiny invisible patches -- corrections to agent behaviour, small directives, emergency instructions (filename contains `emergency` runs first).
- Completed files move to `completed/` subfolder with timestamp prefix.

See [Updates delivery system](../tools/updates-system.md).

## Version-gate walkthrough channel (2026-04-16)

- Location: `ops/updates/<year>/<version>.md`.
- Delivery: `before_prompt_build` hook injects a per-turn directive into main's system prompt whenever `lastVersion` in `<mainWorkspace>/.openclaw/update-db.json` is behind the current plugin version. Directive says "load `main-update` skill and walk the user through the release notes". Main calls `skills_load` and proceeds. Directive keeps appearing until the db is bumped.
- Tracking: `update-db.json` stores `{ lastVersion, updatedAt, clearedReason? }`. No marker file on disk.
- Audience: the operator. Blocking UI modal with explicit skip.
- Use for: operator-visible changes -- new features, behaviour changes users should know about, release notes.
- Ship destination: `/app/team-orchestration/version-updates/<year>/<version>.md` (Docker) or scp'd to bare-metal equivalent.

See an internal note.

## Decision rule

Operator chooses the channel based on whether the user should see the change:

- User should not know -> silent (`plugin/updates/`)
- User should know -> walkthrough (`ops/updates/`)

Don't consolidate. They are different products with different contracts. Merging would either surface every tiny patch to the user (bad UX) or hide user-visible changes behind invisible injection (wrong delivery).

## Naming

- Silent path: `plugin/updates/system/` and `plugin/updates/agent/` (runtime-injected).
- Walkthrough path: `updates/<year>/<version>.md` at repo root; shipped folder renamed to `version-updates/` inside the deployed install to avoid collision with the silent path.

## Env var override

`OPENCLAW_UPDATE_GATE=off|skip|disabled|false|0` disables the walkthrough gate entirely for a process (directive always empty, status RPC always `pending: false`). Silent channel is unaffected. Manual invocation of the walkthrough still works -- ask main "walk me through the updates" and it loads the `main-update` skill, which reads the shipped folder directly (skill Step 1 treats a missing db as `lastVersion = "0.0.0"`).

## History

- 2026-04-16: initial build delivered the walkthrough via a `<mainWorkspace>/UPDATE.md` marker file written at boot; main saw the file and loaded the skill.
- 2026-04-16 (later): marker file removed. Walkthrough delivery is now a per-turn `before_prompt_build` directive. State is purely the version comparison. Silent channel unchanged -- still drives off `applied_updates` DB table + markdown files in `plugin/updates/`.
