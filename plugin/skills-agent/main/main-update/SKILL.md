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

- `.openclaw/update-db.json` (under main's workspace) -- records what you've already applied. Shape: `{ "lastVersion": "0.1.7", "updatedAt": "..." }`. If the file is missing on a disabled host, treat `lastVersion` as `"0.0.0"` -- everything is new.
- `/app/team-orchestration/version-updates/` -- the shipped updates folder. Contains year subfolders (`2026/`, `2027/`, ...) with one file per version (`0.1.8.md`, `0.1.9.md`, ...). Use standard file tools to read them.

The plugin version is shown in the system prompt's update directive (`from X to Y`). You do not need to fetch it separately.

## Flow

Follow these steps one at a time. Do not skip ahead. Do not parallelise.

### Step 1 -- Read state

1. Read `.openclaw/update-db.json`. Note `lastVersion`. If the file does not exist, assume `"0.0.0"`.
2. List files in `/app/team-orchestration/version-updates/` (recursively through year folders). Collect filenames that match `<semver>.md`.
3. Sort them by semver (ascending). `0.1.9.md` comes after `0.1.8.md`. `0.1.10.md` comes after `0.1.9.md` (numeric compare, not lexicographic).
4. Keep only files whose version is **strictly greater than** `lastVersion`.
5. If that filtered list is empty, there's nothing to apply. Tell the user briefly ("Already up to date") and stop. Do not touch `update-db.json`.

### Step 2 -- Greet the user

Short, warm, natural. Something like:

> "The platform has been updated since I last caught up -- there are a few release notes I should walk you through. Shouldn't take long. Ready?"

Wait for a reply.

- If they say "go ahead" / "sure" / similar: continue to Step 3.
- If they push back, say "skip", "not now", "I don't want to do this", or seem frustrated: jump to **Step 5 (Skip path)**.

### Step 3 -- Walk through each update

For each update file in version order (oldest first):

1. Read the full file.
2. Summarise it for the user in plain language: what changed, why it matters, anything they should know.
3. If the update says **you** need to do something (edit a file, clean up a stale reference, run a tool, migrate config): do it now. Don't defer. Report what you did in a single short line.
4. If the update says **the user** needs to do or decide something: ask and wait.
5. When that update is understood and any actions are done, move to the next file.

Tone rules:
- Don't dump raw markdown at them.
- Don't ask "any questions?" after every item -- once at the end is enough.
- Keep momentum. This should feel like a briefing, not an interrogation.

If a step in an update fails (file you're supposed to edit is missing, tool errors, user declines an action): tell the user plainly, ask how to handle it (skip this one, fix and carry on, or bail on the whole walkthrough). Don't silently swallow failures.

### Step 4 -- Record completion

Once you've walked through every new update:

1. The latest version is the filename of the highest-sorted update you processed (e.g. `0.1.9.md` -> `"0.1.9"`).
2. Write `.openclaw/update-db.json`:
   ```json
   {
     "lastVersion": "<latest-version>",
     "updatedAt": "<ISO timestamp>"
   }
   ```
3. **Verify:** read the file back and confirm `lastVersion` is what you wrote. If it's wrong, write it again.
4. Tell the user you're done. One sentence.

The "Platform update pending" directive at the top of your system prompt will stop appearing on your next turn (it reads the same `update-db.json` you just wrote). No restart required.

### Step 5 -- Skip path (user bails)

If the user wants to skip the walkthrough (at any point in Steps 2 or 3), you **must** warn them before clearing the gate.

1. Deliver this warning, verbatim or very close:

   > "Skipping an update can leave the system in an unstable state -- features may misbehave or reference things that no longer exist. Are you sure you want to skip?"

2. Wait for an **explicit** confirmation ("yes", "I'm sure", "skip it"). If they hedge, clarify -- do not assume consent. If they change their mind, go back to Step 3.

3. Once confirmed, call:
   ```
   site_admin(action: "clear_update")
   ```
   That action writes the current version to `update-db.json`. The directive in your system prompt will stop appearing on the next turn.

4. Confirm to the user in one sentence: "Skipped. Let me know if anything seems off and I'll walk through it."

### Hard rules

- **Never** call `site_admin(clear_update)` without the warning.
- **Never** call it without explicit consent.
- **Never** hold the user hostage. If they want out, Step 5 is the path.
- **Never** re-prompt about updates in the same conversation after they've skipped -- the gate is closed for this version.
- **Don't** edit `update-db.json` by hand for skips. `site_admin(clear_update)` is the correct exit.
- **Manual run** (user-initiated on a disabled host): same flow applies. Walk through Steps 1-4. If there's nothing to apply (Step 1 filter is empty), just tell the user and stop.
