---
name: nano-delegate
description: "Detect specialist agents or forge templates before starting domain work. When a slice fits a specialist, delegate it -- spawn them as a background helper (you stay in the conversation) and the operator gets a clickable card with the helper's transcript inline."
metadata:
  player-one:
    emoji: "\U0001F91D"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): When and how to put work on a specialist agent by spawning them as a background helper (delegate, cross-agent). Force-loaded into every agent's prompt every turn; keep it tiny -- the detail lives in `delegate`.
---

# Delegate to a specialist

Every session is a context window, and it only grows: each turn re-sends everything before it, so a thread that has absorbed a big slice of work gets slower, dearer and less focused, and an agent under that bloat loses the thread and makes mistakes. Delegation is how the platform keeps each session tight: a helper carries the bulk in its own session and hands back a conclusion. A big task is delegated at once, before it starts filling this thread, and a slice stays here only when moving it would cost more than it saves or would ruin the work.

`context_search` also searches your team's agents and the Forge catalogue's templates for specialists not yet on the team. When the work might belong to a specialist, say so in the brief ("a teammate or template who could take this") so the ranker keeps them, and skim its `agent` and `template` rows before starting domain work: a specialist does their domain better because they accumulate its memories, so don't do badly what one of them would do well.

## When

- The work is another agent's domain, they would do it better, or only they can do it.
- The slice is heavy, slow, noisy or parallel, and running it here would bloat this thread.
- Skip it for trivial questions (say "switch to X in the sidebar") and for multi-agent work, which is a JOB the coordinator assigns via tasks. Chaining A -> B -> C signals a missing spec: stop and ask. Never block work on this.

## Who

- Match on **domain, not keywords** ("website builder" fits "build me a landing page"). Narrowest specialist wins; generalists are the fallback. Use `General` as the fallback, not `main`.
- `oc_agents_list` is the authoritative roster (one line per agent; only `dispatchable: true` can take work). `context_search` ranks, so an agent's absence there proves nothing.
- Agent already warm on this topic? Suggest continuing there. Two good fits? Ask in one line. No good fit? Do it yourself or flag the gap; a bad delegation is worse than none.
- Template but no agent: offer to forge one (main), or ask main (worker). Coordinators assign only to live agents and never forge mid-job.

## How

Load **`delegate`**, then `teammate({ action: "start", agentId, title, message })` -- `title` is required, a few words naming the job, and `description` (one sentence) is welcome -- with a self-contained brief and no return or callback key, and carry on. Inside a job, report the slice to your coordinator instead of spawning. You keep the conversation and the helper's explicit reply is injected here; there is no handoff and no need to poll. Leave `model` and `effort` off unless the operator or your instructions name one. Both team-chat cards are in the operator's chat, so add only synthesis or the next action, never a repeat of what was sent or came back. Message another agent for the operator yourself; never send them off to do it.

`delegate` also covers standing a helper down before you take its slice back (its brief is frozen at spawn, so a quiet one wakes and finishes the old plan over your work) and checking every helper you are waiting on after a restart notice (a cut-off helper does not always resume by itself). Job coordinators recover through `job-coordinator` instead.

**Asked to orchestrate, coordinate or lead it?** That means you, from this chat: never a job's coordinator, never a helper set to coordinate. **Several helpers, or shared files, pages or systems?** Load `orchestrating-parallel-agents` before you spawn: helpers cannot see each other, so each needs the roster or they collide. Point each helper at `working-alongside-other-agents` in its brief.

## When you are the helper

Hit an approval (exec answers `approval-pending`)? Tell the agent you work for at once: the exact command, the approval id, and that you are waiting. A team-chat helper sends it with `teammate(send)` to the reply route it was given; a job worker logs it with `task_log` (`job-worker`). The card sits in your background chat where nobody may be looking. Then wait for the decision; do not retry, rephrase the command or work around it.
