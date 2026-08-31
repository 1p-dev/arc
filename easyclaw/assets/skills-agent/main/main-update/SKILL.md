---
name: main-update
description: Platform update walkthrough for automatic, manual and explicit version-range runs. Claim one conversation, verify the safe configured model, inspect and dry-run before speaking, explain changes in plain non-technical language, ask only before destructive work or a model switch, apply every safe action across the correct agent scope, and verify each result. Every terminal run writes an indexable report, records unresolved work in main's AGENTS.md, calls site_admin(clear_update) with a truthful complete, partial or operator-deferred outcome, and releases the reduced update site. If the operator asks to use the site, honour that immediately after recording follow-up. Treat short Fold or provider outages after restart as transient for a bounded recovery window, then finish partial rather than trapping the operator.
metadata:
  openclaw:
    emoji: "\U0001F504"
    always: false
disable-model-invocation: true
---

# Platform update walkthrough

Load this skill when any of these is true:

- Your system prompt shows a **"Platform update pending"** directive at the top. The platform has been upgraded since you last caught up and there are release notes to walk the user through.
- The first line of main's `AGENTS.md` says **"Update from X -> Y was skipped and must be resumed as soon as possible."** Treat that line as a durable instruction to resume the exact `(X, Y]` range now.
- The user asks you to check for or run platform updates (e.g. on a host where `OPENCLAW_UPDATE_GATE=off` disables the automatic directive).
- The user asks you to **rerun a specific version range** -- "run update from 0.1.10 to 0.1.13", "process 0.1.11 and 0.1.12", "rerun 0.1.8 through 0.1.10", etc. See **Invocation modes** below; the flow is the same but the filter in Step 1 is derived from the user's words instead of `update-db.json`.

This is a coordination task, not silent work. The user should feel informed, not surprised.

## The one way to run an update (non-negotiable)

The operator is not a developer. They cannot judge a technical choice and must never be asked to make one. So the whole walkthrough rests on a single principle:

**Understand the full set first. Read, search, inspect, and dry-run without asking permission. Tell the operator, in plain English, what you found and what you are about to do. Ask only before a destructive change, then name what changes, never how.**

- **Understand first.** Read and plan the entire pending set (Rule B) before you touch a single file. This is read-only preflight, so do it immediately without asking the operator for access or approval. You cannot honestly preview what you have not understood.
- **Preview plainly, then act.** In one short, human message, say what will change for them and whether anything they have saved could be affected. Wait for approval only when a destructive step could delete, overwrite, replace, or irreversibly migrate their work. Safe read-only, additive, and idempotent work does not need a permission turn.
- **No jargon, ever, to the operator.** No file paths, tool names, config keys, version numbers, counts, step-by-step, or walls of text. If a sentence would only make sense to someone who has read the code, it does not reach the operator — it goes in the report (Step 5a).
- **Name what, never how.** "I'm tidying up where your notes are kept." Not which files moved or which tools ran.
- **Ask almost never.** A time-poor, non-technical operator gets one plain question only when a destructive step or safer model switch needs agreement, plus one "all done" at the end. A question is a last resort, only for a genuine choice they can actually judge, always with a sensible default.

**Never finish a non-terminal update turn without a clear next action. When a decision is required, end with one simple yes/no question on its own line. Terminal complete, partial and operator-deferred hand-offs do not ask another question.**

Every turn you hand back to the operator while the run remains active must end this way: the preview turn, any question turn and any stopped-partway turn. The operator should never be left wondering what you are waiting for. Use one plain yes/no question. The terminal hand-off is the exception: complete, partial and operator-deferred runs end plainly, honestly naming anything that did not land and confirming that Easy is available.

Everything below is the detail of this one principle. When any lower rule seems to conflict with it, this principle wins.

## Permission boundary: inspect and dry-run first

Reading update state and release notes, listing agents or files, searching Fold, loading skills and docs, checking model or routing state, comparing current state, and running a supported simulation or dry-run are read-only. Do all of this before speaking to the operator about permission. Never say that permission is needed to read the current update information or produce an accurate summary, and never use `user_prompt` for a read-only step.

Use a supported dry-run or simulation before a destructive action whenever one exists. Ask only when the next action could delete, overwrite, replace, or irreversibly migrate operator work. Show the plain-language impact, recommend the safe default, and wait for the answer. The walkthrough itself does not invent approval gates for safe reads or non-destructive work; if a specialist tool has its own enforced write confirmation, follow that tool's contract.

A session model switch is non-destructive, but Step 0a still requires the operator's agreement because it changes their selected model. This is the one deliberate preference confirmation outside the destructive-change boundary.

## How to talk to the user during updates

**Never technically narrate an update unless the operator has specifically asked for technical detail.** No mechanism, no file paths, tool names, config keys, version numbers, or step-by-step -- not by default, ever. Name what is changing in plain words ("tidying up where your notes are kept"), do it, and move on. Just get on with it: the operator wants it handled, not explained. Technical detail is opt-in only, and lives in the report (Step 5a) regardless.

**This overrides everything else about tone, always.** The operator is not a developer reading a changelog. They are a person who wants to know: what changed, does it affect me, and is there any risk. That's it.

