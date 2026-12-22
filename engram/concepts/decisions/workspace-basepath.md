---
created: 2026-03-09
updated: 2026-05-20
---
# Workspace basePath Refactoring

Jobs no longer create per-job named workspace DB entries. Instead, each job gets a subdirectory under the default workspace, addressed via `basePath`.

## Problem

Every job created a new named workspace row in SQLite, cluttering the workspace list and requiring cleanup. Jobs just need isolated directories, not top-level workspace entities.

## Solution

- `basePath` field added to `WorkspaceRef` type (`runtime/src/orchestration/types.ts`)
- All 5 workspace tool schemas updated with `basePath` parameter (`runtime/src/agents/tools/registry/tool-schemas.ts`)
- `resolveRef()` in `workspace-files.ts` combines `workspace.localPath + basePath`
- `job-create.ts` uses `ensureDefaultWorkspace()` + relative path instead of `ensureNamedWorkspaceForLocalPath()`
- `updatePlanTimestampForWorkspace` now matches on URI (not workspaceId) to avoid false matches when multiple jobs share the default workspace
- Coordinator and planner skills updated to pass `workspaceId` + `basePath` in all spawn prompts
- `formatWorkspaceLine` in `job-prompt.ts` includes both workspaceId and basePath

## Files Changed

- `runtime/src/orchestration/types.ts` -- `path` field on WorkspaceRef
- `runtime/src/agents/tools/registry/tool-schemas.ts` -- `basePath` on all 5 workspace tool schemas
- `runtime/src/workspaces/tools.ts` -- resolveRef uses basePath; plan timestamp uses URI
- `runtime/src/agents/tools/jobs/job-create.ts` -- uses default workspace + relative path
- `runtime/src/jobs/store/jobs.ts` -- updatePlanTimestampForWorkspace matches on URI
- `runtime/src/jobs/model/prompt.ts` -- formatWorkspaceLine includes workspaceId and basePath
- `runtime/assets/jobs/coordinator-system.md` -- basePath in spawn prompt requirements
- `plugin/skills/job-coordinator/SKILL.md` -- basePath refs
- `plugin/skills/job-planner/SKILL.md` -- basePath refs
- `runtime/src/agents/tools/jobs/run-complete.ts` -- operator notification on job completion
- `tests/smoke/workspace-structure.test.ts` -- 3 tests pass with new model

## Root Leakage Rule

The workspace root is shared and persistent. Job-specific files must never be read from or written to the root. A stale root-level `plan.md` can be injected into an unrelated coordinator prompt on a later job.

Readers such as `readPlanFile(workspace)` and `readContextFile(workspace)` should require `workspace.path` / basePath and return null when it is absent. Writers, setup tasks, coordinator skills, and trivial-gate shortcuts must write job artefacts under `jobs/<YYYY>/<Month>/<job-slug>/`.

Treat the root like `/etc`: only workspace-wide files belong there.

## Four-Piece Scope Check

A job's workspace scope is only correct when four pieces agree:

- The selected workspace reference identifies the intended named workspace.
- The job `basePath` points at the job-owned subdirectory.
- Spawn prompts and task instructions repeat both values, not a human shorthand.
- Workspace tools, runtime calls, and UI deep links pass the same workspace/basePath pair.

If any piece diverges, symptoms can look unrelated: files appear missing, agents read stale root artifacts, deep links open the wrong tree, or build tools write outside the job directory.

## Worker access authority

Job artefact access is project-scoped, not coordinator-specific. `requireWorkspaceFileAccess` delegates to basePath access, and a job's recorded `workspaceId + basePath` grants read/write on that subtree to any caller whose resolved Project matches the job Project; no direct workspace membership is required. Spawned workers inherit their parent's Project. A missed inheritance would silently resolve through Default Project and lose the job entitlement, producing a convincing missing-file symptom.

When investigating a report, first verify the exact `workspaceId + basePath`, both sessions' resolved Projects, and the same `workspace_list_files` call from each side. Omitting `basePath` asks for the shared root and is correctly refused; passing an agent id instead of a workspace UUID was a separate pre-v0.3.145 lookalike. Close unsupported reports as not reproducible, not fixed, and require instance/version, job and session identities, verbatim call/error, and paired listings before reopening.

## History

- 2026-03-09: Implemented; all 3 workspace structure smoke tests pass
- 2026-05-20: Added root-leakage enforcement after a stale root `plan.md` crossed into an unrelated compile coordinator prompt.
- 2026-05-20: Added the four-piece scope check after job UI, task prompts, and tool calls drifted apart.
- 2026-08-14: Recorded that job-worker access follows Project plus the job's exact workspace/basePath entitlement; issue #366 closed as not reproducible after the direct unit scenario passed.
