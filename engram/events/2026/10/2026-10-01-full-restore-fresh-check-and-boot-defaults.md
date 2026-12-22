> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Full restore: why no instance was fresh, the 0.0.0 version gate, and built-in Workspaces

Date: 2026-10-01. Lane `{rcfix}` for `{a80}`, branch `lane/rc-all` (release candidate on v0.3.277), CI run 36776310188.

## What failed

The two-instance e2e `runtime/test/a2a/backup-full-restore.e2e.test.ts` exported fine, then the restore failed in three independent ways, and `runtime-unit` failed on the census.

1. **Census labels.** Integration commit e7df29e8b gave the SQLite write census the labels `routing.db, providers.db` (fresh check) and `:memory:` (restore hold). `src/backup/census.test.ts` ("places and owns every database the SQLite write census knows") places every label, one database per label. The fresh check actually reads four databases through `readStateDatabase` (phone-lines, team-chat, routing, providers); each now has its own entry. The hold's scratch is `<private in-memory scratch>`, placed nowhere, like `<private snapshot copy>`.
2. **Every instance was "not fresh".** `src/player-one-db/orchestration-schema.ts` seeds the Main contact list (`list_main`) with `INSERT OR IGNORE` on every orchestration.db. The contact-list packer lists it and `CENSUS_BOOT_DEFAULTS` had no contact list, so the fresh check found "contactList: Main" on every instance, a fresh tenant and dev-host included: a full restore was refused everywhere with `not_fresh`. The CI log did not show it (`toMatchObject` omits the findings); found by reading the schema seeds. Fix: `MAIN_CONTACT_LIST_ID` in `src/flowdown/runtime/types.ts`, a contactList boot default in `src/backup/census.ts`, and a census test that fails when a new orchestration.db seeds a packer-listed row the boot defaults do not name. The e2e now prints the fresh result in its assertion message.
3. **too_old for a same-build archive.** An unstamped build reports `VERSION = "0.0.0"` (runtime/package.json is `0.0.0` until a build stamps it). The e2e harness runs unstamped, so its own backup compared older than the oldest registered migration. dev-host (stamped `0.3.x-dev.<ts>.<sha>`, suffix stripped by `compareSemver`) and tenants (clean tags) never hit it; a developer's plain checkout would. Rule now: an archive whose version equals the runtime's passes both the preview and the boot step. One owner: `src/backup/version-gate.ts` (the boot step had its own copy of the gate).
4. **protected_system_agent on Engram's Workspace.** Workspace ids are random per instance, so every built-in Workspace in the archive (each built-in agent's own, `default`, `memory-systems`) planned as "create". Engram's applier refuses (`apply-entities.ts`), failing the whole restore; the other built-ins would have got a second `kind='agent'` row and a `<slug>-<id8>` folder the agent never uses. Fix in `src/backup/import-plan.ts`: `bootDefaultWorkspaceTargets` maps each boot-default Workspace onto the target's own by `bootDefaultKey` (the fresh check's rule), read from the metadata the preview extracted; it then follows the collision rule like the built-in agents do. Engram's agent and Workspace are always kept. A Project's default Workspace is left to the Project mapping (`automaticDefaultWorkspaceMap`). Test: `platform-tests/unit/backup-boot-default-workspaces.test.ts`.

## Open question for the operator

The Restore tab sends `defaultCollision: "skip"` (`ui/src/pages/backups/restore/useRestoreFlow.ts`). In a fresh target the only clashes are boot defaults, so a full restore keeps the target's: the source's built-in agents' settings (main, general), their Workspace files, the core Memory Spaces (main-mem, general-mem, coordinator-mem) and the Main contact list's contacts do not travel. Before the fix they did not arrive usefully either (duplicate rows, unused folders). Candidate: a full restore overwrites boot defaults with the source's (Engram excepted). Not decided.

## Verification recipe

- `pnpm test -- src/backup/census.test.ts src/player-one-db/sqlite-write-census.test.ts src/backup/backup-fresh.test.ts src/backup/backup-boot-restore.test.ts` from `runtime/`.
- From `platform-tests/`: `npx vitest run unit/backup-boot-default-workspaces.test.ts`. In a lane worktree the platform-tests aliases for `curated-models` and other SDK subpaths point at `runtime/dist`, which a worktree lacks: symlink the main checkout's `runtime/dist` for the run and remove it after.
- Do not run `npx prettier` in `runtime/`: it rewraps at 80 columns and oxfmt does not undo object expansions. Use `node_modules/.bin/oxfmt -c .oxfmtrc.jsonc --write <files>`.

## Current retrieval

- an internal note
