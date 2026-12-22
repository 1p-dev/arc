---
created: 2026-03-10
updated: 2026-04-16
---

# Tool Profiles and Access Control

Agents get explicit tool configurations via profiles, allow-lists, and deny-lists.

> **Superseded 2026-04-16** by the per-agent tool groups system. See an internal note. The role->tools mapping logic moved out of `agent-provision.ts` into `runtime/src/agents/tools/policy/agent-groups.ts` (`GROUP_DEFINITIONS` + `resolveTools`). The `TOOLS_*` categories below still exist as the building blocks of group templates, now extracted to `runtime/src/agents/tools/policy/agent-tool-groups.ts` to break a circular import.

## Plugin tool groups

- `TOOLS_COMMUNICATION`: teammate_message/broadcast/inbox
- `TOOLS_WORKSPACE_USE`: workspace_list_files/read_file/write_file/search/show
- `TOOLS_WORKSPACE_MANAGE`: workspace_create/delete/get/list/update
- `TOOLS_SEARCH`: fold_search, fold_memories, search_query
- `TOOLS_WORKER_TASK`: task_add/claim/complete/fail/submit_plan/log/attach/link_session/retry, session_digest
- `TOOLS_ORCHESTRATION`: job_create/list/status/workspace_repair/run, run_create/start/complete, task_approve_plan/reject_plan, debug tools
- `TOOLS_MANAGEMENT`: fold_status/stats/attach/detach/reindex, search_index_status/reindex
- `TOOLS_PROVISIONING`: agent_create, avatar_set, site_admin

## Role compositions

- **main**: no profile (full access, all tools)
- **coordinator**: `messaging` profile + ORCHESTRATION + WORKER_TASK + COMMUNICATION + WORKSPACE_USE + WORKSPACE_MANAGE + SEARCH (~47 tools)
- **workers**: `coding` profile + WORKER_TASK + COMMUNICATION + WORKSPACE_USE + SEARCH (~42 tools)
- **passthrough**: deny all

## Player One built-in profiles

- `full`: all tools (~60, ~24k tokens)
- `coding` (16): file/shell/memory/sessions/etc (~6k tokens)
- `messaging` (5): sessions + message
- `minimal` (1): session_status

## Tool profile default (2026-03-10)

`tools.profile: "coding"` set as default for all new non-passthrough agents. Saves ~18k tokens per session.

## alsoAllow gotcha

The `coding` profile uses an allowlist. Plugin-registered tools (job_status, task_claim, workspace_read_file, etc.) are NOT in that allowlist. Must use `alsoAllow: ["group:plugins", "web_search", "web_fetch", "browser", "message", "agents_list"]` to merge plugin tools. Without this, agents lose all job management tools.

## Deny list approach

Moved from pure allow-lists to `profile + alsoAllow + deny`:
- `MANAGEMENT_TOOLS`: fold/search management tools denied for all non-main agents
- `COORDINATOR_DENIED_TOOLS`: file/shell/provisioning + management tools denied for coordinators
- Sweep in `ensureCoreAgents` catches dynamically-created agents missing deny lists
- `agent-create` tool imports `MANAGEMENT_TOOLS` to deny on new agents

## Sweep skips default agent

The `ensureCoreAgents` sweep loop has `if (agent.default) continue; // main agent keeps everything` (agent-provision.ts line 544). Main agent's `tools` field is never auto-corrected. If it ever gets set to a worker-style allowlist, it stays stuck there. Correct state is `tools: {}` (empty = no restriction, full access). See `concepts/problems/main-agent-keeps-everything.md`.

## Config write race condition

Config writes trigger gateway restart. `ensureCoreAgents` re-reads config before writing and merges only tool changes. Sweep ensures non-core agents (dynamically created) also get worker tool set.

## History
- 2026-03-10: Tool profile default set to `coding`; alsoAllow gotcha discovered and fixed
- 2026-03-11: Deny list approach documented; MANAGEMENT_TOOLS and COORDINATOR_DENIED_TOOLS exported
- 2026-04-05: Noted sweep skip of default agent (staging-host incident where main got stuck with worker config)
- 2026-04-16: Superseded by agent-tool-groups system; categories extracted to `agent-tool-groups.ts`; role->group mapping now in `agent-groups.ts`.
