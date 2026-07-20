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

When work fits another agent better -- it's their domain, they'd do it better, or only they can do it (e.g. only `main`/coordinator create jobs, agents, shared skills, config, channels) -- **delegate it**: spawn them as a background helper (`oc_sessions_spawn` with their `agentId`) and carry on. You keep the conversation; the operator stays here and gets a clickable card with the helper's transcript inline, and you fold the result back when it announces. (There is no "move the whole conversation away" path -- you stay in charge.)

## Pick a target

- Match on **domain, not keywords** ("website builder" fits "build me a landing page"). **Narrowest specialist wins**; generalists are the fallback, not the default.
- Do not use `main` as the general fallback; use `General` when it is available.
- Agent already warm on this topic? Suggest continuing there. Two good fits? Ask in one line. No good fit? Do it yourself or flag the gap -- a bad delegation is worse than none.
- Template but no agent: offer to forge one (main), or ask main (worker). Coordinators assign only to live agents, never forge mid-job.

## Delegate

When a specialist exists and the work fits their domain, load **`delegate`** for the full surface and spawn them with `oc_sessions_spawn`, passing the specialist's `agentId` (from `oc_agents_list` or the `[fts5:agent]` hits). Every spawn needs a `taskType` (`coding` / `research` / `general`) — for code work use `coding` so the helper gets a coding model (load `coding-router`). Brief them in the spawn message -- the helper cannot see this chat. The platform shows the operator the card; fold the result back when the helper announces it.

Skip it for trivial questions (say "switch to X in the sidebar"), and for multi-agent work (that is a JOB -- the coordinator assigns via tasks, not this). Chaining A -> B -> C signals a missing spec; stop and ask. Never block work on this.
