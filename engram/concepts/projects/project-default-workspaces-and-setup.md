---
created: 2026-07-24
updated: 2026-08-21
---
# Project Default Workspaces and Setup

Every Project owns a durable **default Workspace** recorded in `1p.db`. Project
creation runs through a synchronous provisioning service that creates the
Project, its Workspace, the `manage` link and the default pointer as one
operation, then hands off to a guided setup conversation. Boot reconciliation
heals installations that predate the feature or that failed mid-provisioning.

Build history: an internal note (default
Workspaces, guided setup, session-index recovery) and
an internal note (organisation notification
removed). The Projects primitive itself is [[projects]].

## The default Workspace is part of the Project's core graph

- **Storage.** `1p.db.projects.default_workspace_id` (nullable `TEXT`). It is
  in the fresh-create table body and added to older databases by
  `ensureProjectDefaultWorkspaceColumn()` in
  `runtime/src/player-one-db/schema.ts`. The project store maps it to
  `defaultWorkspaceId` on the wire (`runtime/src/projects/store.ts`,
  `runtime/src/projects/types.ts`, mirrored in
  `plugin/src/types/openclaw-plugin-sdk-projects.d.ts`).
- **Default Project adopts the original Home Workspace** created by
  `ensureDefaultWorkspace()`. Every later Project receives a standalone
  Workspace rooted at `projects/<project UUID>` under the workspace base.
- **Invariants.** The default must be **standalone**
  (`isStandaloneProjectWorkspaceId()` in `runtime/src/projects/workspace-scope.ts`),
  never agent-owned or Memory-owned, and linked to the Project with `manage`
  access. `assertDefaultWorkspaceAccess()` raises
  `project_default_workspace_must_be_standalone` or
  `project_default_workspace_requires_manage`.
