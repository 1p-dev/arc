---
created: 2026-02-24
updated: 2026-02-25
---
# Job-Centric Refactor

Major architectural decision: reorganise the entire team orchestration system from team-centric to job-centric. Users think in jobs ("I have a job to do"), not teams. Teams become an internal implementation detail.

## Design principles

- **Jobs are primary.** The top-level entity users interact with.
- **Teams are internal.** Auto-assembled based on job needs. 1:1 job-team relationship. The Team type becomes `job.team` (a nested field on Job).
- **Runs group tasks.** Each time the user adds work to a job, a new Run is created. Tasks belong to runs. Prevents the UI from being overwhelmed with flat task lists.
- **Workspaces are pluggable.** Each job gets a workspace. Local filesystem now, Google Drive/S3 later.
- **Agents learn across jobs.** Same agents reused. Memory and personality form bias over time (handled by Engram, not the plugin).

## Data model

```
Job { id, title, description, status, workspaces: WorkspaceRef[], team: JobTeam, orchestrator?, runs[] }
Run { id, jobId, instruction, createdAt, status, tasks[] }
Task { id, jobId, runId, workspaceIndexes?: number[], ... (mostly unchanged from current Task) }
WorkspaceRef { provider: "local"|"gdrive"|"s3", uri, mountPath?, label?: string }
JobTeam { coordinator, members, config } -- same shape as old Team minus id/name
```

Note: `workspaces` is an array (multi-workspace support added 2026-02-25). See [multi-workspace decision](multi-workspace-jobs.md).

## Renames

| What | Before | After |
|------|--------|-------|
| Tools | `team_create`, `team_list`, `team_status`, `team_run` | `job_create`, `job_list`, `job_status`, `job_run` |
| Task/teammate tools | `teamId` param | `jobId` param |
| Gateway methods | `team.*` (14 methods) | `job.*` |
| Storage path | `~/.openclaw/teams/` | `~/.openclaw/jobs/` |
| Session keys | `agent:<id>:subagent:team-<teamId>-<uuid>` | `agent:<id>:subagent:job-<jobId>-<uuid>` |
| HTTP handler | `/__teams__` | `/__jobs__` |
| UI routes | `/teams`, `/teams/:teamId` | `/jobs`, `/jobs/:jobId` |

## Implementation status

**Phases 0-4: Complete.** All renames, run grouping, workspace abstraction, and UI refactor implemented.

**Phase 5: Deferred.** Auto-assembly (dynamic team composition based on job needs) is design-only.

### Key implementation details

**Plugin:**
- New types: `Job`, `Run`, `WorkspaceRef`, `JobTeam`, `OrchestratorState`
- New file for the workspace abstraction, today `runtime/src/workspaces/files.ts`
- Prompt file renamed: `team-prompt.ts` -> `job-prompt.ts`
- Tools renamed: `team_*` -> `job_*`
- Registry: all `team` APIs now keyed by `jobId`
- Run lifecycle: `job_run` creates Run records, `task_add` assigns to runs

**UI:**
- API file renamed: `teamsApi.ts` -> `jobsApi.ts`
- Pages: `Teams.tsx` -> `Jobs.tsx`, `TeamTaskBoard.tsx` -> `JobTaskBoard.tsx`
- Run grouping: tasks grouped by `runId` with collapsible headers
- Routes: `/jobs` and `/jobs/:jobId`
- Sidebar: Jobs with Briefcase icon

### Verification results

- UI build: passed
- Plugin typecheck: pre-existing environment typing gaps (not introduced by refactor)
- Fold MCP: verified working

## Must-not-break items

The user explicitly stressed extreme care during this refactor. The `must-not-break.md` checklist (22 items) includes: task completion belt-and-braces, orchestrator 4-check poll, cooldown logic, dedicated session keys, operator inbox, useMemo guard, polling connection checks, and more.

## Next steps

1. Deploy plugin and UI together
2. Run must-not-break smoke tests
3. Consider Phase 5 (auto-assembly) for future iteration

## History

- 2026-02-24: Decision made and full refactor plan written
- 2026-02-24: Phases 0-4 implemented across plugin and UI
- 2026-02-25: Phase 5 (auto-assembly) now has a concrete motivating problem: agent self-selection (see problems/agent-self-selection.md)
- 2026-02-25: Session-scoped prompts implemented -- context varies by session type (coordinator/worker/main)
- 2026-02-25: Multi-workspace support -- `workspaces[]` array, workspace labels, task-workspace association
