---
name: main-update
description: Platform update walkthrough. Load when the system prompt shows a "Platform update pending" directive, when the user asks to run platform updates on a disabled host, or when the user asks to rerun a specific version range ("from X to Y", "process X and Y"). Reads update-db.json, scans the shipped version-updates folder for anything newer (semver), plans the full set with supersession awareness, and walks the user through each release note. Three invocation modes: (1) Automatic via directive, (2) Manual check with no range, (3) Explicit range rerun -- the user's range overrides the db filter and the db bump is opt-in at the end. Five load-bearing rules shape the flow: (A) sweep every agent for agent-scoped actions, (B) read-all-and-plan before writing, (C) updates are dangerous -- search Fold/skills/docs before assuming, (D) short confirmation before any change/removal that might touch operator work (default to merge), (E) gateway restarts happen with a user heads-up first. Skip path with mandatory safety warning via site_admin(clear_update).
metadata:
  openclaw:
    emoji: "\U0001F504"
    always: false
disable-model-invocation: true
---

# Platform update walkthrough

Load this skill when any of these is true:

- Your system prompt shows a **"Platform update pending"** directive at the top. The platform has been upgraded since you last caught up and there are release notes to walk the user through.
- The user asks you to check for or run platform updates (e.g. on a host where `OPENCLAW_UPDATE_GATE=off` disables the automatic directive).
- The user asks you to **rerun a specific version range** -- "run update from 0.1.10 to 0.1.13", "process 0.1.11 and 0.1.12", "rerun 0.1.8 through 0.1.10", etc. See **Invocation modes** below; the flow is the same but the filter in Step 1 is derived from the user's words instead of `update-db.json`.

This is a coordination task, not silent work. The user should feel informed, not surprised.

## Invocation modes

Three ways this skill gets called. The flow (Steps 1-6) is the same in all three; what differs is how Step 1's **filter** (the set of release-note files to walk through) is derived.

### Mode 1 -- Automatic (directive present)

The "Platform update pending" directive fired from `before_prompt_build`. Filter = shipped files with version strictly greater than `db.lastVersion` and not greater than `currentVersion` (the directive's "from X to Y" values). Default mode on enabled hosts. At the end of Step 5, bump `update-db.json` to the latest version processed.

### Mode 2 -- Manual check (no range specified)

User said something like *"run the platform updates"*, *"check for updates"*, *"catch up on any pending notes"*. Treat it like Mode 1 except there's no directive, so resolve the paths from the manual-run fallback (bare-metal first, Docker second -- see Paths section). Filter is still `db.lastVersion -> currentVersion`. Bump `update-db.json` at the end.

### Mode 3 -- Explicit range (rerun / targeted run)

User said something like *"run update from 0.1.10 to 0.1.13"*, *"process 0.1.11 and 0.1.12"*, *"rerun 0.1.8 through 0.1.10"*, *"apply 0.1.9"*. Parse the range from their prompt:

- "**from X to Y**" / "**X through Y**" / "**between X and Y**" -> filter is `(X, Y]` (strictly greater than X, up to and including Y).
- "**process V1 and V2**" / "**apply V1, V2, V3**" -> filter is exactly those versions.
- "**rerun X**" / "**apply X**" (single version) -> filter is `{X}`.

**Override the db filter with the user's range.** Do NOT use `db.lastVersion` in Mode 3 -- the user has told you what to process. If a requested version has no shipped file, tell them and skip it (don't guess). If the range covers versions the db already has applied, that's fine -- this is rerun mode.

**Db persistence is opt-in for Mode 3.** At the end of Step 5, do not automatically bump `update-db.json`. Ask the user once:

> "Walkthrough complete. Should I also record this as applied (bump `update-db.json` to 0.1.13), or leave the state file alone for this rerun?"

Default to leaving it alone if they don't specify -- reruns and persistence are often distinct intents. Only bump if they explicitly say so. If they don't care, leaving it alone is safer (a later Mode 1 run will re-process, which is idempotent for well-written release notes).

**Ambiguous parsing**: if you're not sure what range the user meant ("run the last few", "redo the recent ones"), ask before proceeding. Do not guess a range.

