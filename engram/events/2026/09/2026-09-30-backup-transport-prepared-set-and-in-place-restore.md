> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Backup transport: the prepared set, part.json, staging by identity, restore read in place (lane 3, 2026-09-30)

Lane `{bk3}` (transport) of the full export and import round, branch `lane/bk-transport`. Plan: an internal plan ("Transport"); shapes from `runtime/src/backup/full-contracts.ts`. Subsystem page: `docs/technical/subsystems/backup-restore.md`.

## What exists now

- **`part.json`** is the first entry of every zip part, stored uncompressed (`ZipPartWriter.ensurePartOpen`). Parts are identified by it on import, never by file name. Encrypted `.zip.age` parts are identified by `parsePartFileName` until unlock; the contract regex accepts a browser's duplicate marker before `.zip` or before `.age` (Chrome `.zip (1).age`, Firefox `.zip(1).age`).
- **The prepared set** (`runtime/src/backup/prepared-set.ts`, table `backup_prepared_sets`, `state` column on `backup_export_parts`): whole set or rolling window chosen by `planPreparedSet` through `infra/storage-admission.ts`; rolling window holds the writer while two parts wait and deletes a part once downloaded in full (serve-file `onServedInFull`) or confirmed by a move receipt (`confirmPartDelivered`). Everything a reader needs (`preparedSetStatus`, `preparedSetSummary`, `openPreparedPart`) reads the database, so a restart and the move's listing agree. Links re-serve under their stored token after a restart.
- **serve-file** (`/__files__`) serves one `Range`, a strong ETag (the part's SHA-256) and honours `If-Range`.
- **Uploads** of kind `backup-import` are admitted by free space (the 1 GB cap stays for workspace uploads), write chunks straight into `backups/imports/<id>/.incoming/`, and `stageReceivedPart` renames the finished file into place under its canonical name. Foreign parts (another export id) are refused; parts are checked against the prepared-set manifest when it was dropped.
- **Restore reads parts in place** (`StagedArchive` in `import-archive.ts`): preview extracts only the manifest and each entity's primary file; apply extracts one entity's group (its primary path's first two directories) just before its applier runs, removes it after, and deletes each part once nothing in it is pending. An applier with `readsArchive: true` gets `ctx.archive` and nothing is extracted for it (for the `instance` entity). A failed apply cannot be retried from the same upload.

## Gotchas found

- **yauzl 3.2: `for await` over a stored entry's stream never ends.** A stored (uncompressed) entry is handed out as fd-slicer's own `ReadStream`; its async iterator hangs after the data (seen with `lazyEntries: true, autoClose: false`). `data`/`end` events and `stream/promises.pipeline` work. `readZipEntry` in `import-archive.ts` uses events for this reason; do not "tidy" it back to `for await`.
- Old tests inspected the archive by reading the staging directory after preview, which only worked because preview extracted everything. They now call `platform-tests/helpers/backup-archive.ts` (`extractStagedArchive`) to look.
- The platform-tests battery needs `runtime/dist` for eight plugin-sdk aliases (curated-models among them); a fresh lane worktree has none, so symlink the main checkout's `runtime/dist` to run it locally.
- `heavy.sh` refuses whole-project type checks (runtime `tsgo`, platform-tests `tsc`): they run in CI. Use `npx oxlint --type-aware --type-check <files>` from `runtime/` (it refuses `..` paths).
- The secret scan flags `token:` / `serveToken:` assignments; a serve token is a link id, marked `secret-scan-ok` on the line.

## Not done here (other lanes)

`backup.export.start` does not yet call `planPreparedSet` (lane 1 wires it with its archive estimate and passes `preparedSetMode`, `storageReservation`, `summary`); lane 4 registers `setEncryptedPartOpener` at unlock and should call `refreshStagedImport` so an encrypted import learns its part count; the UI (lane 5) reads `downloadUrl`/`manifestUrl` and clicks each link for "Download all".

## Current retrieval

- an internal note
- an internal note
