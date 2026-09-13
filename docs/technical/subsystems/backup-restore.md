# Backup and restore

This page explains how [Back up and move your data](https://docs.host.example.com/guides/backups/) works, and how the Backups page fits into [your installation](https://docs.host.example.com/parts/your-installation/).

Backups are page-first by design: there is no agent tool for export or import, and the shipped `ui-backups` skill marks its coverage as informational, so the assistant explains what travels while the operator drives the work at Admin > Backups (`/admin/backups`).

Two separate systems carry the name, and neither reads the other's archives. The Backups page (`runtime/src/backup/`) exports selected product objects as multi-part zip archives, to move a project between installations. The `easy backup` CLI writes one `tar.gz` snapshot of an installation's own state, and is covered at the end.

Every tab is a route. Project Bundle sits at `/admin/backups`, the rest at `/admin/backups/<slug>`: `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `import` and `audit`. Panel keys stay camelCase in code and are hyphenated for the URL, and because Import is one tab its slug is singular; `ui/src/lib/legacy-routes.ts` redirects the older `/admin/backups/imports` and the bare `/backups`. Skills is the only export surface without a project scope.

## The bundle format

An export is one or more zip parts written by `ZipPartWriter` (`runtime/src/backup/zip-stream.ts`), named `export-<exportId>-part-NNN.zip`, deflated at level 6 and rolled over at a soft threshold of 512 MB. Parts are not a memory bound, because the writer streams to disk: they exist to stay under the chunked-upload cap that applies on re-import, so a typical export is one file.

Entities are appended one at a time and the master manifest last, so it lands in the final part while its own `partNumber` field reads 1. Its in-zip `parts[]` array is empty, because per-part checksums are unknowable before the zips are finalised; a sidecar `export-<exportId>.master-manifest.json` carries the real ones for external tooling.

`MasterManifest` (`runtime/src/backup/manifest.ts`) carries:

| Field | What it holds |
|---|---|
| `schemaVersion` | 6 at this commit; versions 1 to 6 are readable. |
| `exportId`, `partCount`, `platformVersion`, `createdAt`, `createdBy`, `selection`, `flags`, `scope` | Provenance and exactly what was asked for, so a re-run reproduces it. |
| `entities[]` | Per entity: `type`, `id`, `name`, `path` in the zip, `sha256`, `bytes`, `deps[]` as type-prefixed ids, `partNumber`, `logicalKey` and `addedBy`. |
| `projects[]`, `memberships[]`, `globalLinks[]` | The project graph, including `defaultWorkspaceSourceId` (V6) and membership access of `use` or `manage` (V5). |
| `foldSourceConnections[]` | Portable intent only (V4). Local source ids and connection configuration never travel. |
| `skipped[]` | What the export left out, and why. Absent when nothing was skipped. |

Both export and import run project ids through `validateManifestProjectIds`, which rejects path-like or non-canonical ids at the archive boundary.

## Scope, selection and counts

Scope and content are separate choices. `ExportScope` is one project, all projects, or global, and `validateExportScope` (`runtime/src/backup/scope.ts`) enforces the rules: shared skills and system notes require global scope, every other type requires a project scope, flow providers arrive only as flow dependencies, and a legacy whole-Projects snapshot cannot be created. Candidate enumeration and export start validate against one authoritative project graph snapshot, so a stale or crafted request cannot widen its scope.

Each tick box on the Project Bundle tab shows a count from `backup.export.candidates` for that entity type, filtered to the ids eligible under the current scope.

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

1. `backup.import.create` returns an `importId` and an upload target of `{ type: "backup-import", importId }`. Parts are then uploaded over HTTP into a staging directory.
2. `onPartUploaded` recounts the parts physically present, learns `exportId` and `partCount` from the manifest-bearing part, and promotes the import to `staged` once every declared part has arrived. Because the master manifest is in the last part, promotion cannot depend on arrival order.
3. **Preview changes** calls `backup.import.preview`. It extracts every part, refuses a legacy V1 whole-Projects snapshot, and runs `validateStagedExport`: every declared part present, every entity file present and matching its SHA-256. Paths come from an untrusted manifest, so `safeStagingPath` containment-checks each one before any read.
4. The returned `ImportDiff` marks each entity `new`, `collision` or `missing_dep` and carries the project mapping proposals: source Default maps to target Default, exact ids map automatically, same-name matches ask for confirmation, and unmatched projects propose creation. A V1 archive with project-linked resources sets `requiresTargetProject`, and the operator picks one target.
5. Every collision defaults to `skip` in the UI, which the planner turns into a `keep`. New items are created regardless, overwriting is an explicit per-item opt-in, and a kept item joins a project only when the operator ticks it.
6. **Review exact plan** calls `backup.import.plan`. The runtime, not the browser, generates the immutable plan: ordered entity operations (`create`, `overwrite`, `keep`, `skip`), the project and entity id maps, membership and global-link writes, default-workspace assignments, knowledge-source connections and warnings, one of which can block apply. Connections are matched by durable identity, never recreated, and a `fold_source_missing` or `fold_source_ambiguous` warning names what will be skipped.
7. **Apply Import** calls `backup.import.apply` with the reviewed plan as `expectedPlan`, and apply rejects drift from it.
8. Apply runs inside one database transaction, collecting filesystem undo closures as it goes. Project containers are created first, resources next, and memberships, global links, default workspaces and Fold source connections last. On failure the transaction rolls back, the undo closures run in reverse and the project graph is restored; if compensation fails, the import is marked `needs_attention` rather than `failed`.

## Audit log and retention

Every step writes to an append-only `backup_audit` table through `writeAudit` (`runtime/src/backup/audit.ts`): `export.start`, `export.ready`, `export.failed`, `export.download`, `export.delete`, `export.expired`, `import.upload`, `import.staged`, `import.preview`, `import.apply`, `import.cancel`, `import.needs_attention`, `import.failed`. Each row holds a timestamp, actor, action, target id and a JSON details blob, rendered by the Audit Log tab (`/admin/backups/audit`) with a Details link.

Export parts live under `backups/exports/<exportId>` in the runtime's orchestration data directory, served through tokened URLs with a default time to live of 24 hours. A cleaner runs every five minutes, deletes the files of expired exports, marks the record expired and writes `export.expired`, leaving the registry and audit rows in place. **Re-run** builds a fresh archive from the stored selection under a new export id.

## The CLI

`easy backup` (`runtime/src/cli/program/register.backup.ts`) is the whole-installation archive, unrelated to the page.

| Command | Options |
|---|---|
| `easy backup create` | `--output <path>`, `--json`, `--dry-run`, `--verify`, `--only-config`, `--no-include-workspace` |
| `easy backup verify <archive>` | `--json` |

`create` resolves its plan from disk through the path resolver, deduplicating assets so a workspace already inside the state directory (`~/.easy` on a fresh install) is not archived twice. `verify` checks the archive structure and its embedded manifest, including a path-traversal check on every asset path.

## The RPC surface

The page calls thirteen methods, registered by `registerBackupGatewayMethods` in `runtime/src/backup/gateway.ts`: `backup.export.start`, `backup.export.status`, `backup.export.list`, `backup.export.candidates`, `backup.export.delete`, `backup.export.rerun`, `backup.import.create`, `backup.import.status`, `backup.import.preview`, `backup.import.plan`, `backup.import.apply`, `backup.import.cancel`, `backup.audit.list`. Parameters and responses are on the reference page.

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