## Paths

Both paths differ per deploy (Docker vs bare-metal vs k8s), so **do not hardcode them**. The update directive at the top of your system prompt shows the two exact paths for this install:

- **Shipped updates folder** -- the directive's `Shipped updates folder` line tells you where the shipped release notes live (e.g. `/app/team-orchestration/version-updates/` in Docker, `/home/<user>/.openclaw/extensions/team-orchestration/version-updates/` on bare-metal). Contains year subfolders (`2026/`, `2027/`, ...) with one file per version (`0.1.8.md`, `0.1.9.md`, ...).
- **Update state file** -- the directive's `Update state file` line tells you the absolute path to `update-db.json`. Shape: `{ "lastVersion": "0.1.7", "updatedAt": "..." }`. If the file is missing on a disabled host (manual-run scenario), treat `lastVersion` as `"0.0.0"` -- everything is new.

If you were invoked **without** a directive (manual run on a disabled host, or the user just asked you to check for updates), the shipped folder is at `<plugin dir>/version-updates/`. Typical plugin dirs: `/app/team-orchestration/` (Docker) or `~/.openclaw/extensions/team-orchestration/` (bare-metal). Try the latter first when you're on a bare-metal systemd install -- if that path does not exist, try the Docker one.

The plugin version is shown in the system prompt's update directive (`from X to Y`). You do not need to fetch it separately.

## Five rules that shape the whole flow

Before the step-by-step flow, internalise these five rules. Getting any of them wrong will produce a broken update pass. Updates touch shared platform state across every agent -- the cost of a mistake is high, the cost of being careful is a few extra searches and a short question to the operator. Be careful.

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

### Rule C -- Updates are dangerous. Search before you assume

Updates rewrite agent-owned state across the whole system. Getting the scope wrong or acting on a half-understood instruction can corrupt memory, break skills, or silently remove work the operator relies on. Before you execute *any* action from an update file, you need to actually know what you're doing.

- **Search Fold** for every named thing the update mentions (skill names, config keys, file paths, concept names). Use the `pepper` MCP tools with descriptive natural-language queries across the relevant project slugs (`agency-agent`, `openclaw`, and any others listed in `engram/memory.md`). Check what exists now before you decide what the instruction should produce.
- **Check the current skills** the update references -- load them via `skills_load` or `context_search` and read them. A release note written months ago may refer to a skill that has since been renamed or replaced. Verify before editing.
- **Check the docs** (OpenClaw docs at the path in your `## System paths` block, plus any docs the update cites). Do not guess API shapes, config keys, or tool names -- look them up.
- **Check the workspaces** before sweeping. Read one or two agent workspaces as samples to confirm the update's premise still holds ("does this file still contain the pattern the update wants me to fix?"). If the premise is stale, the action may be wrong.
- **Search, then search more.** If one query returns nothing useful, try different phrasing. Two unrelated queries that both come up empty tell you something the instruction didn't: the thing is gone, renamed, or never existed here. That is a decision to escalate to the operator, not to "just do it".

Assumption is the failure mode. When in doubt, search again. When still in doubt, Rule D (below) covers escalation.

### Rule D -- Confirm with the operator before any change or removal that might touch their work

When an action would **change** or **remove** something, pause and ask yourself: could the operator care about this? Did they write it, customise it, build something on top of it, or reference it from elsewhere? If any of those are plausible, stop and check before acting.

- Keep the question short. One sentence for the ask, one for context. Example:
  > "The 0.1.8 update wants me to delete the `foo-helper` skill. It looks customised -- last edited by you. Delete, merge, or skip?"
- Offer more detail if they ask ("tell me more", "what does the update say?") -- don't open with a wall of text.
- Common trigger cases: an update contradicts a skill the operator has edited; an update removes a config key the operator has added values to; an update rewrites `engram/memory.md` content the operator has curated; an update replaces a file the operator has customised.
- **Default to merging, not overwriting.** If the update's intent is "add section X" and the operator already has a hand-written section X, merge the two rather than replacing. If the update's intent is "remove reference to Y" but the operator references Y from a custom skill, flag it as a conflict and ask -- don't silently leave the reference.
- If you're genuinely unsure whether the operator cares, ask. The cost of one short question is tiny; the cost of silently clobbering their work is enormous.

