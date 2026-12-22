---
created: 2026-02-23
updated: 2026-02-23
---
# Work Visibility Feature

Adds activity logs, session linking, and artifact attachments to the team orchestration plugin. Gives operators visibility into what agents are doing on tasks.

## Design decisions

- **Activities stored per-team** in `{teamId}.activities.json`, append-only. Not per-task, to keep the file count low and enable cross-task timelines.
- **Artifacts inline on Task objects**, not separate files. They are text/references (diffs, test results, file paths), not large binaries.
- **Session linking via `task-claim`**: when an agent claims a task, `ctx.sessionKey` from the plugin tool context is stored on the task automatically. Explicit linking also available via `task_link_session`.
- **Plain JSON Schema** for all tool parameters. Workspace plugins cannot resolve `@sinclair/typebox` from Player One's internal `node_modules`, so TypeBox was removed entirely.

## Implementation structure

**Phase 1 -- Data layer:** `TaskActivity`, `TaskArtifact` types in `runtime/src/orchestration/types.ts`. Task extended with `sessionKey?` and `artifacts?`. Registry gets `listActivities()`, `appendActivity()`, `buildActivity()`.

**Phase 2 -- Automatic emission:** All 7 existing state-changing tools emit activities after `saveTasks()`. Gateway approve/reject handlers also emit.

**Phase 3 -- New tools:** `task_log` (custom log entries), `task_attach` (structured artifacts), `task_link_session` (explicit session-task linking). Registered in `index.ts` with agentId and sessionKey context.

**Phase 4 -- Gateway endpoints:** `team.activities(teamId, taskId?, limit?)` and `team.taskDetail(teamId, taskId)`.

**Phase 5 -- UI (complete):** `ActivityTimeline.tsx` with kind-specific styling (including `escalated` kind with destructive colouring). Task detail modal shows full activity timeline. Retry buttons on `TaskDetail.tsx` and `TeamTaskBoard.tsx`.

## History

- 2026-02-23: Phases 1-4 implemented; Phase 5 (UI) pending
- 2026-02-23: Phase 5 UI complete -- ActivityTimeline, task retry buttons, escalated kind styling
