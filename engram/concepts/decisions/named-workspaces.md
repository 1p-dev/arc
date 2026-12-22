---
created: 2026-02-26
updated: 2026-02-27
---
# Named Workspaces and Default Workspace Model

Major redesign of the workspace system (2026-02-26). Workspaces are now first-class named entities persisted in SQLite rather than ad-hoc references embedded in jobs.

## Mental model

- A workspace is a named directory on the server filesystem, identified by a slug.
- Base path: `~/.openclaw/workspaces/` by default; overridable with `WORKSPACE_BASE_PATH` env var.
- Each workspace lives at `<base>/<slug>/`.
- Each workspace has a `jobs/` subfolder; job directories are auto-created under it.
- One workspace is flagged as the default (`isDefault = 1`).
- New jobs with no explicit workspace land at `<default>/jobs/<job-slug>/`.
- Cloud sync (rclone) attaches to workspaces via mount points, not directly to jobs.

## Schema

```sql
-- Workspace registry
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  localPath TEXT NOT NULL DEFAULT '',
  isDefault INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

-- Rclone remote mounts per workspace
CREATE TABLE IF NOT EXISTS workspace_mount_points (
  id TEXT PRIMARY KEY,
  workspaceId TEXT NOT NULL,
  remoteId TEXT NOT NULL,
  remotePath TEXT NOT NULL,
  localSubPath TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT 'bisync',
  label TEXT,
  createdAt TEXT NOT NULL
);
```

## Gateway methods

`workspace.create`, `workspace.list`, `workspace.get`, `workspace.getDefault`, `workspace.setDefault`, `workspace.delete`, `workspace.mount.add`, `workspace.mount.remove`, `workspace.mount.list`, `workspace.syncAll`

`workspace.syncAll` accepts `jobId || workspaceId` as a fallback so the UI does not need a job context.

## Bootstrap

Plugin startup calls `ensureDefaultWorkspace()`, which creates the default workspace if none exists. It used to be followed by `migrateJobsToDefaultWorkspace()`; that one-time move was deleted on 2026-08-29 (see below).

## Constraints

- Cannot delete the default workspace (throws `cannot_delete_default_workspace`).
- `resolveWorkspaceBase()` is called at startup, not at module-load time, to ensure the `WORKSPACE_BASE_PATH` env var is read correctly.

## Migration (one-time, 2026-02-26; deleted 2026-08-29)

`migrateJobsToDefaultWorkspace()` moved UUID-named job directories into `default/jobs/<slug>/`, updating the `workspaces` field on each jobs row and recording completion in `meta` as `workspace_migration_v1`. It ran once per instance and moved 4 jobs on the box this note was written from; one stale "Testing" workspace row was deleted directly from the DB at the same time.

It shipped in v0.0.1 and was deleted on 2026-08-29, the fleet floor (v0.3.171) being about a thousand releases past it and the marker recorded set on every host. Job directories are created in their final layout now; nothing moves them. The `workspace_migration_v1` marker row survives in the orchestration store as an orphan.

## Key files

| File | Change |
|------|--------|
| `runtime/src/player-one-db/orchestration-schema.ts` | Both tables + migration columns |
| `runtime/src/orchestration/types.ts` | `Workspace` and `WorkspaceMountPoint` types |
| `runtime/src/workspaces/files.ts` | Exports `resolveWorkspaceBase()` and `jobDirInWorkspace()` |
| `runtime/src/workspaces/manager.ts` | Full rewrite: CRUD, mount management, migration |
| `runtime/src/agents/tools/jobs/job-create.ts` | New jobs use default workspace `jobs/` subdir |
| `plugin/index.ts` | Startup bootstrap, new gateway methods |
| `ui/src/gateway/jobsApi.ts` | Updated types, new API methods |
| `ui/src/pages/WorkspaceSelector.tsx` | Renamed from Workspaces.tsx; card-based workspace list with filters and pagination |
| `ui/src/pages/WorkspaceFiles.tsx` | New detail page for single-workspace file explorer |
| `ui/src/components/workspace/WorkspaceActionsMenu.tsx` | Extracted actions menu component |
| `ui/src/components/workspace/WorkspaceExplorer.tsx` | forwardRef conversion, headerActions, workspaceName props |

## UI page split (2026-02-27)

The monolithic `Workspaces.tsx` (tab bar layout) was replaced with a two-page split:
- `/workspaces` -> `WorkspaceSelector.tsx` -- card-based list with type filters, pagination, cloud remote badge Popovers
- `/workspaces/:workspaceId` -> `WorkspaceFiles.tsx` -- file explorer for a single workspace, actions in breadcrumb bar via `headerActions` prop

`WorkspaceExplorer` converted to `forwardRef` with `WorkspaceExplorerHandle` imperative API. `WorkspaceActionsMenu` extracted as own component.

## Job workspace management (2026-02-27)

Jobs can now be associated with named workspaces via a management modal. `ManageJobWorkspacesModal` shows all named workspaces as a checkbox list with search and pagination. Pre-selects workspaces matching the job's existing `WorkspaceRef[]` by path prefix. On save, preserves existing refs (mountPath, label) and adds new refs as `{ provider: "local", uri: ws.localPath, label: ws.name }`.

New gateway method `job.workspaces.update` replaces a job's workspaces array and emits `job.updated` event.

## Relationship to earlier workspace concepts

The earlier `multi-workspace-jobs` model (WorkspaceRef arrays embedded in jobs) is still present for task-level workspace association. This redesign adds a layer above: standalone named workspaces that jobs are placed inside.

## History
- 2026-02-26: Named workspaces introduced; SQLite schema; gateway CRUD methods; bootstrap and migration
- 2026-02-27: UI split from monolithic tab page to WorkspaceSelector (card list) + WorkspaceFiles (detail explorer)
- 2026-02-27: Job workspace management -- ManageJobWorkspacesModal, `job.workspaces.update` gateway method, JobWorkspacePanel headerActions rewrite