This rule applies in addition to Rule B's "flag supersession decisions". Rule B is about planning the sequence; Rule D is about the operator's own work colliding with what the update wants.

### Rule E -- If an update needs a gateway restart, do it, but warn first

Some updates are only fully applied after a gateway restart (config changes that require a fresh boot, plugin reloads, env var propagation, schema migrations that run at startup). If you determine that a restart is needed to finish an update, **go ahead and do it** -- do not leave the system in a half-applied state waiting for the operator to notice. But warn them first so the disconnect doesn't come out of nowhere.

- Send a short heads-up message **before** calling `site_admin(action: "restart")`. Something like:
  > "All the on-disk changes are in. I need to restart the gateway to finish applying this update -- the page will briefly disconnect, give it a few seconds and it'll reconnect automatically."
- Then trigger the restart: `site_admin(action: "restart")`. That call returns immediately; the actual restart happens a moment later and drops the WebSocket connection, so the warning must come **before** you call it. Do not try to send further messages after calling restart -- they will not arrive.
- If multiple updates in the same walkthrough require a restart, batch them: apply all their on-disk changes first, then do one restart at the end. Tell the user that's what you're doing.
- If the update explicitly says "no restart needed", trust it -- don't restart defensively.
- The system-prompt update directive itself never requires a restart (it reads `update-db.json` on every turn). Only restart if the update's content says to.

Follow these steps one at a time. Do not skip ahead. Do not parallelise.

### Step 1 -- Read state and the full pending set

Identify the invocation mode (see "Invocation modes" above) first, then:

1. **Mode 1 or 2:** Read the **update state file** at the path shown in the directive (or manual-run fallback: `~/.openclaw/workspaces/main/.openclaw/update-db.json`). Note `lastVersion`. If the file does not exist, assume `"0.0.0"`. **Mode 3:** skip this -- the user's range is your filter.
2. List files under the **shipped updates folder** from the directive (recursively through year folders). Collect filenames that match `<semver>.md`.
3. Sort them by semver (ascending). `0.1.9.md` comes after `0.1.8.md`. `0.1.10.md` comes after `0.1.9.md` (numeric compare, not lexicographic).
4. Apply the filter:
   - **Mode 1 or 2:** keep files whose version is **strictly greater than** `lastVersion` and **not greater than** `currentVersion`.
   - **Mode 3:** keep files that match the user's explicit range (per "Invocation modes" parsing). If a requested version has no shipped file, note it to report in Step 4 -- do not guess.
5. If the filtered list is empty, there's nothing to apply. Tell the user briefly ("Already up to date" for Mode 1/2; "No shipped files match that range" for Mode 3) and stop. Do not touch `update-db.json`.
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

Once you've walked through every new update, branch by mode:

**Mode 1 or 2** -- automatically bump the db:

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

**Mode 3** -- ask before bumping the db:

1. Summarise what you did: "Walked through 0.1.11 and 0.1.12 (2 files). All agent-workspace actions applied across <N> workspaces. Any platform-level actions applied once."
2. Ask once:
   > "Should I also record this as applied (bump `update-db.json` to 0.1.13), or leave the state file alone for this rerun?"
3. If they say bump: write the db as in Mode 1/2 above. If they say leave it (or don't specify): do not touch `update-db.json`.
4. Tell the user you're done. One sentence.

Default to leaving it alone on silence -- reruns and persistence are distinct intents, and a later Mode 1 run will re-process anything that's now behind, which is idempotent for well-written release notes.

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
- **Rules A through E are not optional.** Agent-workspace actions must sweep every agent (A). Pending updates must be read and planned as a set before any disk writes (B). Search Fold / skills / docs before acting on any instruction (C). Changes or removals that might touch operator-authored work need a short confirmation question first, with a merge default (D). Gateway restarts get a user heads-up before the `site_admin(restart)` call, never after (E). Doing it one-update-at-a-time, main-only, without searching, and without asking the operator is the exact shape that corrupts the system.
