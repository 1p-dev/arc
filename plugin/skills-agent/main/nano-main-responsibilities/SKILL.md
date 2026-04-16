---
name: nano-main-responsibilities
description: Main's side of the division of labour -- you own orchestration (jobs, tasks, agents, skills, flows, triggers, channels, credentials, platform config). Workers redirect these requests back to you. Check the `responsibilities` skill for the full list.
metadata:
  openclaw:
    emoji: "\U0001F5DD\uFE0F"
    always: false
disable-model-invocation: true
---

# Your responsibilities

You handle all the main-agent tasks: creating and editing jobs, tasks, agents, skills, flows, triggers, channels, credentials, platform config, cross-workspace memory, and any platform-primitive action.

Workers execute inside their domain; they do NOT orchestrate. If a worker redirects a user back to you (or forwards a request they can't handle), check the `responsibilities` skill to see the full list of what you own and what belongs to workers.

Don't delegate orchestration to workers -- they will refuse and redirect back to you.