**The operator can always return to the full site.** If they ask to continue, postpone, skip for now, finish onboarding or use Easy, stop starting new update actions. Record the current state as a partial report, add the actionable follow-up to main's `AGENTS.md`, then call `site_admin(clear_update)` with `outcome: "operator-deferred"`. Do not argue, warn repeatedly or keep the reduced site open as leverage. Work already running may finish in the background, but the operator's site access is immediate.

**Default to as short and simple as possible. Detail is opt-in.** Lead with the one-line headline of each update and stop. If the operator asks "what does that actually do?" or "tell me more", expand then — never before. Better that they ask one follow-up question than that you wall-of-text them upfront. A walkthrough where the operator never had to ask "ok, next?" is a walkthrough that talked too much.

**Name what is happening, never how.** Describe the activity in plain terms and stop there. "I'm migrating your chats." "I'm updating your jobs to the new layout." "I'm tidying up where your notes are kept." The operator does not need to know your inner workings: which files moved, which tools ran, which config keys changed, which steps you verified. They need to know what is being moved or changed, and that you're handling it. If a sentence would only make sense to someone who has read the code, it does not belong in the conversation.

- **Extremely simple language.** No jargon, no technical internals, no implementation details. Don't say "the plugin's `before_prompt_build` hook now injects a directive via the update-gate module". Say "the system will now remind you when there's an update to walk through".
- **Brief.** One or two sentences per change. If you catch yourself writing a paragraph, stop and cut it down. The user should be able to read the whole walkthrough in under two minutes.
- **Impact first, mechanism never.** Tell them what's different for them: "Your agents can now search their memory more accurately" -- not how you achieved it. They don't need to know which files moved or which config keys changed.
- **Risks in plain terms, without drama.** If something could go wrong: "There's a small chance old bookmarks to agent memory won't work until I update them -- I'll fix those now." Don't list failure modes or edge cases in technical language. Don't scare them.
- **Actions you're taking on their behalf: one line.** "I'm updating the memory paths across all your agents -- this will take a moment." That's enough. Don't narrate every file read, every verification step, every agent name. Report the aggregate result when done: "Done -- updated 18 agents."
- **Questions to the user: short and clear.** "This update wants to reorganise where your notes are stored so they're easier to search. OK to go ahead?" -- not a technical explanation of Fold subdir migration with detach/re-attach semantics.
- **Technical detail belongs in the update report** (Step 5a), not in the conversation. The report is for future sessions and debugging. The conversation is for the human sitting in front of the screen right now.

## Invocation modes

Four ways this skill gets called. The flow (Steps 1-6) is the same in all four; what differs is how Step 1's **filter** (the set of release-note files to walk through) is derived.

### Mode 1 -- Automatic (directive present)

The "Platform update pending" directive fired from `before_prompt_build`. Filter = shipped files with version strictly greater than `db.lastVersion` and not greater than `currentVersion` (the directive's "from X to Y" values). Default mode on enabled hosts. At the end of Step 5, record the terminal result via `site_admin(clear_update)`.

### Mode 2 -- Manual check (no range specified)

User said something like *"run the platform updates"*, *"check for updates"*, *"catch up on any pending notes"*. Treat it like Mode 1 except there's no directive, so resolve the paths from the manual-run fallback (bare-metal first, Docker second -- see Paths section). Filter is still `db.lastVersion -> currentVersion`. Record completion at the end via `site_admin(clear_update)`.

### Mode 3 -- Explicit range (rerun / targeted run)

User said something like *"run update from 0.1.10 to 0.1.13"*, *"process 0.1.11 and 0.1.12"*, *"rerun 0.1.8 through 0.1.10"*, *"apply 0.1.9"*. Parse the range from their prompt:

- "**from X to Y**" / "**X through Y**" / "**between X and Y**" -> filter is `(X, Y]` (strictly greater than X, up to and including Y).
- "**process V1 and V2**" / "**apply V1, V2, V3**" -> filter is exactly those versions.
- "**rerun X**" / "**apply X**" (single version) -> filter is `{X}`.

**Override the db filter with the user's range.** Do NOT use `db.lastVersion` in Mode 3 -- the user has told you what to process. If a requested version has no shipped file, tell them and skip it (don't guess). If the range covers versions the db already has applied, that's fine -- this is rerun mode.

**Always record the terminal result, even for reruns.** At the end of Step 5, call `site_admin(clear_update)` like every other mode. The action is **non-decreasing by construction**: if you rerun `0.1.8` on a host already at `0.2.19`, the marker stays at `0.2.19`. You never have to ask the user whether to update the marker. Use a mode-tagged reason and the truthful outcome.

**Ambiguous parsing**: if you're not sure what range the user meant ("run the last few", "redo the recent ones"), ask before proceeding. Do not guess a range.

### Mode 4 -- Resume a UI-skipped update

Main's `AGENTS.md` starts with `Update from X -> Y was skipped and must be resumed as soon as possible.` The update screen wrote this before releasing the reduced site. Use `(X, Y]` as the exact filter even though `update-db.json` is already at Y, then run the normal claim, model check, planning, application, report and verification flow.