- **It cannot be unlinked, downgraded or deleted while it is the default.**
  `assertProjectDefaultWorkspaceLinkChange()` in `runtime/src/projects/store.ts`
  rejects any workspace link change whose next access is not `manage` with
  `cannot_change_project_default_workspace_link:<project name>`. Deletion is a
  **separate guard** with its own error code: `workspaceDelete()` in
  `runtime/src/workspaces/manager.ts` scans `listProjects()` for any Project
  whose `defaultWorkspaceId` is this Workspace (after the Home
  `cannot_delete_default_workspace` check) and throws
  `cannot_delete_project_default_workspace:<comma-joined project names>` when that
  set is non-empty. Pinned by `tests/unit/project-setup.test.ts` ("guards
  selected defaults from Workspace deletion").
- **Writes.** `setProjectDefaultWorkspaceIfMissing()` is the compare-and-set form
  (`UPDATE ... WHERE id = ? AND default_workspace_id IS NULL`);
  `setProjectDefaultWorkspace()` is the explicit override and no-ops when the
  value is unchanged. Both emit `projects.updated` with action
  `default_workspace_set` only when a row actually changed.
- **Deliberately no Fold.** A Project default Workspace is a working file area,
  not a semantic corpus; `plugin/src/tools/project-admin.ts` states that creation
  "deliberately leaves it without Fold" and points at Memory Spaces as the normal
  knowledge layer.
- Project deletion still removes or migrates resources through the existing
  explicit deletion process described in [[projects]].

## Provisioning and recovery

`runtime/src/projects/setup.ts` is the canonical creation path, exposed as the
gateway method **`project.setup.create`** by `registerProjectSetupRpcs()`.

- `createProvisionedProject()` creates the Project (through the gateway
  `createProject()`, which already applies the established agent defaults: `main`,
  protected System agents and the removable general agent), provisions the
  Workspace, writes the `manage` Project link and sets the default pointer.
- **Concurrency.** `ensureProjectDefaultWorkspace()` holds a per-Project
  in-process promise lock (`__playerOneProjectWorkspaceSetupLocks`). If a concurrent
  operator or instance filled the default first, the compare-and-set loses
  harmlessly: setup preserves that choice, deletes only its own unused candidate
  Workspace, and removes the directory only when it did not exist beforehand.
- **Path safety.** `canonicalProjectWorkspacePath()` resolves
  `<workspaceBase>/projects/<projectId>` and rejects anything escaping the root
  (`project_workspace_path_outside_root`).
  `assertCanonicalProjectWorkspaceFilesystemPath()` additionally `lstat`s the
  target, rejects a pre-existing symlink or junction
  (`project_workspace_path_symlink`) and re-checks **realpath** containment. It
  runs both before creation and again once the Workspace exists.
- **Compensation prefers a preserved Project over a lost directory.** A newly
  created Project is deleted only when `failedProjectProvisioningWasFullyCleaned()`
  confirms the Workspace registration is gone and the directory was either
  pre-existing or successfully removed. Otherwise the Project is kept and the
  caller receives `project_provisioning_recovery_required`, so boot
  reconciliation can retry rather than losing the only record of an orphaned
  directory.
- **Raw gateway creation stays compatible.**
  `registerProjectDefaultWorkspaceReconciler()` subscribes to `projects.updated`
  and asynchronously provisions the default for `create` events that did not come
  through the setup service; the `__playerOneProjectServiceCreateDepth` counter stops
  it double-provisioning the service's own creations.
- **Boot.** `plugin/src/boot/init.ts` runs `ensureProjectDefaults()` inside the
  `default-workspace:ensure+projects+migrate` step. It fills only **missing**
  defaults, validates and preserves existing non-null choices, and reports
  failures (`[projects] N default Workspace repair(s) failed`) instead of
  silently replacing an operator choice. Idempotent across restarts, guarded by
  `__defaultWorkspaceMigrated` and `__projectDefaultWorkspaceReconcilerStarted`.
- **Agent-side repair.** `project_admin` action `set_default_workspace` accepts an
  existing Workspace id, slug or exact name only when it is standalone and
  already has manage access in the Project; omitting `workspace` provisions or
  repairs the canonical default. `repair_defaults` is the broader idempotent
  drift repair. Covered by `tests/unit/project-setup.test.ts`.

## Backup

- The original Home Workspace remains authoritative for Default Project during
  restore.
- Backup schema **v6** (`BACKUP_SCHEMA_VERSION` in
  `plugin/src/backup/manifest.ts`, supported set `[1, 2, 3, 4, 5, 6]`) carries
  Project default Workspace intent and dependency closure. `isMasterManifestV6()`
  gates the v6-only apply paths in `plugin/src/backup/import.ts`.
- Legacy **v2 to v5** imports provision defaults synchronously and compensate
  failed partial creation (`import.ts` branches on `schemaVersion < 6`).
- Regression: `tests/unit/backup-project-default-workspace.test.ts`. See
  an internal note for the wider import/export model.

## Job Workspace rules

`runtime/src/agents/tools/jobs/job-create.ts` resolves Job Workspaces against the Project
default.

- A Job created **without** an explicit Workspace, or with a local Workspace
  whose `uri` is blank, inherits the current Project's default via
  `resolveProjectDefaultWorkspace()`. This requires exactly **one** resolved
  Project; an ambiguous set fails before any file or Job state is created.
- An unavailable or invalid default returns
  `project_default_workspace_unavailable` with a repair hint pointing at
  `project_admin` action `set_default_workspace` or an explicit Workspace choice.
- An **explicit** local Workspace must resolve to a registered named Workspace,
  be linked to the same Project and grant `manage` access. Identity is derived
  from the Workspace URI rather than a caller-supplied Workspace UUID.
  Unregistered paths, cross-Project Workspaces and `use`-only links all fail
  before files or Job state exist.
- The Job directory keeps the "`uri` means workspace root" convention:
  `jobDirInWorkspace()` produces the absolute path and the workspace ref carries
  the relative `path`, never a duplicated subdirectory in both fields.

## Guided setup on Project creation

`ui/src/components/projects/CreateProjectDialog.tsx` drives the hand-off:

1. call `createProjectSetup()` (`project.setup.create`) from
   `ui/src/monitors/projects.ts`, which returns `project`, `defaultWorkspace` and
   `workspaceCreated`;
2. refresh the projects monitor and select the new Project;
3. mint a stable session key with `createChatKickoffSessionKey("main")` and
   assign it through **`session_index.assignInitial`** (`assignInitialSessionProject`)
   **before** the first turn, so the setup chat cannot inherit the previously
   selected Project;
4. navigate with a hidden kickoff:
   `Load the setup-project skill for Project "<name>" (<id>) and begin the guided setup.`

`setup-project` lives at `plugin/skill-data/setup-project/SKILL.md` with
`parent: projects` and `disable-model-invocation: true`. It is a **routed child**
of the `projects` skill, exact-name loadable and absent from search, not a
searchable top-level skill. It inspects the generated default Workspace and
offers existing Agents, shared Knowledge, standalone Workspaces, chats and
Automations as explicit choices, applying only what the operator confirms.

The same kickoff plumbing is covered by `ui/src/test/chat-kickoff.test.ts` and
`ui/src/test/projects-create-selection.test.tsx`.

The hidden guided-setup kickoff is intentional product behavior, not an unsolicited turn defect. A valid regression is wrong-Project assignment, duplicate kickoff, or the first operator message being dropped, delayed, or reordered around it. See an internal note.

## Upgrade organisation notification -- removed 2026-07-22

**Superseded.** Do not expect this notification in the current build.

- **Shipped 2026-07-18.** Upgraded installations with more than one Project
  received a one-time `Review Projects` operator notification that opened `main`
  in Default Project with the `organize-projects` skill. Single-Project
  installations recorded a durable `not_applicable` marker so adding a second
  Project later could not revive an upgrade notice, and a stale pending notice
  was cancelled if the installation returned to one Project.
- **Removed 2026-07-22** by `8229beaa7 fix(projects): remove redundant
  organisation notification`, which deleted
  `plugin/src/project-organisation-notification.ts`,
  `tests/unit/project-organisation-notification.test.ts` and the boot hook in
  `plugin/src/boot/init.ts`. The recorded rationale is that the LLM-driven
  platform update walkthrough now covers the project review. That is the
  operator's reasoning, not a named step: the walkthrough is release-note driven
  through `plugin/skills-agent/main/main-update/SKILL.md` and
  `runtime/src/update-gate/`, and neither hard-codes a project-review step. No
  source now writes or reads a `not_applicable` project marker.
- **Deliberately no data clean-up migration.** No deployed instance was known to
  hold a matching operator-request row. Existing terminal `not_applicable`
  markers are harmless and should be left in place while an older build may still
  be running, because they suppress the obsolete notice.
- **Still shipped:** the `organize-projects` skill
  (`plugin/skills/organize-projects/SKILL.md`, `tier: deferred`, an
  instance-wide audit that loads `projects`, `context-sources` and the
  `project-admin-set` toolset), with `tests/agent/organize-projects.test.ts` and
  `tests/unit/organize-projects-skill.test.ts`. Only the automatic notification
  producer went.
- **Still live:** the generic client-driven `open_chat` operator action executor
  in `ui/src/components/OperatorInbox.tsx`. It claims a short-lived server lease
  (`operator.claimAction`), assigns the target session's Project, finalises
  (`operator.finaliseAction`) before navigating and releases
  (`operator.releaseAction`) on failure, so two open Player One windows cannot both
  consume one nudge; handlers live in `plugin/src/setup-operator-channel.ts`.
  `ui/src/test/operator-inbox-open-chat.test.tsx` still uses the old
  `Review Projects` fixture as its sample action, but it now exercises that
  generic executor, not the deleted producer.
- **Known limitation carried over.** If finalisation fails *after* chat creation,
  the client does not delete the possibly valid chat, because the authoritative
  session assignment may already exist and the lost response is ambiguous. A
  fully resumable server-side action executor remains a separate improvement.

## Session index Project recovery

`1p.db.session_projects` stays authoritative for chat Project assignment; the
plugin's `session_index.projectId` is a query mirror (see [[projects]] and
[[session-index]]).

