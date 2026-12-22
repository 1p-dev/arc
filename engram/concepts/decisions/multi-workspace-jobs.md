---
created: 2026-02-25
updated: 2026-02-25
---
# Multi-Workspace Jobs

Jobs now support multiple workspaces instead of a single workspace.

## Data model

```typescript
interface Job {
  // ...
  workspaces: WorkspaceRef[];  // was: workspace: WorkspaceRef
}

interface WorkspaceRef {
  provider: "local" | "gdrive" | "s3";
  uri: string;
  mountPath?: string;
  label?: string;  // new: human-friendly name
}

interface Task {
  // ...
  workspaceIndexes?: number[];  // new: which workspaces this task uses
}
```

## Use cases

- Jobs spanning multiple codebases (e.g. frontend + backend repos)
- Jobs with separate input/output directories
- Jobs with shared dependencies in a common workspace

## Workspace selection

Gateway methods that operate on workspaces now accept selectors:

```typescript
{
  workspaceIndex?: number;  // 0-based index
  workspaceLabel?: string;  // match by label
}
```

If neither is provided, defaults to workspace index 0.

## UI changes

`JobWorkspacePanel.tsx` now shows a workspace selector dropdown when `job.workspaces.length > 1`. The dropdown uses the workspace label (if set) or falls back to "Workspace N".

## Migration

Jobs with `workspace: WorkspaceRef` (singular) are auto-upgraded to `workspaces: [workspace]` on read. No data migration required.

## Task workspace association

`task_add` tool accepts optional `workspaceIndexes` array. Coordinators can specify which workspace(s) a task should operate in. Sub-agents receive the relevant workspace paths in their task context.
