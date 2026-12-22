# Capability Matching and Agent Registry

## What happened
- Created `plugin/src/agent-registry.ts` with structured AgentProfile type (capabilities, strengths, antiPatterns, role)
- Builtin profiles: coder, researcher, designer, writer, sysadmin, general, coordinator
- Replaced hardcoded 4-row agent table in coordinator prompt with dynamic `buildAgentSelectionBlock()`
- Added `agents.profiles` RPC endpoint for UI to fetch profiles
- Enriched `job_status` response with `availableAgents` and team member capabilities
- `task_claim` auto-populates capabilities from registry on team member registration
- `agent_create` now accepts capabilities/strengths/antiPatterns and calls `registerAgent()`
- Replaced full-stack-dev agent with sysadmin (server admin, DNS, networking, CI/CD, compilation, containers, security)
- Avatar swap: coder uses full-stack-dev.webp, sysadmin uses coder.webp
- Created `job-worker-sysadmin` skill

## UI Changes
- Agent cards on `/agents` page show profile strengths and capability tag pills
- Agent detail page (`/agents/:id`) shows strengths and all capability tags in header
- Model selector commented out on agent detail page
- Agent selector dropdown on main page shows avatars, strengths, and capability tags
- Agents page split into Workers/Others tabs (workers = default + role:worker + role:coordinator)
- Dropdown search matches against capabilities and strengths

## Key decisions
- No algorithmic keyword matching -- the LLM is the matcher, structured profiles are the input
- `role` field distinguishes worker/coordinator/orchestrator for filtering
- `buildAgentSelectionBlock()` filters to role=worker only for coordinator prompt injection
- All dynamically created agents get role=worker via `agent_create`

## Files changed
- `plugin/src/agent-registry.ts` (new)
- `plugin/src/job-prompt.ts`
- `plugin/src/tools/job-status.ts`
- `plugin/src/tools/task-claim.ts`
- `plugin/src/tools/agent-create.ts`
- `plugin/src/tool-schemas.ts`
- `plugin/src/agent-provision.ts`
- `plugin/skills/job-coordinator/SKILL.md`
- `plugin/skills/job-worker-sysadmin/SKILL.md` (new)
- `plugin/index.ts`
- `ui/src/monitors/agents.ts`
- `ui/src/pages/Agents.tsx`
- `ui/src/pages/AgentDetail.tsx`
- `ui/src/pages/Index.tsx`
- `tests/agent/agent-selection.test.ts` (new)
