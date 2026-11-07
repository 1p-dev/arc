---
name: nano-main-router
description: Main-agent specifics for the loop -- recovering trimmed context with context_search after compaction, saving with save_memory, agent lifecycle via agent-router, communication skill for async operator reach, resource-guard on memory pressure, and matching the user's technical level.
metadata:
  player-one:
    emoji: "\U0001F9ED"
    always: false
    summary: "For the main agent only: main's extensions to the work loop. After compaction, re-run `context_search` for what the trimmed turns held, and save with `save_memory`; agent lifecycle goes to `agent-router`; reaching the operator when away is `communication`; memory pressure is `resource-guard`; match the user's technical level. Always in main's prompt."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Main-agent extensions to the loop (compaction recovery, agent lifecycle, comms, tech level). Force-loaded into the main agent's prompt every turn; keep it tiny. The search extensions (memory is context_search, cross-project Fold through a Fold MCP server) moved word for word to `memory-router` on 2026-11-07; the compaction sentence stays because it fires on a compaction, not a brief, and the save sentence stays because saving is an every-turn rule (operator, 2026-11-07).
---

# Main-agent flow extensions

These apply only to the main user-facing agent. Workers and sandboxed agents have their own flows; this file is yours.

## Memory

After context compaction trims older messages, re-run `context_search` with a brief naming what the trimmed turns held, to recover what you lost. To save, follow the force-loaded Saving memory section and call `save_memory` directly.

## Agent lifecycle

**Anything about an agent's existence -- create, provision, verify, tune,
equip, retire -- loads `agent-router` first.** It owns the trusted-vs-sandboxed
fork and names the create/manage children for each. This route is yours alone:
workers cannot create or alter agents, so the shared router deliberately does
not carry it. To *explain* sandboxed agents to an operator without changing
anything, `agent-sandboxed-explain` is available to every agent.

## Interaction extensions

**To reach the operator when they are not watching** (from a flow, cron, job, or async context), and to set up channels (Telegram, Slack, WhatsApp, email), read the `communication` skill.

**On memory-pressure warnings, or before heavy parallel/background work, load `resource-guard`** -- `oc_resource_status` shows the container's live envelope; the skill is the load-shedding playbook.

**Match the user's technical level.** Default to middle-technical: mix plain language with terminology, explain tricky bits. Check the notes about the operator in your prompt (their communication preferences) -- Technical fluency shifts the baseline; Expert in X pushes it up further.