- `sessionIndexReconcileProjectMirror()` in `runtime/src/chat-catalog/session-index.ts` runs
  once per boot as the `projects:reconcile-session-index` step, guarded by
  `__sessionProjectMirrorReconciled`, and logs
  `[projects] reconciled session Project mirror (<updated>/<scanned> repaired)`.
- It scans **existing** `session_index` rows only, reads authority through the
  gateway's `getSessionProjectIds()`, and updates just the mismatching rows in a
  single `BEGIN IMMEDIATE` transaction with rollback, touching `projectId` alone
  plus the matching `trash_index` row. `updatedAt` is deliberately left untouched
  so recovery cannot change recent-chat ordering. It creates no phantom session
  rows and is idempotent.
- The **500-row chunking is on the authoritative read**, not the mirror write:
  `getSessionProjectIds()` in `runtime/src/projects/store.ts` slices its
  `session_projects` lookup 500 keys at a time to stay under the SQLite variable
  limit. Keys with no authority fall back to `DEFAULT_PROJECT_ID`, and Engram
  session keys are excluded from authority.
- Moving a chat still writes the silent Project-change notice and updates the
  runtime mirror. Project tools and skills explain that a moved conversation was
  created with another Project's base prompt and may need its Project skills and
  context reloaded.

## UI integration

