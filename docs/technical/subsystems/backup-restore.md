# Backup and restore

This page explains how [Back up and move your data](https://docs.host.example.com/guides/backups/) works, and how the Backups page fits into [your installation](https://docs.host.example.com/parts/your-installation/).

Backups are page-first by design: the operator drives every export, move, import and Go live at Admin > Backups (`/admin/backups`), behind their password. Agents explain, diagnose and link, through the `backup-router` skill and the read-only `backup_status` tool (Agent skills and the status tool, below).

Two separate systems carry the name, and neither reads the other's archives. The Backups page (`runtime/src/backup/`) exports selected product objects as multi-part zip archives, to move a project between installations. The `easy backup` CLI writes one `tar.gz` snapshot of an installation's own state, and is covered at the end.

## The page

Admin > Backups (`ui/src/pages/Backups.tsx`) has two tabs and a "..." menu, and every place is a route (`ui/src/pages/backups/sections.ts`):

| Place | Route | What it is |
|---|---|---|
| Backup | `/admin/backups` | One backup of the whole instance (`BackupTab.tsx`). |
| Restore | `/admin/backups/restore` | Pull a backup by code, or drop its files (`restore/RestoreTab.tsx`). `?import=<id>` opens an import where it is. |
| Import chosen items | `/admin/backups/restore/chosen` | The merge review (`ImportsPanel.tsx`), a mode of Restore. |
| Sections | `/admin/backups/<slug>` | `projects` (Project Bundle), `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `chats`, `audit`, each in a `SectionFrame`. |

The "..." menu is the site's `RowActionsDropdown` in the tab header's `persistentActions`; on a phone it opens as a bottom sheet. The old Import tab's paths, `/admin/backups/import` and `/admin/backups/imports`, redirect to Restore (`ui/src/lib/legacy-routes.ts`), as does the bare `/backups` to the page. Skills is the only section without a project scope; the others choose one with the site's `ProjectPicker` and its "All projects" row.

**Backup** shows the estimate (`backup.export.estimate`, "Download size: about 4.20 GB in 9 parts.") and the last full backup, then Include secrets or Protect with a passphrase (`PassphraseFields.tsx`: confirmation, a strength meter, the bounds `MIN_BACKUP_PASSPHRASE_LENGTH` and `MAX_BACKUP_PASSPHRASE_LENGTH`, and the lost-passphrase warning). Then two ways out, in this order: Move to another Easy, whose panel plugs in at `move-mount.tsx`, and Download backup. Download asks for the password again (`PasswordCheck.tsx`) and starts `backup.export.start` with the `instance` scope and every type selected (`full-backup.ts`). The prepared set is read from `backup.export.status`: one plain link per part and the manifest, a tick once downloaded, and Download all, which clicks each link in turn through the browser's download manager (`downloads.ts`) and never fetches a part into the page. In a rolling window the tab says why, follows each link as its part appears, and says to start again if a part fails to save. What the export left out, each with its reason, and the credential-shaped strings it carried from the customer's own content are counted under the links and listed a page at a time from `backup.export.notes` (`ExportNotes.tsx`); `backup.export.status` lists the first hundred of each and counts them all (`skippedCount`, `warningCount`).

**Restore** puts Pull from another Easy first, then Restore from files. Both feed one pure reducer, `restore/restore-state.ts`, whose phase is derived from facts after every action: idle, dragging over, reading, wrong file, missing part, duplicate, two backups, damaged part and uploading on the files side; checking the code, the refusals (invalid, expired, revoked or used code, own code, unreachable, no public address, part too large), the summary awaiting confirmation and pulling on the pull side; and, either way, passphrase needed, won't fit, too new, too old, instance in use, checking, preview, merge, restoring, restarting, done and failed. `restore/useRestoreFlow.ts` holds the side effects: `backup.import.create` with the expected bytes, the unlock against the part's `age` header before any byte moves, the upload, polling `backup.import.status`, the background preview, Restore everything (`backup.import.plan` then `backup.import.apply` with the password), the one restart, Go live and Reset (`backup.import.cancel`). A failed restore says to bring the backup in again, since each part is deleted once read.

The drop zone (`restore/DropZone.tsx`) takes parts all at once or a few at a time, in any order. `restore/part-reader.ts` identifies each file in the browser before it is sent: a part by its stored `part.json`, whatever it was renamed to; an encrypted part by its name and the `age` magic line; a part from before schema 7 by its name; the manifest by its name; and it names what it cannot use (not a backup, a renamed encrypted part, the zip of parts the old Download all built). Each part uploads under its canonical name through `uploadWorkspaceFileHttp` with a `backup-import` target (`ui/src/lib/chat-attachment-store.ts`): 8 MiB chunks, resumable, the manifest and the last part first, with pause, resume, cancel and a screen wake lock. Choose files does everything a drop does, a polite live region announces each state, notices are tied to the Choose files button with `aria-describedby`, and each part's progress is a real `progressbar`.

**Import chosen items** pages the preview's items from `backup.import.items`, keeps one default for items already here (keep or overwrite) with per-item exceptions, maps projects with `ProjectPicker` (with "Create a new project") and missing dependencies with `AgentPicker` or the site's `PagedPicker` (`ui/src/components/PagedPicker.tsx`, a searchable picker over a paged server list), reviews the exact plan, and applies it after the password check. It never brings the `instance` entity: that arrives only in a full restore into a new instance.

**Paged lists.** Every list pages from the server and draws only the rows in view (`VirtualRows.tsx`: `@tanstack/react-virtual` plus `useInfiniteSentinel`; `usePagedList.ts`). A picker's selection is `{ mode: "all", except }` or `{ mode: "some", ids }` (`selection.ts`), so ticking all of 5,000 chats sends `"all"` with the unticked ids as `exclude`, and the merge review sends a selection mode and a collision default rather than one key per item. The RPC shapes are mirrored in `ui/src/gateway/backupContracts.ts`, wrapped in `backupApi.ts` and worded in `backupWords.ts`; `runtime/src/backup/full-contracts.ui-parity.test.ts` fails when the mirror drifts.

## The bundle format

An export is one or more zip parts written by `ZipPartWriter` (`runtime/src/backup/zip-stream.ts`), named `export-<exportId>-part-NNN.zip` (`.zip.age` when encrypted), deflated at level 6 and rolled over at 512 MB. A file that would carry a part past that starts a part of its own. Parts are not a memory bound, because the writer streams to disk: they bound what one download, upload or move holds at once, so a typical export is one file.

Every part starts with `part.json`, stored uncompressed: the export id, the part number and when the export started. A part therefore says what it is whatever it was renamed to, and a restore identifies it by that rather than by its file name.

Entities are appended one at a time and the master manifest last, so it lands in the final part while its own `partNumber` field reads 1. Its in-zip `parts[]` array is empty, because per-part checksums are unknowable before the zips are finalised; the prepared-set manifest `export-<exportId>.master-manifest.json`, offered as the set's last download, carries every part's size and SHA-256.

## The prepared set

`runtime/src/backup/prepared-set.ts` turns an export's parts into downloads and move sources, in one of two modes chosen by free space before the export starts (`planPreparedSet`, through the storage admission policy in `runtime/src/infra/storage-admission.ts`):

| Mode | When | How |
|---|---|---|
| Whole set | Every part fits | All parts are written first, then offered at once; they live for 24 hours. |
| Rolling window | Only two parts fit | Each part is offered as soon as it is finalised, the writer waits while two parts sit on disk, and a part is deleted once it has been downloaded in full or a move receipt confirms it (`confirmPartDelivered`). |

If even two parts do not fit, the export is refused before it starts, with the bytes needed and free. The state lives in `backup_prepared_sets` and a `state` per part row (`preparing`, `ready`, `downloaded`, `moved`, `deleted`), so `backup.export.status`, the move adapter (`openPreparedPart`, `openPreparedSetManifest`, `subscribePreparedSet`) and a restarted runtime all read the same thing. Links are served by `/__files__/<token>/<name>` with `Range`, a strong ETag (the part's SHA-256) and `If-Range`, so a broken download resumes; after a restart a link is re-served under its stored token. An export still building when the runtime restarts cannot finish, and the cleaner marks it failed and deletes its parts.

`MasterManifest` (`runtime/src/backup/manifest.ts`) carries:

| Field | What it holds |
|---|---|
| `schemaVersion` | 7 at this commit; versions 1 to 7 are readable. Schema 7 is schema 6 plus the `instance` scope and entity and a `summary` (counts, restored bytes, whether the archive carries the `instance` entity, secrets and encryption), which readers use without walking `entities`. |
| `exportId`, `partCount`, `platformVersion`, `createdAt`, `createdBy`, `selection`, `flags`, `scope` | Provenance and exactly what was asked for, so a re-run reproduces it. |
| `entities[]` | Per entity: `type`, `id`, `name`, `path` in the zip, `sha256`, `bytes`, `deps[]` as type-prefixed ids, `partNumber`, `logicalKey` and `addedBy`. |
| `projects[]`, `memberships[]`, `globalLinks[]` | The project graph, including `defaultWorkspaceSourceId` (V6) and membership access of `use` or `manage` (V5). |
| `foldSourceConnections[]` | Portable intent only (V4). Local source ids and connection configuration never travel. |
| `skipped[]` | What the export left out, and why. Absent when nothing was skipped. |

Both export and import run project ids through `validateManifestProjectIds`, which rejects path-like or non-canonical ids at the archive boundary.

## Scope, selection and counts

Scope and content are separate choices. `ExportScope` is one project, all projects, global, or the whole instance, and `validateExportScope` (`runtime/src/backup/scope.ts`) enforces the rules: shared skills and system notes require global scope, every other type requires a project scope, flow providers arrive only as flow dependencies, and a legacy whole-Projects snapshot cannot be created. The `instance` scope is the exception that makes a full backup: it selects every type (`instanceScopeSelection`), project member or not, global types and flow providers included, keeps every project in the manifest, and is the only scope that may select the singleton `instance` entity. Candidate enumeration and export start validate against one authoritative project graph snapshot, so a stale or crafted request cannot widen its scope.

Each tick box on the Project Bundle section shows a count from one `backup.export.counts` call for the scope, filtered to the ids eligible under it. The pickers page from `backup.export.candidates` (`{ cursor, limit, query }`), which every packer answers through its `listPage` and `count` (`runtime/src/backup/paging.ts` holds the keyset cursor and the in-memory pager).

## Dependency planning

`resolveSelection` (`runtime/src/backup/deps.ts`) expands the selection into an ordered list. It walks each packer's `deps()` recursively, guards against cycles and emits in post-order, so dependencies precede the entities that need them. Every resolved entity records whether it came from the selection or from closure expansion, and closure entries carry a reason such as `required by flow:x`. This is why a flow arrives with its agents, its workspaces and its flow provider.

The resolver runs twice: the first pass establishes which projects the selection touches, the second adds each touched project's default workspace as a required entity. Without both passes, an all-projects scope with a narrow selection would drag every unrelated project workspace into the archive.

An entity that packs to nothing is skipped whatever the flags say, and the Project Bundle tab sets `skipOnError` so a packer failure on a non-required entity does not fail the export. The reason lands in `skipped[]`, in the `export.ready` audit entry and in `backup.export.status`.

## The three extra choices

| Flag | Default | Effect |
|---|---|---|
| `includeWorkspaceFiles` | off | Adds the working tree under each exported workspace. |
| `includeAgentSkills` | off | Adds each agent's private skills, without the rest of its tree. |
| `includeSecrets` | off | Writes credentials and API keys into the archive in plain text. The UI marks it dangerous. |

`includeDependencies` is always true from the page, and Memory Space content always travels with a selected Memory Space. Chats are a real choice, off by default because conversations and their uploads dominate archive size.

With `includeSecrets` off, `isSecretPath` (`runtime/src/backup/pack-files.ts`) filters whole files by name (`.env*`, `credentials`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `.netrc` and similar), and `redactSecrets` (`runtime/src/backup/redact.ts`) replaces the value of any secret-named key inside structured payloads with the sentinel `__REDACTED__`. On import `restoreRedacted` puts the live target value back or drops the key, so a merge never overwrites a working credential with a placeholder.

Then a token scan (`runtime/src/backup/token-scan.ts`) reads every text entry the writer appends for a credential's own shape, using the logs' dictionary (`TOKEN_SHAPE_PATTERNS` in `runtime/src/logging/redact.ts`) with its PEM entry narrowed to private keys: a certificate or a public key is not a secret. A hit in a system store, anything under `instance/` the runtime itself writes, fails the export naming the entry. A hit in the customer's own content (workspace files, uploads, transcripts after redaction, every entry of a selective export, and the `instance` stores the census marks `customerContent`: hosted sites under `canvas`, installed plugins under `extensions`, installed hooks under `hooks`) is carried and listed as a warning (`ExportWarning`), in the `export.ready` audit entry and on `backup.export.status`. Which is which is read from the archive path by `isCustomerContentArchivePath` (`census.ts`), which fails closed: a path not exactly as the packer writes it is a system store.

## Encrypted parts, unlock and the password re-check

A secrets-ticked full backup writes every part as its own [age](https://age-encryption.org/v1) file with the passphrase (scrypt) recipient: `export-<id>-part-001.zip.age`, work factor 18, 64 KiB authenticated chunks. Nothing in a part, entry names included, reads without the passphrase, and the open-source `age` tool opens any part with the same passphrase (`age -d`). The format is implemented over `node:crypto` in `runtime/src/backup/part-encryption.ts` (the `age-encryption` package runs its ciphers on the main thread at about a ninth of the speed) and pinned by the C2SP/CCTV age test vectors in `runtime/test/fixtures/age-cctv/`. An encrypted part is read in place: `openAgePart` gives yauzl a random-access reader that authenticates each chunk before releasing it, so plaintext never touches disk, and a truncated, extended or altered part is refused.

`backup.import.unlock` (`runtime/src/backup/import-unlock.ts`, `operator.admin`) checks a passphrase against one part's header, a staged part's or the move listing's before any part arrives. A wrong one is refused after one scrypt run, about a second, and ten wrong ones lock that import for 15 minutes. A right one is held in memory for that import only and zeroed when the import is cancelled, forgotten or a day old; it is never written, logged, audited or returned, and a restart asks for it again.

A secrets-ticked backup, issuing a move code and every restore carry a `ReauthProof`: the operator's password, checked on the server by `verifyReauthProof` (`runtime/src/backup/reauth.ts`) against the user signed in on the requesting browser device. Nothing is kept, so a proof is single use, five wrong passwords lock that user out for 15 minutes, and a connection with no signed-in user behind it is refused (`reauth_unavailable`).

## The full backup: the census and the `instance` entity

A full backup carries everything no other packer does as one singleton entity, `instance`, packed last by `runtime/src/backup/pack-instance.ts`. What it carries is decided by the census (`runtime/src/backup/census.ts`): one entry per store, naming exactly one owner (a packer, the manifest's project graph, `instance`, `rebuild`, `keepTarget` or `leave`) and whether it is secret. `census.test.ts` enumerates every top-level entry of the three data roots in each boot-matrix fixture and in a freshly booted tenant (`census-fresh-tree.json`), every entry under `state/agents/<id>/`, every database the SQLite write census knows, every table of `easy.db` and `orchestration.db`, and every top-level config key, and fails when one has no owner. Adding a store is one census line.

The entity's primary file, `instance/instance.json`, is the `InstanceBundle`: the carried config keys (`instance/config.json`, includes resolved, `${VAR}` and vault references kept, never an instance-bound path from `runtime/src/canon/instance-bound-config.ts` and never `agents.list`), every carried file under `instance/files/<root>/`, consistent `backup()` snapshots of the databases no packer reads by row (`instance/databases/`, taken off the event loop by `runtime/src/easy-db/sqlite-snapshot.ts`), JSON-lines row dumps of the census's tables (`instance/rows/`), and what was left out. A top-level entry the census does not name is carried and listed as `unclassified`. With secrets off, secret stores are omitted and named, JSON and database values are redacted with vault references kept (`redactSecretValues`), and database text holding a credential's shape is masked, each snapshot or row dump with a masked value listed as an `ExportWarning`; with secrets on, secret stores travel under `instance/secrets/`. The vault's items travel only through the vault's own export (`runtime/src/backup/instance-vault.ts`), never as a file.

`backup.export.estimate` sizes a backup before it starts by packing it (`runtime/src/backup/estimate.ts`): the export's own entity list (`resolveExportEntities`) goes through the export's own packers into `SizingPartWriter` (`sizing-writer.ts`), a `ZipPartWriter` whose byte sink only counts, so parts are cut by the real writer's rules and a tree two packers carry (an agent's workspace, a Memory Space inside its Workspace) is counted twice, as it is written. No compression is assumed: every entry counts at zlib's `deflateBound` of its uncompressed size with its zip records, every part adds its end records and `age`'s header and tags. Packing for an estimate sizes rather than reads where it can: database snapshots from the file and its write-ahead log, row dumps measured from the live database, the vault from its store, transcripts without a redacted copy. The estimate must never be below the backup, and the mode comes from the prepared set's own `planPreparedSet`, planned for two of the largest parts. `backup.export.start` and the Move panel's full backup (`startFullBackup`) share one path, `startBackup` (`runtime/src/backup/full-backup.ts`): a secrets-ticked or full backup asks for the password again first, secrets need a passphrase and any passphrase meets the contract's bounds, the prepared set's plan holds the space until the export ends, and the passphrase encrypts every part and is zeroed when the export finishes.

## Moving to another instance by code

**Move to another Easy** hands a prepared backup straight to a new instance over the instance transfer component (`runtime/src/instance-transfer/`), which A2A already uses to move files between instances. The move is that component's second consumer (`runtime/src/backup/move/`); both share the one component a process may have through `runtime/src/instance-transfer-host/`, where A2A's ports are the primary set and the move's calls are routed to it by its purpose kind (`backup-move`), its peer namespaces and its handle prefix.

- **The code.** `backup.move.issue` (`operator.admin`, password asked again) returns one pasted string, `easy-move-1.` plus base64url of the old instance's public origin, its transfer peer id, the export id and a 256-bit secret. The old instance keeps only a key derived from the secret (`backup_moves` in `orchestration.db`) and names the holder `code:<hash of the secret>`. The code must be claimed within an hour, is claimed by the first instance that pulls, and can be revoked (`backup.move.revoke`); `backup.move.availability` says whether this instance can offer a move at all (it needs a public HTTPS address).
- **The wire.** Every request from the new instance is signed with that key (`runtime/src/backup/move/auth.ts`: HMAC over the method, path, time, nonce, claim token and body, headers `x-easy-move-auth`, `x-easy-move-claim`, `x-easy-move-puller`), goes only to the origin in the code, through A2A's guarded outbound fetch. The first signed `GET /__jobs__/backup-move/<exportId>` claims the code with a random token that every later request must repeat, and returns the offers so far, the backup's summary and the first part's `age` header. Each prepared part is its own transfer set, offered as it becomes ready, plus one for the prepared-set manifest; a receipt confirming a part calls the prepared set's `confirmPartDelivered`, which is what lets a rolling window delete it and write the next.
- **The pull.** `backup.pull.start` (`operator.admin`, password asked again) decodes the code, refuses this instance's own (`own_code`), claims it and creates an import whose parts arrive by pull (`backup_pulls`), then waits in `awaitingConfirmation`: nothing moves until `backup.pull.confirm`, which refuses while the version, space, fresh or passphrase check fails, the same checks the import shows as preview blockers. Parts land in the import's staging through `stageReceivedPart`, and the import's own phases take over. A timer asks the listing again every few seconds while a pull is open; a pull resumes by itself after a restart, and ends if its import is cancelled.
- **Refusals** are typed (`MoveRefusal`): `invalid_code`, `expired`, `revoked`, `already_claimed`, `own_code`, `unreachable`, `no_public_address`, `part_too_large` (a part over the component's 1 GB ceiling, named by `refusalDetail`; the backup is downloaded instead) and `too_new`.

## What never travels

| Not exported | Detail |
|---|---|
| Provider accounts and API credentials | Filtered or redacted unless the operator opts into secrets. |
| Channel and delivery account authorisation | Delivery account ids are stripped and a task needing one is restored disabled; contact channel rows travel with `account` set to null. |
| Knowledge source tokens | A Memory Space's Fold binding is packed as intent only and restored disconnected. |
| Chat routing and channel origin | A chat's transcript, uploads, title, model and thinking level travel; its channel account, delivery context, auth profile and coding-harness session identity do not, so a channel chat restores as a web chat. |
| Bundled system skills | Only the operator's `NOTES.md` refinements travel, as `skill` or legacy `systemNote` entities. |
| Flow run history and approval | A flow exports authored source plus the latest successful build; a flow provider is restored in `draft` state with `approvedAt` and `approvedBy` cleared, so trigger code is re-approved on the target. |
| Memory Space transient state | Trash, caches, `.fold`, `indexes`, `scan-state.json` and `index.sqlite`. Contracts, settings and durable content travel. |
| Next-run timing | A scheduled task keeps its definition and durable attempt count, not its schedule state. |

## The import pipeline

1. `backup.import.create` returns an `importId`, an upload target of `{ type: "backup-import", importId }` and the staging area's free bytes; given `expectedBytes`, it refuses before anything moves when the parts will not fit. Parts are then uploaded over HTTP, each admitted by free space rather than a size cap, with its chunks written straight into the import's staging directory (`.incoming/`).
2. `stageReceivedPart` (`runtime/src/backup/import-staging.ts`) identifies each finished file by its `part.json`, or an encrypted one by its name until unlock, whatever the browser called it. The first part fixes the export id and a part from any other backup is refused; when the prepared-set manifest is dropped too, every part is checked against its SHA-256. The part is renamed into place under its canonical name, and the import is promoted to `staged` once every declared part is in. The last part carries the master manifest and the Restore tab uploads it first, so the part count is known before the rest move; arrival order never matters.
3. **Preview changes** calls `backup.import.preview`, which returns at once and runs in the background (`runtime/src/backup/import-background.ts`); the result lands in `backup.import.status`, because a full backup's preview takes longer than the browser's 30-second request timeout. It reads the parts in place (`StagedArchive`, `runtime/src/backup/import-archive.ts`), extracting only the manifest and each entity's primary file, refuses a legacy V1 whole-Projects snapshot, and runs `validateStagedExport`: every declared part present, every entity file present and matching its SHA-256. Paths come from an untrusted manifest, so `safeStagingPath` containment-checks each one before any read. The summary it keeps on the import names its blockers (a newer schema, and for a full restore an instance that is not fresh, or an `instance` part too new or too old).
4. The returned `ImportDiff` marks each entity `new`, `collision` or `missing_dep` and carries the project mapping proposals: source Default maps to target Default, exact ids map automatically, same-name matches ask for confirmation, and unmatched projects propose creation. A V1 archive with project-linked resources sets `requiresTargetProject`, and the operator picks one target.
5. Import chosen items sends one default for every collision, `skip` unless the operator changes it, which the planner turns into a `keep`, with per-item exceptions and a selection mode (`ImportResolutionV7`); the runtime expands both over the stored diff. New items are created regardless, overwriting is an explicit choice, and a kept item joins a project only when the operator ticks it.
6. **Review exact plan** calls `backup.import.plan` with that resolution (a default collision rule, its exceptions and a selection mode, `{ mode: "all", except }` or `{ mode: "some", ids }`), resolved against the previewed diff on the server so nothing scales with the archive. The runtime, not the browser, generates the immutable plan, keeps it, and returns its digest and counts: ordered entity operations (`create`, `overwrite`, `keep`, `skip`), the project and entity id maps, membership and global-link writes, default-workspace assignments, knowledge-source connections and warnings, one of which can block apply. Connections are matched by durable identity, never recreated, and a `fold_source_missing` or `fold_source_ambiguous` warning names what will be skipped.
7. **Apply Import** calls `backup.import.apply` with the resolution, the plan's digest and the operator's password again. The apply rebuilds the plan and refuses a digest that no longer matches, then runs in the background and reports progress through `backup.import.status`.
8. Apply runs inside one database transaction, collecting filesystem undo closures as it goes. Project containers are created first, resources next, and memberships, global links, default workspaces and Fold source connections last. On failure the transaction rolls back, the undo closures run in reverse and the project graph is restored; if compensation fails, the import is marked `needs_attention` rather than `failed`.
9. Apply reads the parts in place too: each entity's files (everything under its primary file's first two directories) are extracted just before its applier runs and removed after, and a part is deleted as soon as nothing in it is still needed, so peak disk is about the restored data plus the parts not yet consumed. An applier that sets `readsArchive` gets the parts themselves as `ctx.archive` and nothing is extracted for it. A failed apply cannot be retried from the same upload, because consumed parts are gone.

## Full restore

A backup that carries the `instance` entity is a full restore, allowed only into a fresh instance. The plan's "Restore" section has the design; the code is in `runtime/src/backup/`.

- **Fresh check** (`fresh-check.ts`): the workbench's candidate lists hold nothing beyond the census's boot defaults (built-in agents, their Workspaces, the `default` and `memory-systems` Workspaces, three Memory Spaces), there is no project beyond Default, and no channel account, provider account, API key beyond the runtime's own service key, or vault item beyond platform-managed ones. On an instance in use the preview blocks the `instance` part with the findings, and **Import chosen items** merges the rest of the same upload with the `instance` entity left out of the selection.
- **Staging** (`apply-instance.ts`): the `instance` applier runs last and streams the part into `<root>/.restore/<importId>/` beside each root, because on a Kubernetes tenant the state dir and the config home are separate mounts and a rename across them fails. Each file is checked against its SHA-256. Vault items are the one live write, through the vault's own import. After the transaction commits, `state/.restore/pending.json` lists every move.
- **Restart** (`restore-restart.ts`): the restore needs a new process, so no SQLite handle survives. In a tenant container `ops/deploy/start.sh` does not relaunch Node, so the process exits and the container restarts (Kubernetes `restartPolicy: Always`, compose `restart: unless-stopped`). systemd and launchd relaunch it as a service, and an unsupervised run respawns a detached child.
- **Boot step** (`boot-restore.ts`): `applyPendingRestore` runs in the gateway entry before the config is read. It moves the staged files and snapshots into place, removing a replaced database's WAL. It merges the staged config keys (`restore-config-merge.ts`: never `agents.list`, never an instance-bound path, and a redacted secret keeps the live value). It inserts row dumps by shared columns, each dump in one transaction that records it done, and clears the markers of migrations introduced after the archive's runtime version. Every step is safe to repeat, so a boot killed part-way is finished by the next one. A step that fails for good is reported, not retried.
- **Reconcile** (`restore-reconcile.ts`): after boot, the outcome is recorded on the import and in the audit log, Fold is re-attached to restored Workspaces that were bound at the source and to restored Memory Spaces, and a full chat search reindex starts.
- **Arrive paused, then Go live** (`restore-hold.ts`, `restore-golive.ts`): channel accounts (staged config), webhooks (staged rows), phone lines (`held_at` in the staged phone-lines store; a held line is refused on `/v1/chat/completions`), scheduled tasks and flow triggers (their appliers) arrive disabled. The hold record lists exactly what was enabled at the source, and `backup.import.golive` enables those.

## Audit log and retention

Every step writes to an append-only `backup_audit` table through `writeAudit` (`runtime/src/backup/audit.ts`): `export.start`, `export.ready`, `export.failed`, `export.download`, `export.delete`, `export.expired`, `import.upload`, `import.staged`, `import.preview`, `import.apply`, `import.cancel`, `import.needs_attention`, `import.failed`, and for a full restore `import.restart` and `import.golive`. Each row holds a timestamp, actor, action, target id and a JSON details blob, rendered by the Audit log section (`/admin/backups/audit`), paged, with a Details link.

Export parts live under `backups/exports/<exportId>` in the runtime's orchestration data directory, served through tokened URLs with a default time to live of 24 hours. A cleaner runs every five minutes, deletes the files of expired exports, marks the record expired and writes `export.expired`, leaving the registry and audit rows in place. Deleting an export withdraws its links and deletes its parts at once, and cancelling an import deletes its staging directory. **Re-run** builds a fresh archive from the stored selection and its exclusions under a new export id, through the same checks as a new backup: the passphrase is never kept, so re-running a secrets-ticked backup asks for it again.

## The CLI

`easy backup` (`runtime/src/cli/program/register.backup.ts`) is the whole-installation archive, unrelated to the page.

| Command | Options |
|---|---|
| `easy backup create` | `--output <path>`, `--json`, `--dry-run`, `--verify`, `--only-config`, `--no-include-workspace` |
| `easy backup verify <archive>` | `--json` |

`create` resolves its plan from disk through the path resolver, deduplicating assets so a workspace already inside the state directory (`~/.easy` on a fresh install) is not archived twice. `verify` checks the archive structure and its embedded manifest, including a path-traversal check on every asset path.

## The RPC surface

The page's methods are registered by `registerBackupGatewayMethods` in `runtime/src/backup/gateway.ts`: `backup.export.start`, `backup.export.estimate`, `backup.export.status`, `backup.export.delete`, `backup.export.rerun`, `backup.import.create`, `backup.import.unlock`, `backup.import.status`, `backup.import.preview`, `backup.import.plan`, `backup.import.apply`, `backup.import.golive`, `backup.import.cancel`; the paged lists in `runtime/src/backup/gateway-paging.ts`: `backup.export.candidates`, `backup.export.counts`, `backup.export.list` (with the kind and the "..." section filtered on the server), `backup.export.notes` (what a finished export left out and flagged), `backup.audit.list` and `backup.import.items`, each `{ cursor, limit }` in and `{ items, nextCursor, total }` out; and the move's seven, registered by `registerBackupMoveGatewayMethods` (`runtime/src/backup/move/gateway.ts`): `backup.move.availability`, `backup.move.issue`, `backup.move.revoke`, `backup.move.status`, `backup.pull.start`, `backup.pull.confirm`, `backup.pull.status`. `backup.export.start` takes `exclude` for server-side select all. Every method that writes (export start, delete and rerun; import create, unlock, preview, apply, Go live and cancel; the move's issue, revoke, start and confirm) needs `operator.admin`, because a backup can carry every secret and a restore replaces the stores. The shapes of the new and changed ones are in `runtime/src/backup/full-contracts.ts`. Parameters and responses are on the reference page.

## Agent skills and the status tool

One searchable router and three children carry what an agent needs, and none of them lets an agent move data or secrets:

| Skill | Where | Holds |
|---|---|---|
| `backup-router` | `runtime/assets/skills/` (searchable) | The four ways in and out (move by code, download, restore from files, import chosen items) and when each fits; fresh, secrets and the passphrase, the password check, hosted against self-hosted, storage; what agents may and may not do |
| `backup-move` | `runtime/assets/skill-data/` | Move to and Pull from another Easy: the code, every move and pull state, every `MoveRefusal` and `MoveCodeError` with its fix, stopping the old instance before Go live |
| `backup-restore` | `runtime/assets/skill-data/` | The Restore tab's states, every `PreviewBlockerCode`, import status and phase, the restart, the hold and Go live, every `FinishChecklistKind`, reindexing |
| `ui-backups` | `runtime/assets/skill-data/` | The page layer: the two tabs, the "..." sections, Import chosen items |

`runtime/src/backup/backup-skills.test.ts` reads those unions from `full-contracts.ts` with the TypeScript parser and fails when a member has no guidance in its skill, so a new code cannot ship unexplained.

`backup_status` (`runtime/src/backup/status-tool.ts`) is owner-only and granted to main through `TOOLS_MANAGEMENT`. It reads through the same paths as the page (`preparedSetStatus`, the move's `readMoveStatus` and `readPullStatus`, and `buildImportStatusResponse`) and returns `BackupStatusToolOutput`: recent backups with their preparation mode, parts on offer, warning count and any move by code, recent imports with phase, blockers, pull state and refusal, hold count and the Finish setting up checklist, and the audit tail, each with a deep link (`/admin/backups/restore?import=<id>` for an import and for an audit row about one, `/admin/backups/audit` for any other row). Its output is copied field by field from the records, and the free-form parts (audit details, blocker detail, checklist text, failure messages) drop secret-named keys and scrub move codes and tokened download paths, so it never returns a passphrase, move code, download token or secret.

## Related

- [Projects](projects.md)
- [Workspaces and cloud sync](workspaces.md)
- [Scheduling and webhooks](scheduling.md)
- [Memory overview](../memory/README.md)
- [Fold, full-text search and context search](../memory/search.md)
- [Skills mechanism](../runtime/skills.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Back up and move your data](https://docs.host.example.com/guides/backups/)
