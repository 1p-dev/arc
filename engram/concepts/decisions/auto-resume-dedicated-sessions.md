---
created: 2026-02-23
updated: 2026-02-24
---
# Auto-Resume Coordinator and Dedicated Session Keys

Two related fixes for the team orchestration plugin: auto-resuming the coordinator after task retry, and giving each team run its own session.

## Problem -- Stuck pending tasks after retry

When a task is retried from the UI, `team.retryTask` resets the task to pending and sends an escalation mailbox message to the coordinator. But the coordinator session has already ended -- nobody is listening for the mailbox message. The task sits in pending forever.

## Fix 1 -- Auto-resume coordinator

`team.retryTask` now returns `coordinatorAgentId`, `resumePrompt`, and `sessionKey`. The UI fires a `gw.request("agent", { message, agentId, sessionKey, idempotencyKey })` call after successful retry. Fire-and-forget -- the coordinator runs asynchronously in a dedicated session.

New `buildTeamResumePrompt(team, pendingTasks)` in `plugin/src/team-prompt.ts` generates a focused prompt listing team members, pending/approved tasks with descriptions and failure context, and the delegation workflow. Distinct from `buildTeamSystemPrompt` -- this is a resumption prompt, not a fresh run prompt.

## Fix 2 -- Dedicated session keys per team run

User requirement: "when I create a new task, I expect a new session to be created for just that task."

- `runtime/src/orchestration/types.ts`: `sessionKey?: string` added to `Team.coordinator` type
- `plugin/index.ts`: `team.retryTask` generates fresh key (`agent:<coordinatorAgentId>:team-<teamId>-<uuid>`), persists via `saveTeam()`
- `ui/src/pages/Teams.tsx`: coordinator button only appears when `team.coordinator.sessionKey` exists; navigates to that specific session

## Key constraint -- Plugin API cannot spawn sessions

`OpenClawPluginApi` has no `agentCommand` or `callGateway` access. Plugins cannot invoke agent sessions directly. The UI-driven approach works because the gateway returns enough information (prompt + session key) for the UI to call the standard `agent` gateway method.

## Extension -- `team.run` uses same pattern (2026-02-24)

The two-step pattern (gateway returns prompt + session key, UI fires agent call) was adopted by the new `team.run` gateway method. `runTeam` in `teamsApi.ts` now calls `team.run` first, then fires `gw.request("agent", ...)`. Same pattern as `retryTask`.

The central orchestration service also uses this pattern for automatic resumes via `team.healthCheck`. See [orchestrator service](orchestrator-service.md).

## History

- 2026-02-23: Implemented both fixes; deployed to dev-host
- 2026-02-24: Pattern extended to team.run and team.healthCheck via orchestration service