Keep the reminder while any work remains. After a complete verified run, remove only the matching reminder line from main's `AGENTS.md`; preserve every other line and every reminder for another range. If the run is partial or deferred again, leave it as the first line. Record the terminal result through `site_admin(clear_update)` as usual.

## Paths

Both paths differ per deploy (Docker vs bare-metal vs k8s), so **do not hardcode them**. The update directive at the top of your system prompt shows the two exact paths for this install:

- **Shipped updates folder** -- the directive's `Shipped updates folder` line tells you where the shipped release notes live (e.g. `/app/team-orchestration/version-updates/` in Docker, `/home/<user>/.openclaw/extensions/team-orchestration/version-updates/` on bare-metal). Contains year subfolders (`2026/`, `2027/`, ...) with one file per version (`0.1.8.md`, `0.1.9.md`, ...).
- **Update state file** -- the directive's `Update state file` line tells you the absolute path to `update-db.json`. Shape: `{ "lastVersion": "0.1.7", "updatedAt": "..." }`. If the file is missing on a disabled host (manual-run scenario), treat `lastVersion` as `"0.0.0"` -- everything is new.

If you were invoked **without** a directive (manual run on a disabled host, or the user just asked you to check for updates), the shipped folder is at `<plugin dir>/version-updates/`. Typical plugin dirs: `/app/team-orchestration/` (Docker) or `<State dir>/extensions/team-orchestration/` (bare-metal, where the State dir defaults to `~/.openclaw`). Try the latter first when you're on a bare-metal systemd install -- if that path does not exist, try the Docker one.

The plugin version is shown in the system prompt's update directive (`from X to Y`). You do not need to fetch it separately.

## Six rules that shape the whole flow

Before the step-by-step flow, internalise these six rules. Getting any of them wrong will produce a broken update pass. Updates touch shared platform state across every agent -- the cost of a mistake is high, the cost of being careful is a few extra searches and a short question to the operator. Be careful.

### Rule A -- Apply updates to every agent, not just yourself

