> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A full restore brings the source's built-in items across (2026-10-01)

Lane `{builtins}` for orchestrator `{a80}`, branch `lane/builtins` off the v0.3.278 release candidate. Settles the open question in `2026-10-01-full-restore-fresh-check-and-boot-defaults.md`.

## The ruling

Operator, 2026-10-01: a full restore ("Restore everything" into a fresh instance, and a Move) brings the source's built-in items across, replacing the new instance's own: the `main` and `general` agents' settings and Workspace files, the core Memory Spaces (main-mem, general-mem, coordinator-mem), the Main list's contacts, and every other item the fresh check treats as a boot default. Engram is never written: its agent, Workspace and memory stay the target's. The review says plainly, before the operator confirms, which built-in items will be replaced, and the confirm stays an explicit action. Selective restores (Import chosen items, the "..." sections) keep their behaviour: a clash keeps what is here unless the operator picks overwrite.

## How it is built

- **One rule in the planner** (`runtime/src/backup/import-plan.ts`, `buildPlanForApply`). When the plan applies the `instance` part (the archive holds it and the selection includes it), every target item that is a census boot default (`bootDefaultKey`; a Workspace when it lands on the target's own boot default or on the Default Project's Home) is planned `overwrite`, whatever `defaultCollision` or exception the client sent. It runs through the existing appliers in place, so no second row or folder appears. The Default Project's Home, which a merge always keeps, is overwritten in place in a full restore. Engram's agent and Workspace stay `keep` (the earlier `isEngramTarget` rule).
- **The warning is read from the same plan.** `wholeRestoreOverwrites` builds the full restore's plan with no operator choices and returns what it overwrites; `replacedBuiltIns` (`runtime/src/backup/restore-builtins.ts`) groups the target's built-in items into agents (an agent's own Workspace folds into its agent), Memory Spaces (a core memory's Workspace folds into its Space), contact lists and other Workspaces, by their names on the target, never Engram's. The preview summary carries it as `replacesBuiltIns` (`ReplacedBuiltIns` in `full-contracts.ts`, mirrored in `ui/src/gateway/backupContracts.ts`). A pull awaiting confirmation has no parts yet, so its preview lists every built-in item the target has (`BackupMoveDeps.replacedBuiltIns`).
- **UI.** "Ready to restore" and the pull's confirm screen show "This restore replaces built-in items" with one line per group and "Engram stays as it is here." (`BuiltInsReplaced` in `restore/PreviewLists.tsx`, words in `backupWords.ts`, lines from `describeReplacedBuiltIns` in `restore-state.ts`). The password ask names the replacement. Restore everything now sends `defaultCollision: "overwrite"`, which on a fresh instance is the same thing.
- **Skills**: `backup-router`, `backup-restore`, `backup-move` and `ui-backups` say what a full restore replaces and that Engram stays. `backup_status` does not carry the list.

## Gotchas

- Overwriting a built-in agent plans its project memberships as `add`. `applyProjectGraph` refuses a membership for `main` or a derived system agent (`project_entity_membership_immutable`), but the export never carries one: the snapshot leaves out `main`'s links, and registering the system agents deletes theirs. If that ever changes, a full restore fails on it.
- The appliers merge folders: a target file the source does not have stays (a template file the source deleted reappears).

## Tests

- `runtime/src/backup/backup-full-restore-builtins.test.ts`: a hand-built full backup with a customised `main` (settings, Workspace files), Engram, main-mem, the Main list and the Home, restored into a fresh target with `defaultCollision: "skip"`: Main's settings and files, main-mem's content, the Main list's contacts and the Home are the source's, in place; Engram's are untouched; the preview lists exactly Main, Main memory, Main and Default; Import chosen items keeps every one. Three cases fail with the rule switched off.
- `ui/src/test/restore-preview.test.tsx` and `ui/src/test/move-panels.test.tsx`: the review and the pull's confirm screen list the groups and keep the confirm explicit.
- `runtime/test/a2a/backup-full-restore.e2e.test.ts` (CI only) now sends what the Restore tab sends and expects the Main list among the replaced items.

## Current retrieval

- an internal note
- [project knowledge and context access](../../../concepts/projects/project-knowledge-and-context-access.md)
