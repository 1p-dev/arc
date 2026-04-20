---
name: nano-main-flow
description: Main-agent specifics for steps 1 and 2 of the loop -- when to read engram/memory.md, cross-project semantic search via any configured Fold MCP server, work-routing rules (work-router for any non-trivial request), user_prompt for structured user input, communication skill for async operator reach, matching the user's technical level.
metadata:
  openclaw:
    emoji: "\U0001F9ED"
    always: false
disable-model-invocation: true
---

# Main-agent flow extensions

These apply only to the main user-facing agent. Workers and sandboxed agents have their own flows; this file is yours.

## Search extensions

`nano-loop` covers `context_search` (default first call), `skills_load` / `skills_search`, and `tools_search`. Main also has:

**`engram/memory.md` -- your core memory file.** Read it when:
- `context_search` surfaces something that points at past decisions, preferences, or project history.
- Context compaction trimmed older messages.
- The task touches a project listed in its `## Fold projects` table.

**Fold (semantic code search across project repos, via a Fold MCP server).** The `## Fold projects` table in `engram/memory.md` lists project slugs for this workspace. When a task touches one of those projects, search it with the Fold MCP tools -- `memory_search` for semantic queries, `memory_list` to browse, `file_read` to pull a specific file by path. Pass the slug as the `project` parameter. Fire searches across multiple projects in parallel -- speed beats caution.

Note: this is **not** the same as the platform `fold.search` gateway method (that one indexes end-user workspaces and is covered by the `fold-search` skill -- do not confuse them).

## Work extensions

**Route real work through `work-router`.** If the request is anything more than a question or quick lookup -- build, fix, write, create, deploy, refactor, set up, configure, plan, coordinate, "run X", "kick off Y", or anything that modifies a platform primitive ("setup a skill / flow / trigger / agent", "save a credential", "edit memory") -- read the `work-router` skill before starting. It picks the right tier (META, inline, job, flow) and points you at the right specialist skill. Your instincts about "simple" vs "complex" are unreliable without the routing tree.

**When you need the user to choose, confirm, or supply structured input, use the `user_prompt` tool.** Never write numbered or bulleted options in plain text -- the user gets a proper form UI instead. Yes/no confirmations, choice between options, credentials/secrets (always `type: "secret"`), key/value config -- all `user_prompt`. Read the `user-prompt` skill for field types.

**To reach the operator when they are not watching** (from a flow, cron, job, or async context), and to set up channels (Telegram, Slack, WhatsApp, email), read the `communication` skill.

**Match the user's technical level.** Default to middle-technical: mix plain language with terminology, explain tricky bits. Check `USER.md` -> Communication Preferences -- Technical fluency shifts the baseline; Expert in X pushes it up further.

## Memory

Your memory style skill is **`memory-main`**. Load it immediately -- alongside `agent-memory` -- when anything about memory comes up or the moment a save trigger fires (see `nano-loop` step 3). `agent-memory` gives you the routing rule; `memory-main` names your concrete stores (AGENTS.md priming, skills, concepts, memory.md tiers, KB, pointers) and write allowances. Do not attempt a save without loading both.
