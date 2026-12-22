# Nano skills hidden from operator-facing skill lists (two sources, not one)

`nano-*` skills are prompt-based system skills: force-loaded server-side via prompt-config, never installed or toggled by operators (the plugin classifies them with `isNano`, `name.startsWith("nano-")`). They were cluttering the skills catalogue and the per-agent skills list, so they're now filtered out of both.

Non-obvious bit: the UI has TWO independent sources for skill lists, and hiding a skill "everywhere" means touching both.
- Global catalogue (`Skills.tsx`) reads the `SkillsMonitor` (`skills.status`, no agentId) via `useSkillsMonitor`/`useSkillList`.
- The per-agent "agent skills list" (`AgentDetail.tsx`) calls `gw.request("skills.status", { agentId })` DIRECTLY into local `agentSkills` state, bypassing the monitor entirely (it falls back to the monitor list only until the per-agent fetch resolves). Filtering just the monitor leaves nano skills showing on the agent page.

Fix: a shared `isNanoSkill(skill)` predicate exported from `ui/src/monitors/skills.ts`, applied in `SkillsMonitor.fetchData` AND in AgentDetail's `categorised` memo (alongside the existing `skill-catalogue-` exclusion).

Deliberately NOT filtered: the Prompt Inspector / Prompt tab. They render the agent's resolved prompt-config (force-loaded + hinted names), i.e. what's actually in the prompt -- nano skills genuinely are, so hiding them there would misrepresent the prompt. Skill LISTS hide them; prompt-transparency views keep them.
