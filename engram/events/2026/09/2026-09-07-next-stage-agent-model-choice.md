---
title: Next stage: agents choose their own model, and the model of what they spawn
date: 2026-09-07
importance: high
tags: [roadmap, models, spawning, cron, teammates]
---

# Operator todo for the next stage

Recorded from the operator on 7 September 2026, verbatim: "agents need to be able to switch
models - and we need to be able to spawn agents (jobs and teammate) with models decided by the
agent - this should be added to the next stage".

Two capabilities, both agent-driven rather than operator-driven:

1. An agent switches its own model from inside a turn, the way the operator can from the UI
   today, with the change persisting for the session.
2. When an agent spawns work, a scheduled job, a jobs-runtime job, or a teammate through
   sessions_spawn or team chat, it names the model for that spawn and the platform honours it.

Planning comes first. The inventory to take before designing: the cron payload's model override
and the isolated agent's model selection, the subagent model resolution in sessions_spawn, the
model-router rules and catalogue checks (a model not in the catalogue is skipped today), and the
session-reset-model path. Guardrails to decide with the operator: which models an agent may pick
(per agent, per instance), how cost is surfaced when an agent upgrades itself, and the refusal
shape when the named model is unavailable.

Status: not started. Tracked as coordinator task #68.
