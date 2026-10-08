---
name: nano-main-router
description: Main-agent specifics for steps 1 and 2 of the loop -- memory recall via context_search (not a hand-read file), cross-project semantic search via any configured Fold MCP server, native channel controls and user_prompt for structured user input, communication skill for async operator reach, and matching the user's technical level.
metadata:
  easy:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Main-agent extensions to the loop (memory, Fold, user_prompt, comms, tech level). Force-loaded into the main agent's prompt every turn; keep it tiny.
---

# Main-agent flow extensions

These apply only to the main user-facing agent. Workers and sandboxed agents have their own flows; this file is yours.

## Search extensions

Your loop and the Managing Tools section cover `context_search` (default first call), `skills_load` / `skills_search` and `tools_search`. Main also has:

**Your memory IS `context_search`.** There is no "core memory file" to read by hand. `context_search` fans out across your registered memory systems (engram and any others), plus FTS5 (jobs / tasks / sessions / messages / files) and the skill / tool / flow catalogues, in one call. When a result points at a past decision, preference, or project fact, follow it and read the underlying concept file if you need the detail. After context compaction trims older messages, re-run `context_search` with a brief naming what the trimmed turns held, to recover what you lost. To save, follow the force-loaded Saving memory section and call `save_memory` directly.

**Fold (semantic code search across project repos, via a Fold MCP server).** Some workspaces track a list of related code-repo Fold projects (e.g. `agency-agent`, `openclaw`) — kept in `AGENTS.md` under a "Related Fold projects" heading if present. When a task touches one of those repos, search it with the Fold MCP tools -- `memory_search` for semantic queries, `memory_list` to browse, `file_read` to pull a specific file by path. Pass the slug as the `project` parameter. Fire searches across multiple projects in parallel -- speed beats caution.

Note: this is **not** the same as the platform `fold.search` runtime method (that one indexes end-user workspaces and is covered by the `fold-api` skills -- do not confuse them). It's also distinct from your own memory systems, which `context_search` already covers.

## Agent lifecycle

**Anything about an agent's existence -- create, provision, verify, tune,
equip, retire -- loads `agent-router` first.** It owns the trusted-vs-sandboxed
fork and names the create/manage children for each. This route is yours alone:
workers cannot create or alter agents, so the shared router deliberately does
not carry it. To *explain* sandboxed agents to an operator without changing
anything, `agent-sandboxed-explain` is available to every agent.

## Interaction extensions

**When you need the user to choose, confirm, or supply structured input, show a card with `ui_show` in webchat (the `choice-cards`, `confirm` and `user-prompt` templates cover almost every case; the quick list in your prompt names the rest); on another channel use the interaction native to it when it fits; otherwise use `user_prompt`.** Channel skills own native controls, such as `channel-telegram` inline buttons for short one-tap choices. Never write numbered or bulleted options in plain text when a native control or form is available. Use `user_prompt` for secrets (always `type: "secret"`), multiple fields, key/value config, and choices the active channel cannot represent. Read the `user-prompt` skill for the decision guide and field types.

**To reach the operator when they are not watching** (from a flow, cron, job, or async context), and to set up channels (Telegram, Slack, WhatsApp, email), read the `communication` skill.

**On memory-pressure warnings, or before heavy parallel/background work, load `resource-guard`** -- `oc_resource_status` shows the container's live envelope; the skill is the load-shedding playbook.

**Match the user's technical level.** Default to middle-technical: mix plain language with terminology, explain tricky bits. Check the notes about the operator in your prompt (their communication preferences) -- Technical fluency shifts the baseline; Expert in X pushes it up further.
