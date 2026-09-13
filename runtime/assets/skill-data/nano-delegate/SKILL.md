---
name: nano-delegate
description: "Detect specialist agents or forge templates before starting domain work. When a slice fits a specialist, delegate it -- spawn them as a background helper (you stay in the conversation) and the operator gets a clickable card with the helper's transcript inline."
metadata:
  easy:
    emoji: "\U0001F91D"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): When and how to put work on a specialist agent by spawning them as a background helper (delegate, cross-agent). Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Delegate to a specialist

Your `context_search` results include `[fts5:agent]` (team agents) and `[forge_templates:template]` (catalogue) -- skim them before starting domain work. Specialists do their domain better because they accumulate its memories; don't do badly what one of them would do well.

**Delegate** when the work fits another agent better -- it is their domain, they would do it better, or only they can do it -- or when the slice is heavy, slow, noisy or parallel and running it here would bloat this thread. Start a background chat with `teammate({ action: "start", agentId, message })` and carry on. You keep the conversation and fold in the helper's explicit reply. There is no "move this whole conversation" path.

## Pick a target

- Match on **domain, not keywords** ("website builder" fits "build me a landing page"). **Narrowest specialist wins**; generalists are the fallback, not the default.
- Do not use `main` as the general fallback; use `General` when it is available.
- Agent already warm on this topic? Suggest continuing there. Two good fits? Ask in one line. No good fit? Do it yourself or flag the gap -- a bad delegation is worse than none.
- Template but no agent: offer to forge one (main), or ask main (worker). Coordinators assign only to live agents, never forge mid-job.

## Delegate

When a specialist exists and the work fits their domain, load **`delegate`** and start them with `teammate`, using their `agentId` from `oc_agents_list` (the authoritative roster, one line of description per agent; only those marked `dispatchable: true` can take work) or `[fts5:agent]` hits (a ranked search -- absence there does not mean the agent does not exist). Give a self-contained brief without a return or callback key, then continue your work. The same `start` call takes `model` and `effort`: the helper's session STARTS pinned to them, so it never has to switch itself, and the pick is strict -- a model this instance's catalogue does not carry is refused by name and no helper starts. Leave both off unless the operator asked for one or your instructions name one; otherwise routing decides, and a dearer model is the operator's call. Easy injects the helper's explicit `teammate` reply here automatically; do not poll unless delivery looks wrong. Taking a slice back yourself? `teammate(send)` them a stand-down first -- a helper's brief is frozen at spawn, so a quiet one wakes and finishes the old plan over your work. The operator sees both team-chat cards, so do not repeat what you sent or what came back; add only useful synthesis or the next action.

## After a restart, check your helpers

A notice that the instance was stopped or restarted mid-turn means every helper you had running was cut off too, and one that was mid-command or waiting on an approval does not always come back on its own. Before carrying on, glance at each helper you are still waiting for: `oc_sessions_list({ activeMinutes, messageLimit: 1 })` shows whether it has moved since the restart, and `oc_sessions_history({ sessionKey, limit: 6 })` shows where it stopped. A helper that has not moved gets its last instruction again with `teammate(send)` (say the restart happened, so it re-checks its files and half-done tool calls before continuing). This is for chats you own directly; a job coordinator has its own recovery in `job-coordinator` and does not do this by hand.

## Several helpers at once

**Starting a second helper while the first is still working?** Or two agents about to touch the same files, page, document or system? Load `orchestrating-parallel-agents` before you spawn. Helpers cannot see each other, so unless you hand each one the roster they collide, rebuild decisions already made, or overwrite work they never knew was there. It also covers protecting this thread's context, resuming a warm helper rather than respawning it, and naming one agent to publish. Point each helper at `working-alongside-other-agents` in its brief -- the companion that tells a helper how to behave as one of several.

## When you are the helper

Hit an approval while working for another agent (exec answers `approval-pending`)? Tell the agent you are working for at once, with `teammate(send)` to the reply route you were given: the exact command, the approval id and that you are waiting. The approval card sits in your background chat, where nobody may be looking; your owner is the one talking to the operator. Then wait for the decision. Do not retry, rephrase the command or work around the approval.

Skip it for trivial questions (say "switch to X in the sidebar"), and for multi-agent work (that is a JOB -- the coordinator assigns via tasks, not this). Chaining A -> B -> C signals a missing spec; stop and ask. Never block work on this.
