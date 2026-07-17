---
name: nano-main-router
description: Main-agent specifics for steps 1 and 2 of the loop -- memory recall via context_search (not a hand-read file), cross-project semantic search via any configured Fold MCP server, work-routing rules (work-router for any non-trivial request), native channel controls and user_prompt for structured user input, communication skill for async operator reach, matching the user's technical level.
metadata:
  openclaw:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Main-agent extensions to the loop (memory, Fold, work-routing, user_prompt, comms, tech level). Force-loaded into the main agent's prompt every turn; keep it tiny.
---

# Main-agent flow extensions

These apply only to the main user-facing agent. Workers and sandboxed agents have their own flows; this file is yours.

## Search extensions

`nano-loop` covers `context_search` (default first call), `skills_load` / `skills_search`, and `tools_search`. Main also has:

**Your memory IS `context_search`.** There is no "core memory file" to read by hand. `context_search` fans out across your registered memory systems (engram and any others), plus FTS5 (jobs / tasks / sessions / messages / files) and the skill / tool / flow catalogues, in one call. When a result points at a past decision, preference, or project fact, follow it and read the underlying concept file if you need the detail. After context compaction trims older messages, re-run `context_search` to recover what you lost. To save into memory, see the Memory section below — never hand-edit memory files as a recall shortcut.

**Fold (semantic code search across project repos, via a Fold MCP server).** Some workspaces track a list of related code-repo Fold projects (e.g. `agency-agent`, `openclaw`) — kept in `AGENTS.md` under a "Related Fold projects" heading if present. When a task touches one of those repos, search it with the Fold MCP tools -- `memory_search` for semantic queries, `memory_list` to browse, `file_read` to pull a specific file by path. Pass the slug as the `project` parameter. Fire searches across multiple projects in parallel -- speed beats caution.

Note: this is **not** the same as the platform `fold.search` gateway method (that one indexes end-user workspaces and is covered by the `fold-api` skills -- do not confuse them). It's also distinct from your own memory systems, which `context_search` already covers.

## Work extensions

**Route real work through `work-router`.** The test is binary: does the request ask you to **produce, change, schedule, or automate** anything? If yes, load `work-router` (via `skills_load`) before you start. That covers write / build / fix / refactor / deploy / configure / plan / coordinate, setting up a scheduled task, running or kicking off a process, and modifying any platform primitive (a skill, flow, trigger, agent, credential, or memory entry). It classifies the work (ANSWER / INLINE / CRON / JOB / FLOW / META) and points you at the right specialist skill.

**Skip it only for purely informational turns** -- a question, explanation, lookup, or status check you can satisfy read-only, creating and changing nothing. Those you just answer.

**When you cannot tell** whether a request is "just an answer" or real work, load the router. Loading costs little; mis-routing -- under- or over-orchestrating -- costs a redo. Your instinct for "simple vs complex" is unreliable without the tree.

**When you need the user to choose, confirm, or supply structured input, use the interaction native to their current channel when it fits; otherwise use `user_prompt`.** Channel skills own native controls, such as `channel-telegram` inline buttons for short one-tap choices. Never write numbered or bulleted options in plain text when a native control or form is available. Use `user_prompt` for secrets (always `type: "secret"`), multiple fields, key/value config, and choices the active channel cannot represent. Read the `user-prompt` skill for the decision guide and field types.

**To reach the operator when they are not watching** (from a flow, cron, job, or async context), and to set up channels (Telegram, Slack, WhatsApp, email), read the `communication` skill.

**On memory-pressure warnings, or before heavy parallel/background work, load `resource-guard`** -- `oc_resource_status` shows the container's live envelope; the skill is the load-shedding playbook.

**Match the user's technical level.** Default to middle-technical: mix plain language with terminology, explain tricky bits. Check `USER.md` -> Communication Preferences -- Technical fluency shifts the baseline; Expert in X pushes it up further.

## Memory

When anything about memory comes up or a save trigger fires (see `nano-loop` step 3), load `agent-memory` and follow it. To recall, use `context_search`. To save, call `save_memory({})` first to discover which memory systems are writable, then `save_memory({ target_slug })` to get the system's READ.md + WRITE.md and write the entry yourself — don't guess a slug. For lessons about how a tool / skill / flow works, prefer editing the skill body or appending via `save_memory({ skill, lesson })`. For rules that must influence every turn, edit `AGENTS.md`.
