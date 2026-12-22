> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Backup restore path: five defects from the first live round trip, and their fixes

Lane {bkfix3-restore} for {a80}, branch `lane/bkfix3-restore` from `lane/rc-all` at `27aea0189`, 2026-10-01. A live round trip of a full backup on the test instance found five restore defects; the packers' own defects went to the sibling lane {bkfix3-pack}.

## 1. An encrypted restore never left "Checking the backup…"

Cause: the import becomes `staged` only once it knows its part count, which comes from the master manifest in the last part. An encrypted part was staged by its name with `manifest: null` (`import-staging.ts`, `identify`), and the count was read only in `refreshStagedImport`, which runs once, at unlock. The Restore tab unlocks before it sends any part (it checks the passphrase against the dropped part's header), so the refresh found nothing and no later part was ever read. A second unlock unstuck it, which is why it looked intermittent.

Fix: a part that arrives while its import holds the passphrase is read like a plain part, through the import's own unlocker (`openStagedPartZip`, which throws `PartLockedError` while locked): identified by its `part.json`, not its name, and its manifest gives the count. Parts staged before the unlock are read at unlock, as before, tolerating a part the passphrase does not open. Every order now reaches `staged`: parts first, passphrase first, passphrase between, a reload that unlocks again and resends. The sealed prepared-set manifest (`export-<id>.master-manifest.json.age`) is still kept and never read: the last part carries the same count, authenticated by the same passphrase, so a second decrypt path would add nothing the restore needs.

A runtime restart forgets the passphrase (by design); the follow-ups below give the status a typed code for it.

## 2. A full backup of a real instance could not be previewed

Cause: `skillPacker` (`pack-skills.ts`) recorded every shared skill's entity file as `skills/<name>/SKILL.md` even when the folder held no SKILL.md. Real instances have custom-skills folders holding only the operator's NOTES.md for a bundled skill (the two-home notes model; a restored system note lands there too). `validateStagedExport` then threw "missing entity file in archive: skill:<name>" and the whole preview failed. The page hid it: the background preview hands the import back as `staged` with an `error`, the page showed `staged` as "Checking", and the controller never asked again.

Fix: the packer records a file the folder really holds (SKILL.md, else `_meta.json`, else NOTES.md, else the first file written); the skill applier copies the whole folder either way. Validation now returns per-entity problems (`missing_file`, `checksum_mismatch`, `too_large`, `unsafe_path`) instead of throwing; structural problems (missing parts, the project graph) still throw. The preview leaves an unrestorable entity out of the diff, which is the list of what may be restored: `restorableManifest` (`import-plan.ts`) filters the manifest to the diff for the plan and the apply, so nothing reaches it, and to its dependants it is missing like an item the backup never held. The apply re-validates and stops only when an item the preview meant to restore has changed since. A damaged `instance` part becomes an `integrity` blocker on the instance part (the backup "can't be restored whole"; Import chosen items still works). The preview summary carries `itemProblems` (first 200) and `itemProblemCount`; the page lists them on the preview and the merge review. A stopped check is its own phase, `checkFailed`, with the reason and **Check again**.

## 3. A reopened pull awaiting confirmation had no Start pulling

Cause: the pull panel polled `backup.pull.status` only once it had pull facts of its own, which a page opened by `?import=` never has, so it never learned the pull's state, and its summary screen needed the summary from the claim. Fix: the panel polls whenever the import says it is a pull, shows a short loading line meanwhile, and takes the summary and host from the import's status (the pull's preview) when it has none of its own.

## 4. The not-fresh refusal folded every store into "connected accounts or settings"

Cause: a store finding carried only its census key, so the page could not name it. Fix: `FreshCheckArea` store findings carry `store: FreshCheckStore` (contract union, mirrored in the UI and pinned by the parity test; the `backup-restore` skill words every member, which `backup-skills.test.ts` checks). The page groups findings under Your work, Accounts and keys, Things added to Player One, and Settings and history, each kind by name ("808 team chat threads"), on the Restore tab and on the pull's confirmation screen.

## 5. A project restore claimed success and created nothing

Cause: the apply created only projects that a planned membership, a project skill or a Fold connection used. With every member already here and kept, and "add to project" unticked (the default), no membership was planned, so the project was skipped; the review row said "Will be created" from the mapping proposal alone. Fix: the plan lists the projects it restores (`ImportPlan.projects`, with `create`), every project an item it brings or keeps belongs to; the apply creates each one the plan creates, and a project it creates gets its own default Workspace, when that is already here under its own id, linked as part of the container whatever "add to project" says (the rest stay unlinked). A default the operator mapped onto a different Workspace here is still linked only when they tick it, because that grants the new project manage access to one of their Workspaces; without the tick the apply refuses ("requires a direct-manage default Workspace mapping"), as `backup-project-default-workspace.test.ts` pins. That refusal now comes in the review first (follow-ups below). `backup.import.plan` returns `createdProjects`, and the merge review's project rows say "Will be created" only when the plan does. The default collision rule and built-in item handling were not touched (open operator decision).

## Follow-ups ruled by {a80}

- **A created project's home mapped onto a different Workspace here, not added to the project.** Never linked implicitly (that would grant manage access). The planner flags it as a blocking warning, `project_home_unlinked` (with `sourceProjectId`, the home's `entityKey` and the mapped `targetId`), only for schema 6 and later, where the apply needs the home; the merge review words it with the way out (tick "add to project" on the home, or "Don't map it" so a new Workspace is made) and Import stays off. The apply stops on the plan's blocker before the old refusal could be reached. The review now offers "add to project" on a dependency row mapped onto an item here, as it does on a kept collision.
- **A passphrase lost to a restart.** `backup.import.status` carries `errorCode: "passphrase_required"` (`ImportStatusErrorCode`) while an encrypted import's parts still have to be read (`uploading`, `staged`, `previewing`, `previewed`) and the process holds no passphrase for it. `startPreview` refuses such an import before touching it. The Restore tab treats the code as the runtime's word over its own "unlocked", asks for the passphrase in place (no re-drop: the unlock checks against the staged parts' own header), then fetches the status and starts the check at once.
- **`backup_status` lists what cannot be restored.** The full list is kept on the import (`ImportRestoreState.itemProblems`, beside the summary's first 200); the tool returns `unrestorable` per import, 50 at a time with `nextCursor`, and takes `unrestorableCursor` with `importId` for the next page (`pageItemProblems`, `paging.ts`; a cursor it never gave is refused with the way back). It also returns `errorCode`. Names and ids from the archive are scrubbed like other free text.
- **A damaged project home Workspace** stays structural (the whole preview stops), but its refusal now names the project (its archive name on one line, cut to 120 characters) and why, with the way on, so the Restore tab's stopped-check screen says it.

## Verification recipes

- Bite runs copied each fixed file aside, put `HEAD`'s in place, ran the new tests (all failed as expected), and copied the fix back.
- Platform tests under `platform-tests/` resolve some `player-one/plugin-sdk/*` subpaths to `runtime/dist` (the alias table in `platform-tests/vitest.config.ts`). A lane worktree has no dist; a symlink to the shared checkout's `runtime/dist` let the backup suites load (they never exercise those subpaths), removed afterwards.

## Current retrieval

- an internal note
- an internal note
