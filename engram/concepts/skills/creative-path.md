---
created: 2026-04-21
updated: 2026-04-21
---
# Creative Path Skill

`creative-path` is a light, model-invokable skill for a short lateral-thinking pass before an agent creates or configures a platform primitive, such as a job, flow, agent, skill, trigger, channel binding, webhook, cron, sandboxed bot, or multi-step plan.

The gap it fills is not basic search. `work-router`, `things-we-can-do`, and `context_search` already cover alternatives. The useful addition is a distinct nudge to consider smarter compositions before committing to the obvious primitive.

## Rules

- Search Fold before designing cross-cutting skills. Existing routers and pack skills often already contain the idea in another form.
- Reference routers, not leaf skills, from cross-cutting skills. Routers such as `work-router`, `communication`, `create-agent`, `media-production-router`, `google-workspace`, and `things-we-can-do` are stable; leaf skills churn.
- Scope model-invocation descriptions tightly. A good pattern is "MUST READ before <specific trigger intent>, not on <noise class>".
- Pack-skill duplication can be intentional. Pack-local skills are portable and uninstallable as a unit; deduplication belongs in the loader and generator, not in manual file edits.

## Follow-ups

- Add an agent trajectory test that asks for a platform primitive and asserts the agent reads `creative-path` before routing.
- If the skill proves useful, port the Lean wastes table and Anthropic complexity ladder from pack-local `ai-process-optimiser` skills into a shared framework section rather than deduplicating pack files directly.

## History

- 2026-04-21: Created `plugin/skills/creative-path/SKILL.md` and added parent cues in work-router, job-coordinator, flowdown, and things-we-can-do.