- **`ProjectProvider` must be imported through the canonical alias.**
  `ui/src/App.tsx` uses `@/contexts/ProjectContext`. A relative import made Vite
  hot replacement load two module identities, so the dashboard threw
  `useProject must be used within ProjectProvider`.
- The setup RPC wrapper and the `ProjectSetupWorkspace` wire type live in
  `ui/src/monitors/projects.ts`. Default Workspace surfaces are covered by
  `ui/src/test/project-dashboard.test.tsx` and
  `ui/src/test/project-context-panel.test.tsx`.

## Verification and remaining live checks

The 2026-07-18 sweep passed 224 tests across 26 project-focused plugin suites,
131 gateway schema / Project store / method-scope tests and 101 changed UI tests,
plus focused runs of 74 backup tests, 57 operator-action tests, 33 Project store
tests, 19 setup and Job Workspace tests, and the session mirror suites. Plugin
typechecking, UI typechecking and the full UI production build passed. The
repository-wide gateway typecheck was blocked by an unrelated dirty fixture,
`bash-tools.exec-vault-session.test.ts`, whose completed-process object lacked
the then-new `exitSignal` and `timedOut` fields.

Outstanding **deployment** checks, not missing implementation:

- create and restart an upgraded multi-Project instance twice, confirming default
  Workspaces and setup chats do not duplicate;
- run the two-Project Project-skill acceptance path, including restart, backup
  restore and sandbox exclusion;
- exercise two-instance import and export.

The 2026-07-18 list also included confirming the one-time organisation workflow
on a multi-Project installation. That check is **void** since the notification
was removed on 2026-07-22.

## Related

- [[projects]] -- the Projects primitive, membership, RPCs and project-owned skills
- an internal note -- Workspace registry, standalone versus owner-bound
- [[session-index]] -- the `session_index.projectId` query mirror
- an internal note -- backup schema and project-scoped import/export
- [[operator-channel]] -- operator requests and leased client actions

## History

- 2026-07-18: durable Project default Workspaces landed
  (`projects.default_workspace_id`, `defaultWorkspaceId`, standalone plus
  `manage` invariants, `project.setup.create`, boot `ensureProjectDefaults()`,
  backup schema v6, Job Workspace inheritance, guided `setup-project` hand-off,
  session Project mirror recovery, the `ProjectProvider` alias import fix) and
  the one-time `Review Projects` upgrade notification shipped alongside it. See
  an internal note.
- 2026-07-22: the organisation notification, its boot hook and its unit tests
  were deleted (`8229beaa7`) because the platform update walkthrough covers the
  project review; no data clean-up migration was written and existing terminal
  `not_applicable` markers were left in place. The `organize-projects` skill and
  the leased `open_chat` operator action executor remain. See
  an internal note.
- 2026-07-24: corrected the core-graph invariant to record the deletion guard
  (`workspaceDelete()` throws `cannot_delete_project_default_workspace`, a guard
  separate from the link-change guard, pinned by
  `tests/unit/project-setup.test.ts`) and noted that session mirror recovery
  leaves `updatedAt` untouched to preserve recent-chat ordering. Documentation
  fix only, no code change.
