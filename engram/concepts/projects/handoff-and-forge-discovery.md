---
created: 2026-04-22
updated: 2026-06-29
---
# Delegation And Forge Discovery

Agents should check for existing specialist agents and forgeable templates
before doing domain work themselves. `context_search` returns live agent hits
and `forge_templates` hits. Cross-agent work now routes through
delegate/spawn, not the old handoff mechanism.

## Delegation Rules

- Use `oc_sessions_spawn({ agentId, ... })` to put self-contained work on a
  specialist background helper while staying in the current conversation.
- Use `oc_sessions_send` to steer an already-running helper when appropriate.
- The operator sees spawned workers inline through the session slider/card UI;
  there is no separate "move the whole conversation" handoff path.
- Prefer live agents for coordinators. Coordinators should not forge mid-job; they can use `general` with domain context and flag the gap.
- Only `main`/coordinator create shared platform resources such as jobs, agents,
  shared skills, config, and channels. Any agent may still author its own skill
  through `skill-learning`.

## Implementation Notes

The `handoff` tool and handoff UI cards were removed on 2026-06-29. The
`session_index` handoff columns remain for old rows but are no longer written.
`nano-handoff` was renamed to `nano-delegate`; old tenant directories need
retired-name pruning so stale force-loaded guidance disappears.

The mixed UI file formerly named `HandoffCard.tsx` kept the delegate/subagent
inline transcript pieces and was renamed to `SubagentInline.tsx`. Remove only
handoff-specific branches when touching this surface; preview-reopen and
subagent transcript effects share nearby code paths.

## Forge Template Discovery

`forge_templates` should use the gallery template registry, not `CATALOGUE.md` parsing. The Player One plugin loader ignores manifest `entry` and loads root `index.ts` or `index.js`, so direct file parsing can fail at runtime.

Template and agent scoring should use synonym-aware, coverage-weighted scoring. Existing live agents get a boost over forge templates, and coordinators/orchestrators are excluded from delegation candidates.

Tool results may include a specialist/delegation nudge next to the relevant
search data; models comply more reliably with a reminder at the point of
action.

## History

- 2026-04-22: Initial nano-agent-handoff skill added.
- 2026-04-23: Handoff tool, UI cards, session cross-links, live agents provider, and forge_templates provider landed.
- 2026-06-29: Removed handoff and consolidated cross-agent work on
  delegate/spawn plus the session slider.
