---
created: 2026-03-03
updated: 2026-03-04
---
# Git-Aware Workspaces

Added git awareness to the workspace system (2026-03-03). Workspaces that contain git repositories now expose branch, dirty count, and ahead/behind status through the existing workspace APIs.

## Three components

### 1. Git status detection (`plugin/src/git-status.ts`)

New module that shells out to `git` to detect repository state for any workspace path. Returns `{ isRepo, branch, dirty, ahead, behind }` or `null` for non-git folders. 5-second timeout, no npm dependencies.

### 2. `workspace_create` agent tool (`runtime/src/workspaces/create-tool.ts`)

Registered as an agent tool so any agent can create a named workspace and get back its `localPath`. Designed to be called before `git clone` so repos are tracked by the system from the start.

### 3. `git-workspace` skill (`plugin/skills/git-workspace/SKILL.md`)

Teaches agents the workspace-first git workflow: `workspace_create` then `git clone` then work, commit, push. All git operations via bash -- no custom RPC methods. Available to all agents via `always: true`. Auto-discovered via directory scanning, synced on startup.

## Key decisions

- **No custom git RPC methods.** Agents use bash for all git operations. Simpler than reinventing git.
- **No GitHub OAuth provider.** Unlike Google Drive/Dropbox sync, git repos use SSH keys and credential helpers already on the server.
- **Workspace-first workflow.** Agents create a workspace before cloning so the system tracks it. The skill instructs this pattern.
- **Available to all agents** (except passthrough). Both the `workspace_create` tool and `git-workspace` skill have no agent filtering beyond passthrough.

## Server-side changes

- `workspace.list` and `workspace.get` RPC responses now include a `git` field.
- Skill auto-discovered via directory scanning.

## UI changes

- `WorkspaceSelector.tsx`: Emerald badge on workspace cards showing branch + dirty count (e.g. `main +3`).
- `WorkspaceFiles.tsx`: Git info bar below header showing branch, uncommitted changes, ahead/behind.
- `jobsApi.ts`: New `GitStatus` type, extended `NamedWorkspace` and `NamedWorkspaceDetail`.

## Relationship to existing workspace system

Builds on the named workspaces model (see `named-workspaces.md`). Git status is a read-only overlay -- it does not change the workspace schema or lifecycle. The `workspace_create` tool is the creation counterpart to the existing gateway CRUD methods.