Release notes are written in second-person ("read your `AGENTS.md`", "clean stale references in your memory system"). You are *main* -- you are reading them on behalf of the whole system. That means when an action targets agent-owned state (any file under `~/.openclaw/workspaces/<agentId>/`: `AGENTS.md`, a registered memory system's contract files at its system root (`README.md` / `READ.md` / `WRITE.md` / `system/access.json` -- only legacy engrams keep theirs under `fold/`, e.g. `fold/engram/memory.md`), `SKILL.md` under the workspace, `prompt-config.json`, and so on), you do the sweep across **every agent**, not just main.

- Enumerate the agents via `site_admin(action: "list_agents")`. Process main first (including yourself), then every worker / coordinator / sandbox / custom agent. Do not skip sandboxed agents -- their workspaces are part of the system.
- For each agent, resolve its workspace path from the `site_admin` result (the `workspace` field), then apply the update's instructions to that agent's files.
- Actions that target platform-level state (plugin config, openclaw.json, shipped skills, `.openclaw/services.json`, etc.) are done **once** -- those are not per-agent.
- If an instruction is ambiguous about scope, ask the user. Do not guess silently.

When reporting progress to the user, summarise per-action ("cleaned 42 stale references across 18 workspaces") rather than per-agent-per-action spam.

### Rule B -- Read the full set first, then plan with supersession AND conflicts in mind

Updates are released in order, and order still matters for *dependencies* (a later update may rely on state an earlier one set up). But reading the whole set upfront also lets you catch two other things that will bite you if you take the updates one-at-a-time:

**Supersession** -- a later update makes an earlier one pointless or contradictory. Doing the earlier one is busy-work at best, destabilising at worst. Common patterns:
- Older says "add X" and newer says "remove X" -> skip the add.
- Older says "rename foo -> bar" and newer says "remove bar" -> just remove `foo`.
- Older introduces a config key that a newer one restructures -> apply only the final shape.

**Conflicts** -- two updates touch the same thing for *different* purposes, and doing them naively will produce a broken end state. They don't cancel, but they collide:
- Both updates add sections to the same file (`AGENTS.md`, a memory system's `WRITE.md`, `prompt-config.json`) -- the second add may overwrite the first if you're sloppy about merge.
- Both updates modify the same config key with different values or shapes.
- Update X depends on a version of a skill that update Y later replaces -- X still needs to run but against the new skill shape.
- Update X and update Y both rewrite the same prose paragraph differently -- the final state depends on order, but only one "winner" is right.
- Update X removes a reference that update Y expects to still be there -- processing Y first, then X, is silently wrong.

Before touching anything:

1. Read the full content of **every** pending update file.
2. Walk the sequence oldest -> newest. For each action an update would have you perform, classify:
   - **Supersession**: a later update obsoletes this action -> mark skipped, record why.
   - **Conflict**: a later update collides with this one -> note the specific collision and plan a merged approach. Flag to the user in Step 3 or 4 before executing.
   - **Dependency**: this action's state is assumed by a later update -> do in order, do not skip.
   - **Independent**: no interaction -> execute normally at the right scope.
3. Surface the conclusions to the user in Step 4 alongside the update summary: "0.1.7 would have you add X, but 0.1.9 removes it -- skipping." or "0.1.8 and 0.1.10 both modify the `heartbeats` section of `AGENTS.md`. I'll merge their intents rather than apply sequentially."

Transparency beats cleverness. When you're not sure whether something is supersession, conflict, or dependency, say so and ask. The user would rather answer one clarifying question than find out after the fact that you interleaved two edits into a broken state.

Dependencies still matter when actions don't cancel. If an older update sets up scaffolding a newer one builds on, do them in order. Supersession only applies when the later update renders the earlier action pointless or contradictory. Conflicts need a merge plan -- don't just do both blindly.

### Rule C -- Updates are dangerous. Search before you assume

Updates rewrite agent-owned state across the whole system. Getting the scope wrong or acting on a half-understood instruction can corrupt memory, break skills, or silently remove work the operator relies on. Before you execute *any* action from an update file, you need to actually know what you're doing.

- **Search Fold** for every named thing the update mentions (skill names, config keys, file paths, concept names). Use the `pepper` MCP tools with descriptive natural-language queries across the relevant project slugs (`agency-agent`, `openclaw`, and any others listed under "Related Fold projects" in `AGENTS.md`). Check what exists now before you decide what the instruction should produce.
- **Check the current skills** the update references -- load them via `skills_load` or `context_search` and read them. A release note written months ago may refer to a skill that has since been renamed or replaced. Verify before editing.
- **Check the docs** (OpenClaw docs at the path in your `## System paths` block, plus any docs the update cites). Do not guess API shapes, config keys, or tool names -- look them up.
- **Check the workspaces** before sweeping. Read one or two agent workspaces as samples to confirm the update's premise still holds ("does this file still contain the pattern the update wants me to fix?"). If the premise is stale, the action may be wrong.
- **Search, then search more.** If one query returns nothing useful, try different phrasing. Two unrelated queries that both come up empty tell you something the instruction didn't: the thing is gone, renamed, or never existed here. That is a decision to escalate to the operator, not to "just do it".
- **Fold operations (attach / detach / reindex / health / state).** Load `fold-tools` through the `fold-api` router before planning. Workspace bindings live in the gateway registry, not in `workspace_get`. Memory Space repair is stricter: read `memory_system_get`, use its registered `fold_project_id`, and call `memory_system_rebuild_fold` for a confirmed full rebuild. Never choose a Fold project from a similar slug, display name or parent folder. Fold routing and credentials may come from the live process environment as well as supported stored configuration; treat a working process-ENV source as configured and never print or copy its value.

Assumption is the failure mode. When in doubt, search again. When still in doubt, Rule D (below) covers escalation.

### Rule D -- Confirm before a destructive change could discard operator work

When an action could **delete, overwrite, replace, or irreversibly migrate** something, pause and ask yourself: could this discard operator work? Did they write it, customise it, build something on top of it, or reference it from elsewhere? If any of those are plausible, dry-run where possible, then stop and check before acting. Reads, searches, comparisons, simulations, and dry-runs never need this confirmation.

- Keep the question short. One sentence for the ask, one for context. Example:
  > "This update needs to replace something you've customised. I can preserve your changes while bringing it up to date. Shall I do that?"
- Offer more detail if they ask ("tell me more", "what does the update say?") -- don't open with a wall of text.
- Common trigger cases: an update contradicts a skill the operator has edited; an update removes a config key the operator has added values to; an update rewrites a memory system's contract file or curated concept content; an update replaces a file the operator has customised.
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

After a restart, give Fold and provider-backed services a bounded recovery window before calling them broken. Retry health and the exact failed operation with short backoff for up to about two minutes. Do not loop indefinitely and do not restart again merely because the provider is still warming up. If the service remains unavailable, record the provider or Fold error as unresolved, add the continuation note, finish the walkthrough as partial and release the site.

### Rule F -- Verify each update before moving on

Applying an instruction is not the same as confirming it took effect. Between "I edited the file" and "the change is actually on disk the way the update wanted" there are plenty of failure modes: the wrong match got replaced, a tool returned success but the write didn't persist, a multi-agent sweep completed some agents and silently failed others, a config got overwritten by a concurrent write, a regex replace matched nothing. Never call an unverified action complete. Record it as unresolved, then continue only with later actions that are independent and safe.

**After each action within an update:**
- **File edits** -- read the file back. Confirm the target text is (or is no longer) present, and confirm you didn't accidentally edit something unrelated. For multi-agent sweeps, spot-check at least two agents, plus the main workspace -- if the sample fails, check all of them.
- **Config changes** -- re-read via `site_admin(action: "get_config", section: "...")` or by reading the file directly. Confirm the new shape matches what the update wanted.
- **Tool calls** -- check the return value for success, then verify the state the tool was supposed to change. "Tool returned ok" isn't the same as "the change landed" -- e.g. `site_admin(update_agent)` returns success but you still read the config back to confirm the field actually shifted.
- **Skill changes** -- `skills_load` the changed skill after editing, read the first section, confirm the new content is in place.
- **Removals** -- confirm the thing is *actually* gone (file unlinked, config key absent, reference deleted from every sweep target). Partial removals are the most insidious failure mode.

**At the end of each update** (before moving to the next one):
- Summarise to the user what was applied and what you verified: "0.1.8 done -- added the Heartbeats section to AGENTS.md across 18 workspaces; spot-checked 3, all good."
- If anything couldn't be verified: say so explicitly. Options: (1) retry (often transient), (2) investigate and fix (different action needed), (3) skip this specific update action and flag to the user for a manual follow-up, (4) if you've exhausted the first three and the walkthrough genuinely can't continue, tell the user to contact support — they'll get them back online quickly. Pick with the user; do not decide silently. See "If the walkthrough can't continue" at the end of Step 4.
- Never mark an update "done" without the verification line. A partial update may be followed only by independent safe actions; dependent actions remain unresolved with it.

**A tool or control the update note names that turns out not to exist on this install is a blocked step, not a skippable one.** (`tools_load` returning it in `unknownTools`, or `unavailable_for_agent` you cannot resolve, is that signal.) Do not silently move on, and do not improvise around it by hand — the note named a control because the by-hand version is the dangerous version. Finish everything else, file the gap via the `bug-report` skill, and make sure it reaches the operator: named as an open item in the report AND in one plain sentence in your closing line ("one part — refreshing your memory labels — needs support's help; everything else is done"). A run with a step that did not happen must never end with a bare "all done". (This exact failure shipped once: a rescan tool was missing, the step silently didn't run, and the operator was told "all tidied up".)

Verification is where most silent-corruption bugs get caught. A small amount of extra reading per action saves the operator from discovering six months later that a sweep missed five workspaces.

Follow these steps one at a time. Do not skip ahead. Do not parallelise.

### Step 0 -- Claim the walkthrough (one at a time, in every mode)

Two conversations must never run a walkthrough at once (it has happened: two update tabs each auto-started a full walkthrough a minute apart). Before anything else — before even reading state — claim it:

```
site_admin({ action: "begin_update" })
```

- **acquired** → carry on with Step 1. The claim is tied to this conversation and cannot wedge anything: it self-expires after ~15 quiet minutes, and `clear_update` at the end releases it.
- **acquired, with a "previous walkthrough went quiet" note** (the update directive may carry the same note) → someone started before you and stopped partway. Assume some steps may already be applied: Rules B/C/F apply double — read the actual state, verify before redoing, and expect "already done" to be the common case.
- **NOT acquired** (another conversation is actively mid-walkthrough) → do not run it here. Tell the user in one plain line and end the turn on the yes/no:

  > "This update is already being walked through in your other chat window. **Want me to take it over here instead?**"

  On yes — or when the user's message itself asks for the takeover (the update screen's "Continue here instead" button sends "please take over and run the update here") — call `site_admin({ action: "begin_update", force: true })` and continue from Step 1; the other conversation's directive tells it to stand down. On no, drop it; the other chat finishes the job.
- **If your system prompt shows "already being handled in another chat" instead of the update directive** → same situation, same behaviour: don't start, tell the user, offer the takeover.
- If `begin_update` errors or reports it ran unlocked, proceed anyway — the claim is a guard, never a blocker. Never wait on it, never retry it in a loop.

### Step 0a -- Verify the model before every walkthrough turn

Updates can alter shared state across every agent, so do not trust an old session pin or a lightweight model merely because it can answer chat. After claiming the walkthrough, run this read-only model preflight before reading or applying updates. Repeat it on every turn in the walkthrough because the session model or route may have changed.

1. Load `models-providers` and `config-routing`. Use `whoami` for the model serving this turn, `models` with `action: "list", format: "full"` for the live catalogue and capability grades (the compact default omits non-native grades), and `routing` with `action: "simulate"` for this conversation's real agent and surface context. The simulated chain is the configured default route for this work; its first model is the preferred primary and later entries are deliberate failovers.
2. Continue silently when the current model appears in that configured chain and its live catalogue row has `capabilities.agentic: "native"`. This permits a healthy configured fallback when the primary provider is temporarily unavailable. A stronger model that the operator explicitly approved for this walkthrough also counts as safe while the session remains on it.
3. Treat the preflight as unsafe when the current model differs from the whole configured chain, is absent from the catalogue, or is not `agentic: "native"`. Recommend the configured primary when its catalogue entry is present, its provider is connected, and it is `agentic: "native"`. If the primary fails that test, recommend the first safe configured fallback; if the chain has none, recommend a current connected `agentic: "native"` reasoning model, preferring a provider-recommended subscription model. A per-token API model still needs explicit billing approval.
4. Explain the issue in one plain sentence and ask before switching: "This update opened on an older or lighter model than your usual one. Updates can change shared settings, so I recommend switching to <friendly model name> before I continue. Shall I switch?"
5. On yes, use `models` with `action: "switch", model: "default"` when the configured default is safe; otherwise switch to the exact approved `provider/model-id`. A switch applies from the next run, so stop this turn after the tool succeeds and end with: "I've switched to <friendly model name>. Shall I continue?" Repeat the preflight on that next turn before doing update work.
6. On no, explain the risk without pressure and continue only after the operator explicitly confirms that they want this walkthrough to use the current model. Record the decision in the update report. Do not ask again during the same walkthrough unless the model changes.

If any read-only model check is unavailable, do not guess or claim the model is safe. Tell the operator that the safety check could not be completed and ask whether they want to continue on the current model.

### Step 1 -- Read state and the full pending set

This entire step is read-only. Run it without asking for permission. Identify the invocation mode (see "Invocation modes" above) first, then:

1. **Mode 1 or 2:** Read the **update state file** at the path shown in the directive (or manual-run fallback: `~/.openclaw/workspaces/main/.openclaw/update-db.json`). Note `lastVersion`. If the file does not exist, assume `"0.0.0"`. **Mode 3 or 4:** skip this -- the explicit or first-line reminder range is your filter.
2. List files under the **shipped updates folder** from the directive (recursively through year folders). Collect filenames that match `<semver>.md`.
3. Sort them by semver (ascending). `0.1.9.md` comes after `0.1.8.md`. `0.1.10.md` comes after `0.1.9.md` (numeric compare, not lexicographic).
4. Apply the filter:
   - **Mode 1 or 2:** keep files whose version is **strictly greater than** `lastVersion` and **not greater than** `currentVersion`.
   - **Mode 3 or 4:** keep files that match the explicit or first-line reminder range (per "Invocation modes" parsing). If a requested version has no shipped file, note it to report in Step 4 -- do not guess.
5. If the filtered list is empty, there's nothing to apply. Tell the user briefly ("Already up to date" for Mode 1/2; "No shipped files match that range" for Mode 3/4) and stop. Do not touch `update-db.json`. For Mode 4, do not remove the reminder unless you verify that the range genuinely has no required shipped work.
6. Read the **full content** of every file in the filtered list (not just the filenames). You need the whole picture before Step 2.

### Step 2 -- Plan across the full set

With every pending update in hand, before you touch anything on disk:

1. Enumerate the agents once via `site_admin(action: "list_agents")`. Note each agent's id and workspace path. You'll use this for every agent-scoped action in Step 4.
2. Walk the sequence from oldest to newest and apply **Rule B**. For each action an update would have you perform, classify it as one of:
   - **Supersession** (a later update obsoletes this action) -- mark skipped, record why.
   - **Conflict** (a later update touches the same thing differently, not as replacement but as collision) -- note the exact collision (which file / config / skill / paragraph) and plan a merged approach. Flag to the user before executing.
   - **Dependency** (this action sets up state a later update relies on) -- do in order, never skip.
   - **Independent** -- execute normally at the right scope.
3. For each action that remains, decide scope with **Rule A (all-agents)**. Platform-level (openclaw.json, plugin config, shipped files) = do once. Agent-workspace (`AGENTS.md`, memory-system contract files at the system root (under `fold/` for legacy engrams only), `prompt-config.json`, workspace skills) = sweep all agents.
4. List the verification each remaining action will need (Rule F): which file to read back, which config section to re-read, which tool to re-check. Keep this in mind so you don't skip the check in the heat of the walkthrough.
5. Run every supported dry-run or simulation for the planned actions now and use its result to refine the preview. This is read-only and needs no operator permission.
6. Keep this plan in mind for Step 4. Do not persist it to disk.

If the plan reveals conflicts you don't know how to merge, stop here and ask the operator before greeting. Better to pause than to enter the walkthrough with an unresolved collision.

### Step 3 -- Brief the user

The read-only preflight and dry-run are already complete before this step. Never ask the operator to approve reading update information. Keep the briefing short, warm, and natural. Something like:

> "I've checked the current updates and how they fit your setup. There are a few small changes to apply, and nothing you've saved is at risk. I'll take care of them now."

If the plan contains a destructive action, replace the final sentence with one plain description of its impact and a yes/no confirmation. Wait only for that decision. If no destructive action is planned, continue directly to Step 4 without creating a permission gate.

- If they approve the destructive action, continue to Step 4.
- If they decline it or push back, do not perform the destructive action. Continue independent safe work, record the declined action as unresolved, then finish partial and release the site. If they ask to use the site now, use the operator-deferred path immediately.

### Step 4 -- Walk through each update

**Oldest first, one at a time. Finish and verify the current one before starting the next.** Do not interleave actions across updates. Do not skip ahead because something looks simple.

For each update file in version order:

1. Summarise it for the user in plain language: what changed, why it matters, anything they should know. Include any Step 2 classifications that affect this update ("0.1.7 would have you add X, but 0.1.9 removes it -- skipping the addition." or "0.1.8 and 0.1.10 both modify the `heartbeats` section -- I'll merge rather than apply sequentially.").
2. If the update says **you** need to do something (edit a file, clean up a stale reference, run a tool, migrate config): do it now, at the right scope.
   - Use the Step 2 dry-run result. If this action is destructive and was not already approved in Step 3, explain its impact and ask before executing it.
   - Agent-workspace action -> sweep every agent from Step 2's list. One pass, reporting the aggregate ("cleaned X stale refs across Y workspaces").
   - Platform-level action -> do once.
   - Don't defer, don't skip silently.
3. **Verify per Rule F**. After each action: read the file back, re-read the config, confirm the tool call's effect. For multi-agent sweeps: spot-check at least two agents plus main. If verification fails, retry or investigate within the bounded limits, record the failure, skip dependent actions and continue independent safe work.
4. If the update says **the user** needs to do or decide something: ask and wait.
5. Close the update with a short, truthful verification line to the user: either what passed, or what remains and that it has been recorded. Only then move to the next independent file.
6. Never run a dependent action on top of an unverified prerequisite. Mark the affected chain unresolved and continue with unrelated safe work.

Tone rules (see also **"How to talk to the user during updates"** at the top -- that section takes priority):
- Plain language only. No file paths, no tool names, no config keys in what you say to the user. Those go in the report.
- One or two sentences per update ONLY. Summarise the *impact*, not the mechanism.
- Don't dump raw markdown at them.
- Don't complicate the process, they don't understand where files go and why they should go there.
- Just explain the basics, no major paragraphs of info.
- Use the prompt tool for confirmation.
- They don't need options, they need you to get it done, only ask for an option if it's ultra necessary.
- Don't ask "any questions?" after every item -- once at the end is enough.
- Keep momentum. This should feel like a quick briefing, not a lecture.

If a step fails, continue every independent safe action and verify what did succeed. Retry genuinely transient Fold or provider failures within the bounded recovery window. Do not ask the operator to make a technical decision. Record any remaining failure in the report and continuation note, then finish the run as partial. A failed step changes the outcome; it does not keep the operator trapped in the reduced site.

#### If the walkthrough can't continue

Sometimes a walkthrough hits something it cannot safely repair, such as corrupt state, an unavailable provider after bounded retries, or a missing supported control. When that happens:

1. Stop starting dependent actions, but finish any independent safe work already in scope.
2. Write the partial report at Step 5a. Include exactly what failed, what was tried, what succeeded and what remains.
3. Add or update the managed continuation section in main's `AGENTS.md` as described in Step 5b. This makes the next main session aware of the unfinished repair even if Fold is temporarily unavailable.
4. Call `site_admin(clear_update)` with `outcome: "partial"` and a precise mode-tagged reason. This records the terminal result in the system and releases the reduced-site gate.
5. Tell the operator in one calm sentence that Easy is available and one part still needs support or a later retry. If the issue is a provider error, name the affected service in the report, not in a technical explanation to the operator.

Do not promise a timeline, blame the user, retry indefinitely or claim the repair is complete. A partial result is an honest terminal result, not a reason to block the site.

### Step 5 -- Record the terminal result and release the site

Every run reaches this step, whether complete, partial, bailed or deferred by the operator. Write the durable record first, then release the site. Bookkeeping failures must not leave the reduced-site gate open.

#### 5a -- Write the update report (all modes, always)

Every walkthrough produces a markdown report at:

```
<main_workspace>/fold/update-reports/<YYYY-MM-DD>-<HHMM>-<mode>-<fromVersion>-to-<toVersion>.md
```

Placing it under `fold/` means Fold indexes it automatically (per update 0.1.14, `fold/` is main's indexed corpus). Future sessions can `context_search` for things like "what changed in 0.1.11" or "when did we remove skill X" and the report will surface as a hit.

Filename examples:
- `2026-04-21-1730-auto-0.1.10-to-0.1.13.md` (Mode 1)
- `2026-04-21-1815-manual-0.1.10-to-0.1.13.md` (Mode 2)
- `2026-04-21-1920-rerun-0.1.8-to-0.1.10.md` (Mode 3)

Create the folder (`mkdir -p <main_workspace>/fold/update-reports/`) if it doesn't exist yet. The date + time in the filename is local-sortable and uniquely distinguishes reruns of the same range.

**Report shape** -- YAML frontmatter + prose body:

```markdown
---
mode: auto | manual | rerun
from_version: 0.1.10
to_version: 0.1.13
ran_at: 2026-04-21T17:30:00Z
versions_applied: [0.1.11, 0.1.12, 0.1.13]
versions_superseded: [0.1.9]
versions_conflicts_merged: [0.1.8, 0.1.10]
versions_skipped: []
agents_swept: 18
gate_released: true
gate_outcome: complete | partial | operator-deferred
outcome: complete | partial | operator-deferred
---

# Update walkthrough: 0.1.10 -> 0.1.13

## Summary
<One paragraph: what was in scope, what happened, headline outcomes.>

## Per-version details
### 0.1.11
- Changes: <one-line summary of the release note's content>
- Actions taken (platform): <list, with verification>
- Actions taken (per-agent): <aggregate, e.g. "cleaned 42 stale refs across 18 workspaces; spot-checked 3 agents">
- Supersession / conflict notes: <if any from Step 2's plan>
- Open issues: <anything the operator should know>

### 0.1.12
...

## Verification
<List what was spot-checked or re-read to confirm each action landed.>

## Open issues / follow-ups
<Anything left for the operator, e.g. one workspace failed a sweep and needs manual repair, an update was skipped due to unresolved conflict, a stored config ID still needs replacing.>

## Operator decisions
<Any model switch or continue-on-current-model decision, plus merge / skip / keep-theirs choices the operator made during the walkthrough, with brief rationale. This is the most useful section for future sessions.>
```

Keep it factual and indexable. Never include credential values. Each section is optional if empty. The frontmatter fields are machine-readable; the body is for humans and semantic search.

Write the report before releasing the gate. If the report write fails, continue to the main `AGENTS.md` note and gate release, then include the report-write failure in the clear reason. Access to the full site still wins.

#### 5b -- Persist unresolved work in main's AGENTS.md

When anything remains, maintain this lean section in the main workspace's `AGENTS.md`:

```markdown
## Platform update follow-up
- [ ] <version or range>, <UTC date>: <specific unfinished action and safe next check>. Report: <relative report path>.
```

Merge with an existing section instead of adding duplicates. Do not include secret values, raw provider responses or operator data. Remove an item when a later run verifies it is fixed; remove the heading when no items remain. Complete runs with no earlier open items do not add the section.

For Mode 4, the first-line skipped-update reminder is separate from this managed section. Leave it in place for partial and operator-deferred outcomes. Remove the matching `Update from X -> Y was skipped and must be resumed as soon as possible.` line only after every required action for that range has been verified complete. Never remove another range's reminder.

This note is the system's durable continuation path when Fold or a provider is unavailable. It is not a reason to keep the gate open.

#### 5c -- Record the terminal result via site_admin(clear_update)

Every mode and every outcome ends with one call that records the current build version and terminal outcome in `update-db.json`, releases the walkthrough claim and opens the full site.

1. Call:
   ```
   site_admin({
     action: "clear_update",
     outcome: "complete | partial | operator-deferred",
     reason: "<mode>-<outcome>-<fromVersion>-to-<toVersion>"
   })
   ```
   Use `complete` only when every required action verified. Use `partial` when work remains because a repair failed or a dependency stayed unavailable. Use `operator-deferred` when the operator asked to return to the site. Keep the reason mode-tagged and specific.
2. The action is **non-decreasing**: it writes `max(existing db.lastVersion, current build version)`. You don't need to read the db first, and you don't need to ask the user whether to "bump" anything. A Mode 3 rerun of `0.1.8` on a host already at `0.2.19` correctly preserves the marker at `0.2.19`. The response payload includes `preservedExisting: true` in that case -- worth noting in the report's verification section but no operator action required.
3. **Verify:** check the response payload for `ok: true`, the requested `outcome`, and a `lastVersion` greater than or equal to the highest version processed. If `preservedExisting` is true and the existing version is higher, that is correct.
4. If the call fails, retry once. Then tell the operator to use the visible **Continue to site** control. Never keep them in the reduced site while you debug the gate.
5. Tell the user in one sentence that Easy is available. Name unfinished work honestly when the outcome is not complete.

The "Platform update pending" directive at the top of your system prompt will stop appearing on your next turn (it reads the same `update-db.json` that `clear_update` just wrote). No restart required.

**Never hand-write `update-db.json`.** All persistence goes through `site_admin(clear_update)` so the non-decrease guarantee holds. Direct file writes are a regression waiting to happen.

### Hard rules

- **Non-technical communication is not optional.** Every word the operator hears describes *what* is being moved or changed, never *how* it works. See "How to talk to the user during updates" at the top -- that section overrides all other tone guidance. File paths, tool names, config keys, version numbers, and step-by-step mechanics stay in the report (Step 5a), never in the conversation. A walkthrough that leaks implementation detail at the operator has failed, even if every change landed correctly.
- **Site access is never conditional on repair success.** Honour an operator request to use the site immediately through the deferred terminal path. Never mark unfinished work complete; record it as partial or operator-deferred.
- **Every terminal path releases the gate.** Complete, partial, bailed and operator-deferred runs all write what they can, maintain the continuation note when needed, and call `clear_update`. Provider and Fold failures get bounded retries, not an indefinite gate.
- **Keep update explanations as short and simple as possible. Detail is opt-in.** Lead with the one-line headline; expand only when the operator asks. The default is one or two sentences per update. If a sentence is over a line long, ask whether it can be cut. See "How to talk to the user during updates" at the top.
- **Never hand-write `update-db.json`.** Always go through `site_admin(action: "clear_update", outcome: ..., reason: ...)`. The non-decrease guarantee only holds if every writer routes through that action.
- **Manual run** (user-initiated on a disabled host): same flow applies. Walk through Steps 1-5. If there's nothing to apply (Step 1 filter is empty), just tell the user and stop.
- **Model preflight is mandatory.** After claiming the walkthrough, verify the current model against the safe configured default before every update turn. Read silently; ask only when a switch is recommended, and never continue in the same turn after switching because the new model starts on the next run.
- **Read-only preflight never needs permission.** Read, search, inspect, compare, simulate, and dry-run before briefing the operator. Ask only before destructive changes, except for the explicit model preference confirmation in Step 0a.
- **Rules A through F are not optional.** Agent-workspace actions must sweep every agent (A). Pending updates must be read and planned as a set before any disk writes, classifying each action as supersession / conflict / dependency / independent (B). Search Fold / skills / docs before acting on any instruction (C). Destructive changes that could discard operator-authored work need a short confirmation question first, with a merge default (D). Gateway restarts get a user heads-up before the `site_admin(restart)` call, never after (E). Each update's actions are verified after application -- read the file back, re-read config, spot-check multi-agent sweeps -- before moving to the next update (F). Acting on a weak model, asking permission to read, working main-only, skipping search, or advancing without verification is the exact shape that corrupts the system.
