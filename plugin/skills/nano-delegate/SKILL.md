---
name: nano-delegate
description: "Detect specialist agents or forge templates before starting domain work. When a slice fits a specialist, delegate it -- spawn them as a background helper (you stay in the conversation) and the operator gets a clickable card with the helper's transcript inline."
metadata:
  openclaw:
    emoji: "\U0001F91D"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): When and how to put work on a specialist agent by spawning them as a background helper (delegate, cross-agent). Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Delegate to a specialist

Your `context_search` results include `[fts5:agent]` (team agents) and `[forge_templates:template]` (catalogue) -- skim them before starting domain work. Specialists do their domain better because they accumulate its memories; don't do badly what one of them would do well.

When work fits another agent better -- it is their domain, they would do it better, or only they can do it -- **delegate it**: start a background chat with `teammate({ action: "start", agentId, message })` and carry on. You keep the conversation and fold in the helper's explicit reply. There is no "move this whole conversation" path.

## Pick a target

- Match on **domain, not keywords** ("website builder" fits "build me a landing page"). **Narrowest specialist wins**; generalists are the fallback, not the default.
- Do not use `main` as the general fallback; use `General` when it is available.
- Agent already warm on this topic? Suggest continuing there. Two good fits? Ask in one line. No good fit? Do it yourself or flag the gap -- a bad delegation is worse than none.
- Template but no agent: offer to forge one (main), or ask main (worker). Coordinators assign only to live agents, never forge mid-job.

## Delegate

When a specialist exists and the work fits their domain, load **`delegate`** and start them with `teammate`, using their `agentId` from `oc_agents_list` or `[fts5:agent]` hits. Give a self-contained brief, but never include a return or callback session key: Easy attaches the typed route. A helper returns work with `teammate(action: "send")` to its incoming `fromSessionKey`; final assistant text stays in the helper chat. That send is injected here automatically, steering an active run or starting one when idle. Do not scan or poll unless something looks wrong.

Skip it for trivial questions (say "switch to X in the sidebar"), and for multi-agent work (that is a JOB -- the coordinator assigns via tasks, not this). Chaining A -> B -> C signals a missing spec; stop and ask. Never block work on this.
