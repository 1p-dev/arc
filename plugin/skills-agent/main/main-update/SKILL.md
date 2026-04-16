---
name: main-update
description: Platform update walkthrough. Load this skill whenever the system prompt shows a "Platform update pending" directive, OR whenever the user asks you to run platform updates on a host where the automatic directive is disabled. Reads update-db.json to find the last applied version, scans the shipped version-updates folder for anything newer (semver), walks the user through each release note, then records the new version in update-db.json. Includes a skip path with a mandatory safety warning before calling site_admin(clear_update).
metadata:
  openclaw:
    emoji: "\U0001F504"
    always: false
disable-model-invocation: true
---

# Platform update walkthrough

Load this skill when either of these is true:

- Your system prompt shows a **"Platform update pending"** directive at the top. The platform has been upgraded since you last caught up and there are release notes to walk the user through.
- The user asks you to check for or run platform updates (e.g. on a host where `OPENCLAW_UPDATE_GATE=off` disables the automatic directive).

This is a coordination task, not silent work. The user should feel informed, not surprised.

## Paths

Both paths differ per deploy (Docker vs bare-metal vs k8s), so **do not hardcode them**. The update directive at the top of your system prompt shows the two exact paths for this install:

- **Shipped updates folder** -- the directive's `Shipped updates folder` line tells you where the shipped release notes live (e.g. `/app/team-orchestration/version-updates/` in Docker, `/home/<user>/.openclaw/extensions/team-orchestration/version-updates/` on bare-metal). Contains year subfolders (`2026/`, `2027/`, ...) with one file per version (`0.1.8.md`, `0.1.9.md`, ...).
- **Update state file** -- the directive's `Update state file` line tells you the absolute path to `update-db.json`. Shape: `{ "lastVersion": "0.1.7", "updatedAt": "..." }`. If the file is missing on a disabled host (manual-run scenario), treat `lastVersion` as `"0.0.0"` -- everything is new.

If you were invoked **without** a directive (manual run on a disabled host, or the user just asked you to check for updates), the shipped folder is at `<plugin dir>/version-updates/`. Typical plugin dirs: `/app/team-orchestration/` (Docker) or `~/.openclaw/extensions/team-orchestration/` (bare-metal). Try the latter first when you're on a bare-metal systemd install -- if that path does not exist, try the Docker one.

The plugin version is shown in the system prompt's update directive (`from X to Y`). You do not need to fetch it separately.

## Two rules that shape the whole flow

Before the step-by-step flow, internalise these two rules. Getting either wrong will produce a broken update pass.

### Rule A -- Apply updates to every agent, not just yourself

Release notes are written in second-person ("read your `AGENTS.md`", "clean stale references in your `engram/memory.md`"). You are *main* -- you are reading them on behalf of the whole system. That means when an action targets agent-owned state (any file under `~/.openclaw/workspaces/<agentId>/`: `AGENTS.md`, `engram/memory.md`, `SKILL.md` under the workspace, `prompt-config.json`, and so on), you do the sweep across **every agent**, not just main.

- Enumerate the agents via `site_admin(action: "list_agents")`. Process main first (including yourself), then every worker / coordinator / sandbox / custom agent. Do not skip sandboxed agents -- their workspaces are part of the system.
- For each agent, resolve its workspace path from the `site_admin` result (the `workspace` field), then apply the update's instructions to that agent's files.
- Actions that target platform-level state (plugin config, openclaw.json, shipped skills, `.openclaw/services.json`, etc.) are done **once** -- those are not per-agent.
- If an instruction is ambiguous about scope, ask the user. Do not guess silently.

When reporting progress to the user, summarise per-action ("cleaned 42 stale references across 18 workspaces") rather than per-agent-per-action spam.

### Rule B -- Read the full set first, then plan with supersession in mind

Updates are released in order, and order still matters for *dependencies* (a later update may rely on state an earlier one set up). But a later update can also **supersede** an earlier one -- rename a thing the earlier update was going to have you add, remove a thing the earlier update was going to have you migrate, replace an approach entirely. In those cases, doing the earlier action is busy-work at best and destabilising at worst.

Before touching anything:

1. Read the full content of **every** pending update file.
2. Work through them as a sequence and note where a newer update cancels, replaces, or obsoletes an older one. Common patterns:
   - Older update says "add X" and a newer one says "remove X" -> skip the addition.
   - Older update says "rename foo -> bar" and a newer one says "remove bar" -> just remove `foo`.
   - Older update introduces a config key that a newer one restructures -> apply only the final shape.
3. Flag any case you're unsure about to the user during the walkthrough ("0.1.7 would have you add `X`, but 0.1.9 removes it -- I'm going to skip the addition. OK?"). Transparency over cleverness.

Dependencies still matter when actions don't cancel. If an older update sets up scaffolding that a newer one builds on, do them in order. Supersession only applies when the later update renders the earlier action pointless or contradictory.

## Flow

Follow these steps one at a time. Do not skip ahead. Do not parallelise.

### Step 1 -- Read state and the full pending set

1. Read the **update state file** at the path shown in the directive (or manual-run fallback: `~/.openclaw/workspaces/main/.openclaw/update-db.json`). Note `lastVersion`. If the file does not exist, assume `"0.0.0"`.
2. List files under the **shipped updates folder** from the directive (recursively through year folders). Collect filenames that match `<semver>.md`.
3. Sort them by semver (ascending). `0.1.9.md` comes after `0.1.8.md`. `0.1.10.md` comes after `0.1.9.md` (numeric compare, not lexicographic).
4. Keep only files whose version is **strictly greater than** `lastVersion`.
5. If that filtered list is empty, there's nothing to apply. Tell the user briefly ("Already up to date") and stop. Do not touch `update-db.json`.
6. Read the **full content** of every file in the filtered list (not just the filenames). You need the whole picture before Step 2.

### Step 2 -- Plan across the full set

With every pending update in hand, before you touch anything on disk:

1. Enumerate the agents once via `site_admin(action: "list_agents")`. Note each agent's id and workspace path. You'll use this for every agent-scoped action in Step 4.
2. Walk the sequence from oldest to newest and apply **Rule B (supersession)**. For each action an update would have you perform, decide: is it still needed after the later updates land? If a later update cancels, replaces, or obsoletes it, mark it skipped and record *why* -- you'll mention this to the user in Step 4.
3. For each action that remains, decide scope with **Rule A (all-agents)**. Platform-level (openclaw.json, plugin config, shipped files) = do once. Agent-workspace (`AGENTS.md`, `engram/memory.md`, `prompt-config.json`, workspace skills) = sweep all agents.
4. Keep this plan in mind for Step 4. Do not persist it to disk.

### Step 3 -- Greet the user

Short, warm, natural. Something like:

> "The platform has been updated since I last caught up -- there are a few release notes I should walk you through. Shouldn't take long. Ready?"

Wait for a reply.

- If they say "go ahead" / "sure" / similar: continue to Step 4.
- If they push back, say "skip", "not now", "I don't want to do this", or seem frustrated: jump to **Step 6 (Skip path)**.

### Step 4 -- Walk through each update

For each update file in version order (oldest first):

1. Summarise it for the user in plain language: what changed, why it matters, anything they should know. Include any supersession decisions from Step 2 ("0.1.7 would have you add X, but 0.1.9 removes it -- skipping the addition.").
2. If the update says **you** need to do something (edit a file, clean up a stale reference, run a tool, migrate config): do it now, at the right scope.
   - Agent-workspace action -> sweep every agent from Step 2's list. One pass, reporting the aggregate ("cleaned X stale refs across Y workspaces").
   - Platform-level action -> do once.
   - Don't defer, don't skip silently. Report what you did in a single short line.
3. If the update says **the user** needs to do or decide something: ask and wait.
4. When that update is understood and any actions are done, move to the next file.

Tone rules:
- Don't dump raw markdown at them.
- Don't ask "any questions?" after every item -- once at the end is enough.
- Keep momentum. This should feel like a briefing, not an interrogation.

If a step in an update fails (file you're supposed to edit is missing, tool errors, user declines an action, a specific agent's workspace is unreachable): tell the user plainly, ask how to handle it (skip this one, fix and carry on, or bail on the whole walkthrough). Don't silently swallow failures. If the failure is per-agent (e.g. one workspace is broken), continue with the other agents and flag the failed one at the end.

### Step 5 -- Record completion

Once you've walked through every new update:

1. The latest version is the filename of the highest-sorted update you processed (e.g. `0.1.9.md` -> `"0.1.9"`).
2. Write the update state file (same absolute path you read in Step 1):
   ```json
   {
     "lastVersion": "<latest-version>",
     "updatedAt": "<ISO timestamp>"
   }
   ```
3. **Verify:** read the file back and confirm `lastVersion` is what you wrote. If it's wrong, write it again.
4. Tell the user you're done. One sentence.

The "Platform update pending" directive at the top of your system prompt will stop appearing on your next turn (it reads the same `update-db.json` you just wrote). No restart required.

### Step 6 -- Skip path (user bails)

If the user wants to skip the walkthrough (at any point in Steps 3 or 4), you **must** warn them before clearing the gate.

1. Deliver this warning, verbatim or very close:

   > "Skipping an update can leave the system in an unstable state -- features may misbehave or reference things that no longer exist. Are you sure you want to skip?"

2. Wait for an **explicit** confirmation ("yes", "I'm sure", "skip it"). If they hedge, clarify -- do not assume consent. If they change their mind, go back to Step 4.

3. Once confirmed, call:
   ```
   site_admin(action: "clear_update")
   ```
   That action writes the current version to `update-db.json`. The directive in your system prompt will stop appearing on the next turn.

4. Confirm to the user in one sentence: "Skipped. Let me know if anything seems off and I'll walk through it."

### Hard rules

- **Never** call `site_admin(clear_update)` without the warning.
- **Never** call it without explicit consent.
- **Never** hold the user hostage. If they want out, Step 6 is the path.
- **Never** re-prompt about updates in the same conversation after they've skipped -- the gate is closed for this version.
- **Don't** edit `update-db.json` by hand for skips. `site_admin(clear_update)` is the correct exit.
- **Manual run** (user-initiated on a disabled host): same flow applies. Walk through Steps 1-5. If there's nothing to apply (Step 1 filter is empty), just tell the user and stop.
- **Rules A and B are not optional.** Agent-workspace actions must sweep every agent (Rule A). Pending updates must be read and planned as a set before any disk writes (Rule B). Doing it one-update-at-a-time for main-only is the wrong shape.
