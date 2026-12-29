// Shared contracts for full export and import: one-click Backup and Restore,
// the `instance` packer, the prepared backup and the move between instances.
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md. Ownership and the change
// rule: private-repo/1p/plans/backup-restore/details/full-contracts.md.
//
// Types, constants and tiny pure helpers only. Every lane of the full backup
// round imports its shapes from here and no lane redefines one. A change to
// this file goes through the orchestrator. Every import below is type-only, so
// loading this module pulls in nothing but `node:crypto` for one digest.

import { createHash } from "node:crypto";
import { LEGACY_MOVE_CODE_PREFIXES } from "../canon/legacy-names.js";
import type { TransferOffer, TransferPurpose } from "../instance-transfer/index.js";
import type {
  VaultAccessMode,
  VaultAction,
  VaultActorRef,
  VaultItemMetadata,
  VaultPrincipalType,
} from "../vault/types.js";
import type { CollisionResolution } from "./apply-types.js";
import type { AuditAction } from "./audit.js";
import type { ImportResolution } from "./import-types.js";
import type {
  EntityType,
  ExportFlags,
  ExportScope,
  ManifestEntity,
  ManifestPart,
  ManifestProject,
  MasterManifestV6,
  Selection,
} from "./manifest.js";
import type { ImportWarning, ProjectMappingProposal } from "./planner.js";
import type { ExportStatus, ImportStatus } from "./registry.js";

// ---------------------------------------------------------------------------
// Manifest schema 7
// ---------------------------------------------------------------------------

/** Manifest schema a full-backup-capable exporter writes. Schema 7 = schema 6 plus the `instance` scope and entity and a `summary`. */
export const BACKUP_SCHEMA_VERSION_V7 = 7 as const;

/** The scope that selects every entity of every type, project member or not, global types included, plus the `instance` entity. */
export type InstanceExportScope = Extract<ExportScope, { kind: "instance" }>;

/** Every export scope from schema 7 on: the workbench's own (`manifest.ts`), which carries the `instance` scope. */
export type ExportScopeV7 = ExportScope;

/** Entity type key of the singleton `instance` entity. */
export const INSTANCE_ENTITY_TYPE = "instance" as const;

/** The one id the `instance` entity ever has. */
export const INSTANCE_ENTITY_ID = "instance" as const;

/** Selection key for the `instance` entity, joining `SELECTION_KEY_BY_TYPE` in `manifest.ts`. */
export const INSTANCE_SELECTION_KEY = "instance" as const;

/** Every entity type from schema 7 on: the workbench's own, `instance` included. */
export type EntityTypeV7 = EntityType;

/** A selection from schema 7 on: the workbench's own, with the `instance` singleton. */
export type SelectionV7 = Selection;

/** A manifest entity from schema 7 on: the workbench's own. */
export type ManifestEntityV7 = ManifestEntity;

/** Readable summary of an archive without walking its entities: what the drop zone, the move listing, the fresh check and the capacity check read. */
export interface ManifestSummaryV7 {
  /** Runtime version that wrote the archive, e.g. `0.3.280`. */
  sourceRuntimeVersion: string;
  /** Display name of the source instance, when it has one. */
  sourceInstanceLabel: string | null;
  /** Entities per type, the `instance` singleton included. */
  counts: Partial<Record<EntityTypeV7, number>>;
  /** Uncompressed bytes the archive restores, the sizing input for the capacity check. */
  restoredBytes: number;
  /** True when the archive carries the `instance` entity, which makes its import a full restore. */
  hasInstanceEntity: boolean;
  /** True when "Include secrets" was ticked. */
  includesSecrets: boolean;
  /** True when every part is an `age` file; on the target, read from the staged parts, never the manifest. */
  encrypted: boolean;
}

/** Master manifest schema 7, the last entry of the last part. `parts` stays empty in the zip copy and is filled in the prepared-set manifest. */
export interface MasterManifestV7 extends Omit<MasterManifestV6, "schemaVersion" | "scope" | "selection" | "entities"> {
  /** Always 7. */
  schemaVersion: typeof BACKUP_SCHEMA_VERSION_V7;
  /** Scope the export ran under. */
  scope: ExportScopeV7;
  /** Selection the export ran with. */
  selection: SelectionV7;
  /** Ids left out of an `"all"` key; the selection keeps `"all"`. */
  exclude?: NonNullable<ExportStartRequest["exclude"]>;
  /** Every packed entity, the `instance` singleton included. */
  entities: ManifestEntityV7[];
  /** Summary for readers that must not walk `entities`. */
  summary: ManifestSummaryV7;
}

// ---------------------------------------------------------------------------
// Parts and the prepared set
// ---------------------------------------------------------------------------

/** Archive path of the part header: the first entry of every part, stored uncompressed so a browser reads it from the file's first bytes. */
export const PART_HEADER_ENTRY = "part.json" as const;

/** Contents of `part.json`. The part count is absent on purpose: a rolling window does not know it until the last part. */
export interface PartHeader {
  /** Header format version. */
  v: 1;
  /** Manifest schema of the archive this part belongs to. */
  schemaVersion: typeof BACKUP_SCHEMA_VERSION_V7;
  /** Export id shared by every part of one backup. */
  exportId: string;
  /** 1-based part number. */
  partNumber: number;
  /** ISO timestamp the export started. */
  createdAt: string;
}

/** First line of an `age` file, how a reader recognises an encrypted part without the passphrase. */
export const AGE_FILE_MAGIC = "age-encryption.org/v1" as const;

/** How a backup is prepared: every part first when the instance has room, otherwise a rolling window of `ROLLING_WINDOW_PARTS`. */
export type PreparedSetMode = "wholeSet" | "rollingWindow";

/** Parts a rolling window keeps on disk at once. */
export const ROLLING_WINDOW_PARTS = 2 as const;

/** Export ids, import ids and part names use the shapes the upload allow-list already accepts (`handler.ts`). */
const EXPORT_ID_RE = /^[0-9a-z]{1,64}$/i;

/** Parsed name of a part file. */
export interface PartFileName {
  /** Export id from the name. */
  exportId: string;
  /** 1-based part number. */
  partNumber: number;
  /** True for a `.zip.age` part. */
  encrypted: boolean;
}

/** Canonical file name of a part: `export-<id>-part-001.zip`, or `.zip.age` when encrypted. */
export function formatPartFileName(exportId: string, partNumber: number, encrypted: boolean): string {
  if (!EXPORT_ID_RE.test(exportId) || !Number.isInteger(partNumber) || partNumber < 1) {
    throw new Error("invalid_part_name");
  }
  return `export-${exportId}-part-${String(partNumber).padStart(3, "0")}.zip${encrypted ? ".age" : ""}`;
}

/** Reads a part file name tolerantly: a browser's ` (1)`, `(1)` or `-1` duplicate marker is ignored before `.zip`, or between `.zip` and `.age` (Chrome, Edge and Firefox number a re-download before the last extension). Returns null for anything else. */
export function parsePartFileName(name: string): PartFileName | null {
  const match =
    /^export-([0-9a-z]{1,64})-part-(\d{3,})(?:\s*\(\d+\)|-\d+)?\.zip(?:(?:\s*\(\d+\)|-\d+)?(\.age))?$/i.exec(
      name.trim(),
    );
  if (!match) {
    return null;
  }
  const partNumber = Number(match[2]);
  return partNumber >= 1 ? { exportId: match[1], partNumber, encrypted: Boolean(match[3]) } : null;
}

/** File name of the prepared-set manifest: today's sidecar name, `.age` when the backup is encrypted. */
export function formatPreparedSetManifestFileName(exportId: string, encrypted: boolean): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}.master-manifest.json${encrypted ? ".age" : ""}`;
}

/** The plain-language note offered beside a set's parts once it is complete; never encrypted, it holds nothing sensitive. */
export function formatPreparedSetInfoFileName(exportId: string): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}-info.txt`;
}

/** A finished whole set as one uncompressed tar: every part, the manifest, then the note as `BUNDLE_INFO_ENTRY`. */
export function formatPreparedSetBundleFileName(exportId: string): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}.tar`;
}

/** The note's name inside the single file. */
export const BUNDLE_INFO_ENTRY = "info.txt";

/** The prepared-set manifest: the master manifest with `parts` filled (each part's length and SHA-256) and the preparation block. Published as the set's last download and as the move's manifest offer. */
export interface PreparedSetManifest extends Omit<MasterManifestV7, "parts"> {
  /** Every part, with the bytes and SHA-256 of the file as served (the `.age` file when encrypted). */
  parts: ManifestPart[];
  /** How the set was prepared. */
  preparedSet: {
    /** Whole set or rolling window. */
    mode: PreparedSetMode;
    /** True when every part is an `age` file. */
    encrypted: boolean;
  };
}

/** Where one prepared part is in its life. */
export type PreparedPartState = "preparing" | "ready" | "downloaded" | "moved" | "deleted";

/** One part as the Backup tab and `backup.export.status` show it. */
export interface PreparedPartStatus {
  /** 1-based part number. */
  partNumber: number;
  /** Canonical file name. */
  filename: string;
  /** Bytes, null while preparing. */
  bytes: number | null;
  /** SHA-256 of the served file, null while preparing. */
  sha256: string | null;
  /** Life-cycle state. */
  state: PreparedPartState;
  /** Same-origin tokened link (`/__files__/<token>/<name>`) while the part is on disk, else null. */
  downloadUrl: string | null;
}

// ---------------------------------------------------------------------------
// The `instance` entity's bundle
// ---------------------------------------------------------------------------

/** The data root a carried store belongs to: `state` = `resolvePlayerOneStateDir()`, `home` = `resolvePlayerOneConfigHome()`, `cfg` = `resolveConfigDir()`. */
export type InstanceRoot = "state" | "home" | "cfg";

/** The two databases whose uncovered tables the `instance` packer dumps row by row. */
export type RowDumpDatabase = "1p.db" | "orchestration.db";

/** Archive paths of the `instance` entity. Carried files keep their root-relative path under `files/<root>/`. */
export const INSTANCE_ARCHIVE_PATHS = {
  /** Primary JSON, the path recorded in the manifest entity. */
  primary: "instance/instance.json",
  /** Config keys the `instance` entity owns, redacted unless secrets were ticked. */
  config: "instance/config.json",
  /** Carried files: `instance/files/<root>/<relative path>`. */
  files: "instance/files",
  /** Database snapshots: `instance/databases/<root>/<relative path>`. */
  databases: "instance/databases",
  /** Row dumps: `instance/rows/<database>/<table>.jsonl`. */
  rows: "instance/rows",
  /** Secret-only files and rows, same sub-layout as above, present only when ticked. */
  secrets: "instance/secrets", // secret-scan-ok: an archive folder name, not a credential
  /** Vault items, one `VaultItemExport` per line, present only when ticked. */
  vault: "instance/vault/items.jsonl",
} as const;

/** Rejects absolute paths, traversal, empty segments and backslashes in a root-relative path. */
export function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false;
  }
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Archive path of a carried file or snapshot: `instance/<files|databases>/<root>/<path>`, under `instance/secrets/` when secret. */
export function instanceArchivePath(
  kind: "files" | "databases",
  root: InstanceRoot,
  relativePath: string,
  secret: boolean,
): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error("unsafe_instance_path");
  }
  const base = secret ? `${INSTANCE_ARCHIVE_PATHS.secrets}/${kind}` : INSTANCE_ARCHIVE_PATHS[kind];
  return `${base}/${root}/${relativePath}`;
}

/** Archive path of a row dump: `instance/rows/<database>/<table>.jsonl`, under `instance/secrets/rows/` when secret. */
export function rowDumpArchivePath(database: RowDumpDatabase, table: string, secret: boolean): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
    throw new Error("unsafe_table_name");
  }
  const base = secret ? `${INSTANCE_ARCHIVE_PATHS.secrets}/rows` : INSTANCE_ARCHIVE_PATHS.rows;
  return `${base}/${database}/${table}.jsonl`;
}

/** One file the `instance` entity carries. */
export interface InstanceFileEntry {
  /** Census key of the entry that assigned it. */
  censusKey: string;
  /** Data root. */
  root: InstanceRoot;
  /** Root-relative POSIX path. */
  path: string;
  /** Path inside the archive. */
  archivePath: string;
  /** Size in bytes. */
  bytes: number;
  /** SHA-256 of the bytes. */
  sha256: string;
  /** POSIX mode bits, when the source has them. */
  mode: number | null;
  /** True when carried only because secrets were ticked. */
  secret: boolean;
}

/** One database the `instance` entity carries as a `node:sqlite` `backup()` snapshot. */
export interface InstanceDatabaseEntry {
  /** Census key of the entry that assigned it. */
  censusKey: string;
  /** Data root. */
  root: InstanceRoot;
  /** Root-relative path of the database file, e.g. `usage.db`. */
  path: string;
  /** Path inside the archive. */
  archivePath: string;
  /** Snapshot size in bytes. */
  bytes: number;
  /** SHA-256 of the snapshot. */
  sha256: string;
  /** `PRAGMA user_version` of the snapshot, so the owner's own migration runs on open. */
  userVersion: number;
}

/** One table the `instance` entity carries as a row dump (JSON lines, one object per row, keyed by column name). */
export interface InstanceRowDumpEntry {
  /** Census key of the entry that assigned it. */
  censusKey: string;
  /** Database the table lives in. */
  database: RowDumpDatabase;
  /** Table name. */
  table: string;
  /** Path inside the archive. */
  archivePath: string;
  /** Column names at export; the boot step inserts by the columns both schemas share. */
  columns: string[];
  /** Rows dumped. */
  rowCount: number;
  /** SHA-256 of the dump file. */
  sha256: string;
  /** Row filter the census names, e.g. contacts in no list; null for the whole table. */
  filter: string | null;
  /** True when carried only because secrets were ticked. */
  secret: boolean;
}

/** One vault grant as exported; principals and projects keep their ids. */
export interface VaultGrantExport {
  /** Principal type. */
  principalType: VaultPrincipalType;
  /** Principal id, absent for principal types that have none. */
  principalId?: string;
  /** Project scope; absent means every project. */
  projectId?: string;
  /** Allow or deny. */
  effect: "allow" | "deny";
  /** Granted actions. */
  actions: VaultAction[];
  /** Expiry in epoch milliseconds, if any. */
  expiresAt?: number;
}

/** One line of `instance/vault/items.jsonl`, the input of `VaultStore.importItem`, which keeps `id`. Present only in an encrypted, secrets-ticked archive. */
export interface VaultItemExport {
  /** Item id, kept on import so `vault:{id}` references resolve unchanged. */
  id: string;
  /** Owning project, if any. */
  projectId?: string;
  /** Who may change sharing. */
  accessMode: VaultAccessMode;
  /** Searchable, non-secret metadata. */
  metadata: VaultItemMetadata;
  /** Current material, base64. */
  materialBase64: string;
  /** Expiry in epoch milliseconds, if any. */
  expiresAt?: number;
  /** Grants on the item. */
  grants: VaultGrantExport[];
  /** Whether the item is usable; a disabled item stays disabled on the target. */
  status: "active" | "disabled";
  /** Who created it; the agent prompt flow matches an agent's existing item by creator, so a restore without it makes duplicates. */
  creator: VaultActorRef;
}

/** A vault item named without material, so the Finish setting up checklist can list what to re-enter when secrets were not ticked. */
export interface OmittedVaultItem {
  /** Item id the restored references point at. */
  id: string;
  /** Title from the metadata. */
  title: string;
  /** Kind from the metadata. */
  kind: VaultItemMetadata["kind"];
}

/** Primary JSON of the `instance` entity (`instance/instance.json`). */
export interface InstanceBundle {
  /** Bundle format version. */
  bundleVersion: 1;
  /** Runtime version that packed it; the boot step clears markers of migrations introduced after it. */
  sourceRuntimeVersion: string;
  /** Absolute source roots, for rewriting hosted-site paths; `cfg` names which root `resolveConfigDir()` was. */
  sourceRoots: { state: string; home: string; cfg: "state" | "home" };
  /** True when secrets were ticked. */
  includesSecrets: boolean;
  /** Top-level config keys in `instance/config.json`. */
  configKeys: string[];
  /** Carried files. */
  files: InstanceFileEntry[];
  /** Carried database snapshots. */
  databases: InstanceDatabaseEntry[];
  /** Carried row dumps. */
  rows: InstanceRowDumpEntry[];
  /** Vault export, present only when ticked. */
  vault: { archivePath: string; itemCount: number; sha256: string } | null;
  /** What was left out because secrets were not ticked. */
  omitted: {
    /** Vault items to re-enter. */
    vaultItems: OmittedVaultItem[];
    /** Census keys of secret stores left out. */
    secretStores: string[];
  };
  /** Stores found on disk that the census does not name: left behind, not carried, and listed. */
  unclassified: string[];
  /** The origin the source's A2A peers know it by (`resolveA2aExpectedOrigin()`), or null; the target restores the A2A tables only when its own is the same. */
  sourceA2aOrigin: string | null;
}

// ---------------------------------------------------------------------------
// The census
// ---------------------------------------------------------------------------

/** What a census entry names: a path under a root (one `*` per segment allowed), a database table, or a top-level config key. */
export type CensusStore =
  | { kind: "path"; root: InstanceRoot; path: string }
  | { kind: "table"; database: string; table: string }
  | { kind: "configKey"; key: string };

/** Fields every census entry has. */
export interface CensusEntryBase {
  /** The store. */
  store: CensusStore;
  /** True when the store holds secrets: carried only when ticked, and redacted or omitted otherwise. */
  secret: boolean;
  /** One line saying why this owner. */
  reason: string;
}

/** One census entry: exactly one owner per store. `packer` names an existing entity type; `instance` may snapshot a database or filter a table; `projectGraph` is the manifest's project graph; the rest carry nothing. */
export type CensusEntry = CensusEntryBase &
  (
    | { owner: "packer"; packer: EntityType }
    /** `customerContent`: files the customer or their agents made or installed (hosted sites, plugins, hooks), not a store the runtime writes; a credential's shape there is a warning, never a failure (`token-scan.ts`). */
    | { owner: "instance"; snapshot?: boolean; filter?: string; customerContent?: boolean }
    /** Carried by the master manifest's project graph (`captureExportProjectGraph` in scope.ts), not by a packer. */
    | { owner: "projectGraph" }
    | { owner: "rebuild" }
    | { owner: "keepTarget" }
    | { owner: "leave" }
  );

/** Owner names, for exhaustive switches. */
export type CensusOwner = CensusEntry["owner"];

/** Stable key of a census store: `path:<root>:<path>`, `table:<database>:<table>` or `config:<key>`. */
export function censusKey(store: CensusStore): string {
  switch (store.kind) {
    case "path":
      return `path:${store.root}:${store.path}`;
    case "table":
      return `table:${store.database}:${store.table}`;
    case "configKey":
      return `config:${store.key}`;
  }
}

/** Something a new tenant boots with, which does not make an instance "in use". */
export interface CensusBootDefault {
  /** Entity type of the default. */
  entityType: EntityType;
  /** What `id` is matched against: the entity id, its slug (workspaces and Memory Spaces, whose ids are minted at random), the agent that owns it (an agent's own workspace, `kind = 'agent'`), or its marker description (the auto-created personal Notes workspace). */
  by: "id" | "slug" | "ownerAgent" | "description";
  /** The id, slug or owning agent id, or a pattern with `*` when the runtime derives it. */
  id: string;
  /** Why it exists on a fresh tenant. */
  reason: string;
}

// ---------------------------------------------------------------------------
// Fresh check, pending restore, hold
// ---------------------------------------------------------------------------

/** A store the fresh check reads besides the candidate lists, named so the page and the skills can say what it is: the operator's own channel accounts, keys, tools and settings that a full restore would replace. */
export type FreshCheckStore =
  | "channels"
  | "providerAccounts"
  | "apiKeys"
  | "vaultItems"
  | "hostedSites"
  | "dynamicTools"
  | "installedHooks"
  | "installedPlugins"
  | "a2aPairings"
  | "webhookEndpoints"
  | "phoneLines"
  | "teamChat"
  | "modelRouting"
  | "providerConnections"
  | "teams";

/** Where a fresh-check finding was made: entities of one type beyond the boot defaults, or a store the `instance` part would replace. */
export type FreshCheckArea =
  | { kind: "entity"; entityType: EntityTypeV7 }
  | { kind: "store"; censusKey: string; store: FreshCheckStore };

/** One thing that makes an instance not fresh: an entity type beyond the boot defaults, or a store the `instance` part would replace that already holds the operator's data. */
export interface FreshCheckFinding {
  /** Where it was found. */
  area: FreshCheckArea;
  /** How many items were found. */
  count: number;
  /** Up to three display names, for the plain message. */
  examples: string[];
}

/** Result of the fresh check a full restore requires. */
export type FreshCheckResult =
  | { fresh: true; checkedAt: string }
  | { fresh: false; checkedAt: string; findings: FreshCheckFinding[] };

/** Journal path, relative to the state root. `.restore/` is never backed up and never moved. */
export const PENDING_RESTORE_JOURNAL_PATH = ".restore/pending.json" as const;

/** Staging directory of one import, relative to each root it stages on (the state root and the config home). */
export function restoreStagingDir(importId: string): string {
  if (!EXPORT_ID_RE.test(importId)) {
    throw new Error("invalid_import_id");
  }
  return `.restore/${importId}`;
}

/** Filesystem root a boot step writes under: `cfg` is resolved to one of these before the journal is written. */
export type RestoreRoot = "state" | "home";

/** One idempotent step of the boot step; every move checks both ends, so a step is safe to repeat after a crash. */
export type PendingRestoreStep =
  | { kind: "moveFile"; root: RestoreRoot; from: string; to: string }
  | { kind: "replaceDatabase"; root: RestoreRoot; from: string; to: string }
  | { kind: "mergeConfig"; from: string; keys: string[] }
  | { kind: "insertRows"; database: RowDumpDatabase; table: string; from: string }
  | { kind: "clearMigrationMarkers"; introducedAfter: string };

/** The pending-restore journal the boot step reads before any store opens, and deletes when every step is done. Paths are root-relative. */
export interface PendingRestoreJournal {
  /** Journal format version. */
  v: 1;
  /** Import it belongs to. */
  importId: string;
  /** Export it came from. */
  exportId: string;
  /** ISO timestamp it was written. */
  createdAt: string;
  /** Runtime version of the archive. */
  sourceRuntimeVersion: string;
  /** Runtime version that staged it; a different runtime at boot refuses the journal. */
  targetRuntimeVersion: string;
  /** Steps in order. */
  steps: PendingRestoreStep[];
}

/** One item a restore disabled until Go live. */
export type HeldItem =
  | { kind: "channelAccount"; channel: string; accountId: string }
  | { kind: "scheduledTask"; id: string; name?: string }
  /** The flow and exactly the trigger subscriptions the hold disabled, since triggers are held per subscription. */
  | { kind: "flowTrigger"; flowId: string; name?: string; subscriptionIds: string[] }
  | { kind: "webhook"; id: string; name?: string }
  | { kind: "phoneLine"; id: string; name?: string }
  /** Config switches the hold turned off: `hooks.enabled` (the /hooks ingress and the Gmail watcher) and `hooks.internal.enabled`. */
  | { kind: "hooks"; flags: Array<"enabled" | "internal.enabled"> }
  /** A permanent hosted app that does not autostart until Go live. */
  | { kind: "hostedApp"; id: string; name?: string }
  /** An installed plugin (`cfg/extensions/<name>`), a plugin in a Workspace's own plugin folder (`<workspace>/.1p/extensions/<name>`, its Workspace named by `workspaceId`), or a hook (`cfg/hooks/<name>`), kept aside and put in place at Go live. */
  | { kind: "installedCode"; store: "plugins" | "hooks"; name: string; workspaceId?: string }
  /** A secret provider that runs a program (`secrets.providers.<name>`, source `exec`): not run until Go live, which restarts Player One so its references resolve. */
  | { kind: "secretProvider"; name: string }
  /** An A2A grant that was active at the source: it arrives pending, and Go live makes it active again. */
  | { kind: "a2aGrant"; grantId: string };

/** The hold record, kept with the import until Go live; lists exactly what was enabled at the source. */
export interface RestoreHold {
  /** Import it belongs to. */
  importId: string;
  /** ISO timestamp the hold was applied. */
  createdAt: string;
  /** Items disabled on arrival. */
  items: HeldItem[];
  /** ISO timestamp of Go live, null until then. */
  releasedAt: string | null;
  /** Items Go live could not switch on, recorded only by Go live when it had failures. */
  failed?: string[];
}

// ---------------------------------------------------------------------------
// After a restore
// ---------------------------------------------------------------------------

/** Kinds of line on the Finish setting up checklist. */
export type FinishChecklistKind =
  | "goLive"
  | "reconnectAccount"
  | "reconnectChannel"
  | "webhookUrl"
  | "reenterVaultItem"
  | "signInDevices"
  | "reissueApiKey"
  | "rePairA2a"
  | "installedTools"
  | "restartForPlugins"
  | "reindexing"
  | "customDomain"
  | "chooseAccountPools";

/** One line of the Finish setting up checklist. */
export interface FinishChecklistItem {
  /** Kind. */
  kind: FinishChecklistKind;
  /** Plain label for the operator. */
  label: string;
  /** Same-origin deep link to fix it, if one exists. */
  link: string | null;
  /** True once done (reindexing: once finished). */
  done: boolean;
  /** Optional plain detail, e.g. the new webhook URL or reindex progress. */
  detail: string | null;
}

// ---------------------------------------------------------------------------
// RPC contracts
// ---------------------------------------------------------------------------

/**
 * The re-check for secrets-ticked backups, move codes and restores: the
 * signed-in administrator's password where the installation has passwords, or
 * a fresh sign-in where it signs people in through Player One (#88). Verified
 * once, for the one request it travels with; never stored or logged.
 */
export type ReauthProof = ReauthPasswordProof | ReauthSignInProof;

/** The signed-in administrator's password. */
export interface ReauthPasswordProof {
  password: string;
}

/** A fresh platform sign-in: the one-time code the sign-in window handed back, with the page's own PKCE verifier. */
export interface ReauthSignInProof {
  signIn: { code: string; codeVerifier: string };
}

/** Why the re-check refused, each worded by the UI and the backup skills. `reauth_locked` follows 5 failed attempts per user, for 15 minutes; `reauth_unavailable` means the connection has no signed-in administrator: no signed-in user (token-only or command-line clients), or a signed-in user whose role is not admin. */
export type ReauthRefusalCode = "reauth_required" | "reauth_failed" | "reauth_locked" | "reauth_unavailable";

/** Why a backup passphrase was refused when starting a secrets-ticked or protected backup. */
export type PassphraseRefusalCode = "passphrase_required" | "weak_passphrase" | "passphrase_too_long";

/** Shortest backup passphrase accepted, in characters; shorter is `weak_passphrase`. The runtime check and the UI both import it. */
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

/** Longest backup passphrase accepted, in characters; longer is `passphrase_too_long`. */
export const MAX_BACKUP_PASSPHRASE_LENGTH = 1024;

/** Why `backup.import.unlock` refused. `too_many_attempts` follows 10 wrong passphrases per import, for 15 minutes. */
export type UnlockRefusalCode =
  | "invalid_request"
  | "passphrase_required"
  | "wrong_passphrase"
  | "too_many_attempts"
  | "not_encrypted"
  | "no_part"
  | "integrity"
  | "unsupported";

/** A selection that never needs every id on the client: all within scope minus exclusions, or an explicit list. */
export type SelectionMode<T = string> = { mode: "all"; except: T[] } | { mode: "some"; ids: T[] };

/** A page of a cursor-paged list. */
export interface Page<T> {
  /** Items on this page. */
  items: T[];
  /** Cursor for the next page, null at the end. */
  nextCursor: string | null;
  /** Total matching items, for counts beside "select all". */
  total: number;
}

/** Cursor paging parameters every paged RPC takes. */
export interface PageRequest {
  /** Cursor from the previous page. */
  cursor?: string;
  /** Page size; the server caps it. */
  limit?: number;
}

/** `backup.export.start`, changed: takes the `instance` scope, a passphrase when encrypting, and the password check for secrets. */
export interface ExportStartRequest {
  /** What to export. */
  selection: SelectionV7;
  /** Scope. */
  scope: ExportScopeV7;
  /** Include flags. */
  flags: ExportFlags;
  /** Mandatory when `flags.includeSecrets`; optional otherwise; held in memory for this export only. */
  passphrase?: string;
  /** Required when `flags.includeSecrets` or the scope is `instance`. */
  reauth?: ReauthProof;
  /** Ids to leave out of a selection key whose value is `"all"`, resolved within the scope on the server (server-side select all). */
  exclude?: Partial<Record<keyof SelectionV7, string[]>>;
}

/** `backup.export.start` response. */
export interface ExportStartResponse {
  /** New export id, or the full backup already building that this start is a retry of. */
  exportId: string;
  /** How the set will be prepared; null when the reply came before the backup was sized (`backup.export.status` then carries it, or the reason it failed). */
  mode: PreparedSetMode | null;
}

/** `backup.export.estimate` request. */
export interface ExportEstimateRequest {
  /** Scope. */
  scope: ExportScopeV7;
  /** Selection; defaults to everything in scope. */
  selection?: SelectionV7;
  /** Include flags. */
  flags: ExportFlags;
  /**
   * Asked again on purpose (the Backup tab's Measure again): a measuring that
   * failed is tried once more. Without it a failure is answered for a minute,
   * and one stopped at the time limit until someone asks again like this.
   */
  retry?: boolean;
}

/**
 * `backup.export.estimate.release` response. Asked with the request the page
 * estimated (`ExportEstimateRequest`) when the Backup tab closes or asks for
 * another backup: the measuring is let go for this connection and stops unless
 * another page still follows it.
 */
export interface ExportEstimateReleaseResponse {
  /** False when no measuring of that backup was going. */
  released: boolean;
}

/**
 * `backup.export.estimate` response, answered at once: the size once it is
 * measured, or how far the measuring has got. Measuring a large instance takes
 * longer than a request may wait, so the page asks again with the same request
 * until it is `ready`; the measuring runs while the page's connection is open,
 * one at a time, shared by everyone asking for the same backup.
 */
export type ExportEstimateResponse = ExportEstimateReady | ExportEstimateMeasuring;

/** Still measuring: ask again with the same request to follow it. */
export interface ExportEstimateMeasuring {
  /** Discriminator. */
  state: "measuring";
  /** How far it has got. */
  progress: ExportEstimateProgress;
}

/** How far a measuring has got. */
export interface ExportEstimateProgress {
  /** Items sized so far. */
  entitiesDone: number;
  /** Items the backup holds; 0 while they are still being listed. */
  entitiesTotal: number;
  /** Files counted so far. */
  files: number;
  /** Uncompressed bytes counted so far. */
  bytes: number;
}

/** The size of the backup, measured: what the Backup tab says before the button is pressed. */
export interface ExportEstimateReady {
  /** Discriminator. */
  state: "ready";
  /** Entities per type. */
  counts: Partial<Record<EntityTypeV7, number>>;
  /** Uncompressed bytes to pack. */
  bytes: number;
  /** Estimated archive bytes. */
  archiveBytes: number;
  /** Estimated number of parts. */
  partCount: number;
  /** Free bytes where parts are prepared. */
  freeBytes: number;
  /** Mode the export would use. */
  mode: PreparedSetMode;
  /** False when even the rolling window does not fit. */
  fits: boolean;
  /**
   * Network mounts the backup reads but the estimate did not measure (a
   * workspace on a NAS, say), by mount point: the backup is larger by what
   * they hold, so it is planned as a rolling window. Absent when there are none.
   */
  notMeasured?: string[];
}

/**
 * Phases of an export, for the Backup tab's progress line: `preparing` from
 * the moment a start claims it while it is sized and planned, then `packing`.
 */
export type ExportPhase = "preparing" | "packing" | "waitingForDownload" | "finishing" | "done" | "failed";

/** `backup.export.status` response, changed: preparation mode, part states and links, progress. */
export interface ExportStatusResponse {
  /** Export id. */
  exportId: string;
  /** Existing export status. */
  status: ExportStatus;
  /** Preparation mode. */
  mode: PreparedSetMode;
  /** Current phase. */
  phase: ExportPhase;
  /** Entities packed so far and in total. */
  progress: { entitiesDone: number; entitiesTotal: number };
  /** How far the sizing has got while the phase is `preparing`; null otherwise, or while it is not known. */
  measuring?: ExportEstimateProgress | null;
  /** Every part known so far. */
  parts: PreparedPartStatus[];
  /** Link to the prepared-set manifest once the set is complete, else null. */
  manifestUrl: string | null;
  /** Link to the plain-language note (`formatPreparedSetInfoFileName`) once the set is complete, else null. */
  infoUrl?: string | null;
  /** Link to the whole set as one tar (`formatPreparedSetBundleFileName`) once a whole set is complete with every part still here, else null. */
  bundleUrl?: string | null;
  /** The single file's length in bytes, beside `bundleUrl`. */
  bundleBytes?: number | null;
  /** ISO expiry of the prepared parts. */
  expiresAt: string | null;
  /** What the export deliberately left out, capped at `EXPORT_SKIPPED_LISTED`; `backup.export.notes` pages them all. */
  skipped: Array<{ type: string; id: string; reason: string }>;
  /** How many items the export left out in all. */
  skippedCount: number;
  /** Credential-shaped strings found in the customer's own content and carried anyway, capped at `EXPORT_WARNINGS_LISTED`. */
  warnings: ExportWarning[];
  /** How many warnings there were in all. */
  warningCount: number;
  /** Plain failure reason when failed. */
  error: string | null;
  /** Non-secret Vault item references for minted backup codes on agent/host exports, when present. */
  backupCodes?: {
    unlock?: { itemId: string; title: string };
    move?: { itemId: string; title: string; expiresAt?: string };
  } | null;
}

/** A credential-shaped string the export found in the customer's own content (a workspace file, an upload, a transcript after redaction, a hosted site, an installed plugin or hook) and carried anyway; the system stores under `instance/` fail the export instead. */
export interface ExportWarning {
  /** `tokenShape`: carried as it is, holding text shaped like a credential; `masked`: a database snapshot or row dump of the instance whose values of that shape were masked before it was written. */
  kind: "tokenShape" | "masked";
  /** Path of the entry inside the archive, never a path on the source machine; a vendored package's folder ends in `/`. */
  archivePath: string;
  /** The store it belongs to, for grouping: an instance store's census key (`path:state:canvas`), else the archive's first two folders (`agents/main`). */
  group: string;
}

/** Warnings an export lists at most; `warningCount` says how many there were. */
export const EXPORT_WARNINGS_LISTED = 100;

/** Skipped items `backup.export.status` lists at most; `skippedCount` says how many there were. */
export const EXPORT_SKIPPED_LISTED = 100;

/** `backup.export.notes` request, new: what a finished export recorded about itself, a page at a time. */
export interface ExportNotesRequest extends PageRequest {
  /** Export id. */
  exportId: string;
}

/**
 * One thing a finished export recorded: an item it left out and why, or an
 * entry it carried that looked like a password or key. A skipped note's `type`
 * is an entity type, "file" (a file left out for its name, or a table left
 * out), "secretFiles" or "flaggedFiles" (how many files one store left out for
 * their names, or carried holding text shaped like a credential, for a caller
 * without `operator.admin`, who reads no such path; `id` is the store) or
 * "more" (the last note, when the export counted more than it lists).
 */
export type ExportNote = { kind: "skipped"; type: string; id: string; reason: string } | ExportWarning;

/** `backup.export.notes` response: every skipped item, then the listed warnings; `total` counts both. */
export type ExportNotesResponse = Page<ExportNote>;

/** `backup.export.candidates` request, now paged and searchable. */
export interface ExportCandidatesRequest extends PageRequest {
  /** Entity type to list. */
  type: EntityType;
  /** Scope. */
  scope: ExportScope;
  /** Search text. */
  query?: string;
}

/** One candidate row. */
export interface ExportCandidate {
  /** Entity id. */
  id: string;
  /** Display name. */
  name: string;
}

/** `backup.export.candidates` response. */
export type ExportCandidatesResponse = Page<ExportCandidate>;

/** `backup.export.counts` request, new: every count for a scope in one call. */
export interface ExportCountsRequest {
  /** Scope. */
  scope: ExportScopeV7;
}

/** `backup.export.counts` response. */
export interface ExportCountsResponse {
  /** Entities per type in scope. */
  counts: Partial<Record<EntityType, number>>;
}

/** Which exports `backup.export.list` returns. */
export type ExportListKind = "full" | "selective" | "all";

/** The "..." section a selective export belongs to, so each section lists its own exports from a paged, server-filtered list. */
export type ExportSection =
  | "projectBundle"
  | "agents"
  | "sharedSkills"
  | "flowsJobs"
  | "workspaces"
  | "memorySpaces"
  | "scheduledTasks"
  | "contacts"
  | "chats"
  | "other";

/**
 * Why a backup of the list failed, for its row's short reason: a file shaped
 * like a credential in a backup without secrets, a restart while it was
 * prepared, a rolling window whose parts were not taken in time, or anything
 * else. The full message stays in `error`.
 */
export type ExportFailureCode = "credentialShaped" | "interrupted" | "notDownloadedInTime" | "failed";

/** `backup.export.list` request, now cursor-paged and filtered on the server. */
export interface ExportListRequest extends PageRequest {
  /** Kind filter; defaults to all. */
  kind?: ExportListKind;
  /** Section filter, for the "..." sections. */
  section?: ExportSection;
}

/**
 * Something a chosen-items export carries that was not chosen, because a
 * chosen item needs it. `projectHome`: the home Workspace of a project the
 * chosen items belong to, which travels as its record only, empty, because a
 * restored project needs its home (its files travel only when it is ticked).
 * `dependency`: something a chosen item uses (a flow's workspace, a job's
 * agent), carried as it is.
 */
export interface ExportAddition {
  type: EntityTypeV7;
  /** Its name, as the Backups page shows it. */
  name: string;
  why: "projectHome" | "dependency";
  /** The project whose home it is, for `projectHome`. */
  projectName?: string;
}

/** One row of the export list. */
export interface ExportListItem {
  /** Export id. */
  exportId: string;
  /** Full or selective. */
  kind: "full" | "selective";
  /** ISO creation time. */
  createdAt: string;
  /** Existing export status. */
  status: ExportStatus;
  /** True when secrets were ticked. */
  includesSecrets: boolean;
  /** True when the parts are `age` files. */
  encrypted: boolean;
  /** Part count, null while unknown. */
  partCount: number | null;
  /** Total bytes, null while unknown. */
  totalBytes: number | null;
  /** The section a selective export belongs to; null for a full backup. */
  section: ExportSection | null;
  /** What was selected, for the row's summary. */
  selection: SelectionV7;
  /** Ids left out of an `"all"` key, so a row can say "All agents but 2". */
  exclude?: NonNullable<ExportStartRequest["exclude"]>;
  /** What the export carries beyond the selection, once packed; absent when nothing. */
  added?: ExportAddition[];
  /** ISO expiry of the prepared parts, null when none or already gone. */
  expiresAt: string | null;
  /** Plain failure message for a failed export; never carries a secret, path or token. */
  error: string | null;
  /** What kind of failure, for a short plain reason in the row; null unless failed. */
  errorCode?: ExportFailureCode | null;
}

/** `backup.export.list` response. */
export type ExportListResponse = Page<ExportListItem>;

/** `backup.audit.list` request, now cursor-paged. */
export interface AuditListRequest extends PageRequest {
  /** Action filter. */
  action?: AuditActionV7;
  /** Target id filter. */
  targetId?: string;
}

/** Audit actions from this round on: the existing ones plus the move, unlock, restart and Go live. */
export type AuditActionV7 =
  | AuditAction
  | "move.issue"
  | "move.claim"
  | "move.revoke"
  | "move.part"
  | "import.unlock"
  | "import.restart"
  | "import.golive";

/** One audit row as listed. */
export interface AuditListItem {
  /** Row id. */
  id: number;
  /** Epoch milliseconds. */
  at: number;
  /** Actor principal id. */
  actor: string;
  /** Action. */
  action: AuditActionV7;
  /** Export, import or move id. */
  targetId: string;
  /** Structured details, never a secret, passphrase, code or token. */
  details: Record<string, unknown> | null;
}

/** `backup.audit.list` response. */
export type AuditListResponse = Page<AuditListItem>;

/** How an import's parts arrive. */
export type ImportSource = "upload" | "pull";

/** Import statuses from this round on: the existing ones plus background preview and the wait for the restart. */
export type ImportStatusV7 = ImportStatus | "previewing" | "awaiting_restart";

/** Phases of an import, for progress on the Restore tab. */
export type ImportPhase =
  | "receiving"
  | "checking"
  | "previewing"
  | "applying"
  | "stagingInstance"
  | "restarting"
  | "reconciling"
  | "done";

/** `backup.import.create` request, changed: the expected size lets the server refuse early. */
export interface ImportCreateRequest {
  /** Sum of the part sizes the client is about to send, when known. */
  expectedBytes?: number;
  /** How the parts arrive. */
  source?: ImportSource;
}

/** `backup.import.create` response. */
export interface ImportCreateResponse {
  /** New import id. */
  importId: string;
  /** Upload target for the chunked upload. */
  uploadTarget: { type: "backup-import"; importId: string };
  /** Free bytes on the staging filesystems, the smaller of the two roots. */
  freeBytes: number;
}

/** Why a preview cannot become a restore, each with a plain message the UI and `backup-restore` skill word. */
export type PreviewBlockerCode =
  | "missing_parts"
  | "foreign_part"
  | "integrity"
  | "passphrase_required"
  | "wrong_passphrase"
  | "too_new"
  | "too_old"
  | "not_fresh"
  | "wont_fit"
  | "check_failed";

/** One preview blocker. */
export interface PreviewBlocker {
  /** Code. */
  code: PreviewBlockerCode;
  /** Missing part numbers, bytes needed and free, or versions, as the code needs. */
  detail: Record<string, unknown> | null;
}

/** Why one item the backup lists cannot be restored: its file is not in the backup, is not the file the backup recorded, is larger than a restore reads, or names a place outside the backup. */
export type PreviewItemProblemCode = "missing_file" | "checksum_mismatch" | "too_large" | "unsafe_path";

/** One item the backup lists that the restore leaves out, and why: the rest of the backup still restores. */
export interface PreviewItemProblem {
  /** Entity type. */
  type: EntityTypeV7;
  /** Source id. */
  id: string;
  /** Display name. */
  name: string;
  /** Why it cannot be restored. */
  problem: PreviewItemProblemCode;
}

/** Preview summary kept on the import and returned by `backup.import.status`; item lists come from `backup.import.items`. */
export interface ImportPreviewSummary {
  /** Archive summary; derived from the entities for schemas before 7. */
  summary: ManifestSummaryV7;
  /** True when the archive carries the `instance` entity. */
  fullRestore: boolean;
  /** The fresh check, present for a full restore. */
  fresh: FreshCheckResult | null;
  /** What stops a restore; empty when it can proceed. */
  blockers: PreviewBlocker[];
  /** Entities by preview action. */
  counts: { new: number; collision: number; missingDep: number };
  /** Project mapping proposals, as today. */
  projectMappings: ProjectMappingProposal[];
  /** True for an old archive whose project-linked items need one target project. */
  requiresTargetProject: boolean;
  /** Source projects in the archive's graph, for the mapping rows and the "Create a new project" name. */
  projects: ManifestProject[];
  /** What a full restore brings that runs code or grants access, and how each arrives; empty for a merge. */
  brings: RestoreAccessStore[];
  /** Stores the source held that the census does not name: the backup left them behind; listed so the operator knows. */
  leftBehind: string[];
  /** How many stores the source left behind in all; more than `leftBehind.length` when the list was cut short. */
  leftBehindCount: number;
  /** Items the backup lists that cannot be restored, which the restore leaves out; absent from a preview made before it was recorded. */
  itemProblems?: PreviewItemProblem[];
  /** How many items cannot be restored in all; more than `itemProblems.length` when the list was cut short. */
  itemProblemCount?: number;
  /** This instance's built-in items a full restore replaces with the backup's versions, which the review lists before the operator confirms; null for a merge, and absent from a preview made before it was recorded. */
  replacesBuiltIns?: ReplacedBuiltIns | null;
  /** How many previewed chats belong to each kind (`cron`, `helper`, `user`); absent from previews made before it was recorded. */
  chatKindCounts?: Record<ImportChatKind, number>;
  /** Previewed items whose agent no longer exists (soft `orphan_agent` dependency), counted by kind; absent when none. */
  orphanAgentCounts?: Partial<Record<EntityTypeV7, number>>;
}

/**
 * The built-in items of this instance a full restore replaces with the
 * backup's versions, grouped as the review lists them, each by its name here.
 * Built-in items are the census's boot defaults (`CENSUS_BOOT_DEFAULTS`):
 * every instance boots with them, so a backup of a whole instance carries the
 * source's. Engram's agent, Workspace and memory are never written, so never
 * listed (ruled 2026-10-01).
 */
export interface ReplacedBuiltIns {
  /** Built-in agents whose settings, own Workspace files or both are replaced. */
  agents: string[];
  /** Core Memory Spaces whose content is replaced. */
  memorySpaces: string[];
  /** Contact lists whose contacts are replaced: the Main list. */
  contactLists: string[];
  /** Other built-in Workspaces whose files are replaced: the default Workspace and the Memory Spaces home. */
  workspaces: string[];
}

/** A kind of store a full restore brings that runs code or grants access. */
export type RestoreAccessStoreKind =
  | "plugins"
  | "hooks"
  | "hostedApps"
  | "mcpServers"
  | "execPermissionMode"
  | "apiKeys"
  | "a2aPairings"
  | "secretProviders";

/** One such store, for the preview to list. */
export interface RestoreAccessStore {
  /** Kind. */
  kind: RestoreAccessStoreKind;
  /** How many the archive holds; 1 for the permission mode. */
  count: number;
  /** Up to three names; for `execPermissionMode`, the mode the archive sets. */
  examples: string[];
  /** How it arrives: paused until Go live, live, or not restored (reissued or re-paired after). */
  arrival: "paused" | "live" | "notRestored";
}

/** One part of an import as received. */
export interface ImportPartStatus {
  /** 1-based part number. */
  partNumber: number;
  /** Bytes received. */
  bytesDone: number;
  /** Part size, null while unknown. */
  bytes: number | null;
  /** Receipt state. */
  state: "waiting" | "receiving" | "received" | "verified" | "consumed" | "failed";
}

/** A project that was already here when chosen items were imported into it. Its account pools were left as they are. */
export interface ImportExistingProject {
  /** The project's id here. */
  projectId: string;
  /** Its name here. */
  name: string;
  /** Its default Workspace: its own (`kept`), one this import set because it had none it could use (`set`), or still none. */
  defaultWorkspace: "kept" | "set" | "none";
  /** With `set`: that Workspace's name here. It came with the backup or was already here. */
  defaultWorkspaceName?: string;
}

/** One bounded list of display names for items not restored, with the exact total. */
export interface RestoreItemNameGroup {
  /** Display names, capped for storage and polling. */
  names: string[];
  /** Exact number of items in this group (always >= `names.length`). */
  total: number;
}

/** One item not restored for another reason, with the preview's problem code when it gave one. */
export interface RestoreUnrestoredItem {
  /** Display name (never a raw id). */
  name: string;
  /** Preview problem code, only when the preview recorded one. */
  problem?: PreviewItemProblemCode;
}

/** Bounded list of items not restored for other reasons, with the exact total. */
export interface RestoreUnrestoredGroup {
  /** Items with optional preview problem codes, capped for storage and polling. */
  items: RestoreUnrestoredItem[];
  /** Exact number of items in this group (always >= `items.length`). */
  total: number;
}

/**
 * Every non-instance item a full restore did not restore, split by why, so
 * restored plus the group totals equals the non-instance count in the backup.
 * Present on full restores (even when every group is empty, marking that
 * counts exclude `instance`); absent on merges and older records.
 */
export interface FullRestoreLeftOut {
  /** Engram and/or its workspace kept because every Arc keeps its own. */
  engram: RestoreItemNameGroup;
  /** Backup chats not restored because this Arc already had a chat in their place (`keep` on `chat:*`). */
  collidingChats?: RestoreItemNameGroup;
  /** Other non-Engram items kept as they are here (`keep`), not replaced by the backup's. */
  alreadyHere: RestoreItemNameGroup;
  /** Items skipped because something they need was missing (`missing_dep`). */
  missingDep: RestoreItemNameGroup;
  /** Everything else not restored (preview problems, planner skips, or unwritten appliers). */
  other: RestoreUnrestoredGroup;
}

/**
 * What a full restore that stopped left on an instance that can't take a full restore any more: `items` when nothing
 * but the items came across, `most` when only some of the steps after the restart failed, `unknown` when it was cut
 * short, could not be undone whole, or its outcome was not recorded.
 */
export type StoppedRestoreLeft = "items" | "most" | "unknown";

/** `backup.import.status` response, changed: progress, parts, preview, hold and checklist. */
export interface ImportStatusResponse {
  /** Import id. */
  importId: string;
  /** Status. */
  status: ImportStatusV7;
  /** Phase. */
  phase: ImportPhase;
  /** How the parts arrive. */
  source: ImportSource;
  /** Entities applied against the total during apply. */
  progress: { entitiesDone: number; entitiesTotal: number };
  /** Parts as received. */
  parts: ImportPartStatus[];
  /** Preview summary once previewed. */
  preview: ImportPreviewSummary | null;
  /** Hold record for a full restore. */
  hold: RestoreHold | null;
  /** Finish setting up checklist after a restore. */
  checklist: FinishChecklistItem[];
  /** Plain failure reason. */
  error: string | null;
  /** What the import waits for before it can go on, typed, when that is something the operator must do: `passphrase_required` while an encrypted import's parts still have to be read and this instance holds no passphrase for it (none entered yet, or a restart forgot it). Absent otherwise. */
  errorCode?: ImportStatusErrorCode;
  /** True beside `errorCode: "passphrase_required"` when this import was unlocked before and the instance has since forgotten the passphrase (a restart forgets it), so the Restore tab asks for it again rather than for the first time. Absent otherwise. */
  unlockedBefore?: boolean;
  /** For a pull: the old instance's host, with its port when not the default (`new URL(origin).host` of the pasted code's origin, kept on the pull's row), which the code proves. Absent for an upload. The Restore tab shows this for a pull, never the summary's self-reported `sourceInstanceLabel`. */
  sourceHost?: string;
  /** Once chosen items are imported: the projects already here that they went into, for the result screen. Absent for a full restore and when there are none. */
  existingProjects?: ImportExistingProject[];
  /** Set only while both are certain: this full restore began and stopped, and the fresh check refuses another one here. */
  stoppedRestoreLeft?: StoppedRestoreLeft;
  /** Set when an agent started this full restore, it stopped, and `stoppedRestoreLeft` is absent: that chat can try again, while the page's stricter fresh check counts the chat itself. */
  tryAgainInChat?: true;
  /**
   * Every non-instance item a full restore did not restore, grouped by why
   * (empty groups when every item came in; absent on merges and older records).
   */
  notRestored?: FullRestoreLeftOut;
}

/** What an import waits for from the operator, as `backup.import.status` reports it. */
export type ImportStatusErrorCode = "passphrase_required";

/** `backup.import.preview` request; the preview now runs in the background and lands in `backup.import.status`. */
export interface ImportPreviewRequest {
  /** Import id. */
  importId: string;
}

/** `backup.import.preview` response. */
export interface ImportPreviewResponse {
  /** Always true: progress is on `backup.import.status`. */
  started: true;
}

/** Three-way kind of an archived chat, derived from its session key (`chatKindOf`). */
export type ImportChatKind = "cron" | "helper" | "user";

/** One entity row of the preview, paged. */
export interface ImportItem {
  /** Entity type. */
  type: EntityTypeV7;
  /** Source id. */
  id: string;
  /** Display name. */
  name: string;
  /** Preview action. */
  action: "new" | "collision" | "missing_dep";
  /** Missing dependencies, for `missing_dep`. */
  missing: string[];
  /** Whether it was selected or dependency-added at export. */
  addedBy: "selection" | "dependency" | null;
  /** Why a dependency was added, as the merge review shows today; null for a selected item. */
  dependencyReason: string | null;
  /** For a `chat` row, which kind of chat its session key names (`cron`, `helper`, `user`); absent for other types. */
  chatKind?: ImportChatKind;
}

/** `backup.import.items` request, new: the preview's items, paged and filtered. */
export interface ImportItemsRequest extends PageRequest {
  /** Import id. */
  importId: string;
  /** Filters. */
  filter?: {
    action?: ImportItem["action"];
    type?: EntityTypeV7;
    query?: string;
    excludeChatKinds?: ImportChatKind[];
  };
}

/** `backup.import.items` response. */
export type ImportItemsResponse = Page<ImportItem>;

/** Import resolution from this round on: a default collision rule with exceptions and a selection mode, so nothing scales with a client-side list. The plan stays on the server. */
export type ImportResolutionV7 = Omit<ImportResolution, "perEntity" | "selectedEntityKeys" | "expectedPlan"> & {
  /** Applied to every collision without an exception. */
  defaultCollision: CollisionResolution;
  /** Per-entity exceptions keyed by `<type>:<id>`. */
  collisionExceptions?: Record<string, CollisionResolution>;
  /** Which archive entities to import, as `<type>:<id>` keys. */
  selection: SelectionMode;
};

/** `backup.import.plan` request, changed to the v7 resolution. */
export interface ImportPlanRequest {
  /** Import id. */
  importId: string;
  /** Resolution. */
  resolution: ImportResolutionV7;
}

/** The pools a project that chosen items create will be set to, by their names here. */
export interface ImportCreatedProjectPools {
  /** The project's id in the backup. */
  sourceProjectId: string;
  /** The name it will have here. */
  name: string;
  /** This Arc's pool its chats use unless their agent or they themselves have another; null when that pool is not on this Arc. */
  mainPool: string | null;
  /** The other pools it allows that are on this Arc. */
  alsoAllows: string[];
  /** True when it also allows a pool that is not on this Arc. */
  alsoAllowsMissing: boolean;
}

/** Chats that go to Default Project because their project will not exist here. */
export interface ImportDefaultProjectChats {
  /** Their project's id in the backup; null for those whose project the backup does not name. */
  sourceProjectId: string | null;
  /** Its name in the backup. */
  name: string | null;
  /** How many chats. */
  chats: number;
}

/** What importing chosen items does to who pays, said before it runs. */
export interface ImportAccountPools {
  /** False while this Arc's pools cannot be read; `createdProjects` is then empty. */
  poolsReadable: boolean;
  /** Created projects with something to say about their pools. */
  createdProjects: ImportCreatedProjectPools[];
  /** Created projects, by the name they will have here, whose allowed pools could not be read when they were backed up: until somebody chooses again, only a pool a person picked for a single chat pays. */
  unreadableProjects: string[];
  /** Chats that go to Default Project. */
  defaultProjectChats: ImportDefaultProjectChats[];
  /** True when this Arc has a project besides Default Project to match those chats' projects to. */
  canMatchProjects: boolean;
  /** True when at least one chat is added: an account or pool of its own may not come with it. */
  addsChats: boolean;
}

/** `backup.import.plan` response: the digest apply must present, and the counts to show. */
export interface ImportPlanResponse {
  /** Digest of the server-held plan. */
  planDigest: string;
  /** Operations by kind, plus the membership and Fold source writes the plan makes. */
  counts: {
    create: number;
    overwrite: number;
    keep: number;
    skip: number;
    memberships: number;
    foldSourceConnections: number;
  };
  /** Planner warnings, as the merge review lists them today; a blocking one disables Apply. */
  warnings: ImportWarning[];
  /** Source ids of the projects the apply creates here: every project an item the plan brings or keeps belongs to, when none with its target id exists yet. */
  createdProjects: string[];
  /** What it does to who pays; absent when it changes nothing about that, and for a full restore. */
  accountPools?: ImportAccountPools;
  /** Chats left out by `exceptChatKinds` (including their child chats), counted by kind; absent when none were left out. */
  excludedChatKinds?: Partial<Record<ImportChatKind, number>>;
  /** Present for a version 1 backup, which is imported whole and without a plan, so `counts` counts nothing. */
  wholeBackup?: true;
}

/** `backup.import.apply` request, changed: the plan digest, the password check, and background apply. */
export interface ImportApplyRequest {
  /** Import id. */
  importId: string;
  /** Resolution the plan was built from. */
  resolution: ImportResolutionV7;
  /** Digest from `backup.import.plan`; apply refuses drift. */
  planDigest: string;
  /** Required for every restore. */
  reauth: ReauthProof;
}

/** `backup.import.apply` response: apply runs in the background. */
export interface ImportApplyResponse {
  /** Always true: progress is on `backup.import.status`. */
  started: true;
}

/** `backup.import.unlock` request, new. */
export interface ImportUnlockRequest {
  /** Import id. */
  importId: string;
  /** Passphrase; held in memory for this import only. */
  passphrase: string;
  /** Base64 `age` header to check against before any part has arrived (from the move listing); omitted once a part is staged. */
  ageHeaderBase64?: string;
}

/** `backup.import.unlock` response; a refusal is an error whose code is an `UnlockRefusalCode`. */
export interface ImportUnlockResponse {
  /** Always true on success. */
  unlocked: true;
}

/** `backup.import.golive` request, new. */
export interface ImportGoLiveRequest {
  /** Import id. */
  importId: string;
}

/** `backup.import.golive` response. */
export interface ImportGoLiveResponse {
  /** Exactly what was enabled. */
  enabled: HeldItem[];
  /** Held items Go live could not switch on, each with why; the hold is released all the same. */
  failed: string[];
  /** True when Go live restarts Player One, so held plugins, hooks and hosted apps load and every channel starts. */
  restarting: boolean;
}

// ---------------------------------------------------------------------------
// The move between instances
// ---------------------------------------------------------------------------

/** Prefix of every move code this build mints. */
export const MOVE_CODE_PREFIX = "player-one-move-1." as const;

/**
 * Every prefix a move code is read under: ours, then the one an instance on
 * a build from before the rename mints (operator ruling 45), so a code from an
 * old instance still moves it to a new one. The payload after it is the same.
 */
export const MOVE_CODE_PREFIXES: readonly string[] = [MOVE_CODE_PREFIX, ...LEGACY_MOVE_CODE_PREFIXES];

/** How long a move code may wait to be claimed (ruled 2026-09-30, decision 7). */
export const MOVE_CODE_TTL_MS = 60 * 60 * 1000;

/** Longest code string accepted, well above a real one. */
export const MOVE_CODE_MAX_LENGTH = 2048;

/** Fields a move code carries. Never the passphrase. */
export interface MoveCodeFields {
  /** Public HTTPS origin of the old instance, no path, query, fragment or credentials. */
  origin: string;
  /** The old instance's own transfer peer id. */
  sourcePeerId: string;
  /** Export id of the prepared backup. */
  exportId: string;
  /** 32-byte secret, base64url, keying the request signatures; never sent on the wire. */
  secret: string;
}

/** Why a move code failed to decode. */
export type MoveCodeError =
  | "not_a_move_code"
  | "too_long"
  | "malformed"
  | "insecure_origin"
  | "bad_export_id"
  | "bad_peer_id"
  | "bad_secret";

/** Decode result. */
export type MoveCodeDecodeResult = { ok: true; fields: MoveCodeFields } | { ok: false; error: MoveCodeError };

/** Validates a public origin: HTTPS only, or HTTP on a loopback IP literal when `allowLoopbackHttp` (tests, mirroring the transfer component's option). */
export function isValidMoveOrigin(origin: string, allowLoopbackHttp = false): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    return false;
  }
  if (url.origin !== origin.replace(/\/$/, "")) {
    return false;
  }
  if (url.protocol === "https:") {
    return true;
  }
  return allowLoopbackHttp && url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
}

/** Encodes a move code: `player-one-move-1.` + base64url JSON `{ u, p, e, k }`. Throws on invalid fields. */
export function encodeMoveCode(fields: MoveCodeFields, options: { allowLoopbackHttp?: boolean } = {}): string {
  const checked = validateMoveCodeFields(fields, options.allowLoopbackHttp ?? false);
  if (checked) {
    throw new Error(checked);
  }
  const json = JSON.stringify({ u: fields.origin, p: fields.sourcePeerId, e: fields.exportId, k: fields.secret });
  return `${MOVE_CODE_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

/** Decodes and validates a pasted move code; surrounding whitespace is ignored. */
export function decodeMoveCode(code: string, options: { allowLoopbackHttp?: boolean } = {}): MoveCodeDecodeResult {
  const trimmed = code.trim();
  const prefix = MOVE_CODE_PREFIXES.find((candidate) => trimmed.startsWith(candidate));
  if (!prefix) {
    return { ok: false, error: "not_a_move_code" };
  }
  if (trimmed.length > MOVE_CODE_MAX_LENGTH) {
    return { ok: false, error: "too_long" };
  }
  const body = trimmed.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) {
    return { ok: false, error: "malformed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, error: "malformed" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "malformed" };
  }
  const raw = parsed as Record<string, unknown>;
  if (
    typeof raw.u !== "string" ||
    typeof raw.p !== "string" ||
    typeof raw.e !== "string" ||
    typeof raw.k !== "string"
  ) {
    return { ok: false, error: "malformed" };
  }
  const fields: MoveCodeFields = { origin: raw.u, sourcePeerId: raw.p, exportId: raw.e, secret: raw.k };
  const error = validateMoveCodeFields(fields, options.allowLoopbackHttp ?? false);
  return error ? { ok: false, error } : { ok: true, fields };
}

/** Returns the first problem with a code's fields, or null. */
function validateMoveCodeFields(fields: MoveCodeFields, allowLoopbackHttp: boolean): MoveCodeError | null {
  if (!isValidMoveOrigin(fields.origin, allowLoopbackHttp)) {
    return "insecure_origin";
  }
  if (!EXPORT_ID_RE.test(fields.exportId)) {
    return "bad_export_id";
  }
  if (!fields.sourcePeerId || fields.sourcePeerId.length > 256 || /[\s:]/.test(fields.sourcePeerId)) {
    return "bad_peer_id";
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(fields.secret)) {
    return "bad_secret";
  }
  return null;
}

/** The old instance's name for the peer holding a code: `code:` plus the first 32 hex digits of the secret's SHA-256. */
export function moveSourceSidePeerId(secret: string): string {
  return `code:${createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 32)}`;
}

/** The new instance's name for the old instance, namespaced so it never collides with an A2A peer id. */
export function moveTargetSidePeerId(sourcePeerId: string): string {
  return `move:${sourcePeerId}`;
}

/** `TransferPurpose.kind` of every set the move adapter offers; the shared component's ports dispatch on it. */
export const MOVE_TRANSFER_PURPOSE_KIND = "backup-move" as const;

/** One set per part, plus one for the prepared-set manifest. */
export type MoveSetRef = { exportId: string; part: number } | { exportId: string; part: "manifest" };

/** Builds the transfer purpose of one move set: ref `<exportId>:<part number or "manifest">`. */
export function moveTransferPurpose(ref: MoveSetRef): TransferPurpose {
  if (!EXPORT_ID_RE.test(ref.exportId) || (ref.part !== "manifest" && (!Number.isInteger(ref.part) || ref.part < 1))) {
    throw new Error("invalid_move_ref");
  }
  return { kind: MOVE_TRANSFER_PURPOSE_KIND, ref: `${ref.exportId}:${ref.part}` };
}

/** Reads a move purpose back, or null when it is not one. */
export function parseMoveTransferPurpose(purpose: TransferPurpose): MoveSetRef | null {
  if (purpose.kind !== MOVE_TRANSFER_PURPOSE_KIND) {
    return null;
  }
  const match = /^([0-9a-z]{1,64}):(manifest|\d+)$/i.exec(purpose.ref);
  if (!match) {
    return null;
  }
  if (match[2] === "manifest") {
    return { exportId: match[1], part: "manifest" };
  }
  const part = Number(match[2]);
  return part >= 1 ? { exportId: match[1], part } : null;
}

/** Path prefix of the move adapter's signed listing route on the old instance: `GET <prefix><exportId>`. Its header names join `src/canon/wire-headers.ts`. */
export const MOVE_LISTING_ROUTE_PREFIX = "/__jobs__/backup-move/" as const;

/** What the signed listing route returns; the first call claims the code for the caller. */
export interface MoveListing {
  /** Listing format version. */
  v: 1;
  /** Export id. */
  exportId: string;
  /** Preparation mode. */
  mode: PreparedSetMode;
  /** True once every part has been offered. */
  complete: boolean;
  /** True when the parts are `age` files. */
  encrypted: boolean;
  /** Base64 `age` header of part 1, for unlocking before data moves; null when not encrypted or not yet prepared. */
  ageHeaderBase64: string | null;
  /** Archive summary (counts and sizes only, no names), from the estimate until the manifest exists. */
  summary: ManifestSummaryV7;
  /** Offers made so far, one per part. */
  offers: Array<{ part: number; offer: TransferOffer }>;
  /** The prepared-set manifest's offer, once the set is complete. */
  manifestOffer: TransferOffer | null;
}

/** Why a move or pull cannot proceed; each has a plain message and a fix in the `backup-move` skill. */
export type MoveRefusal =
  | "invalid_code"
  | "expired"
  | "revoked"
  | "already_claimed"
  | "own_code"
  | "unreachable"
  | "no_public_address"
  | "part_too_large"
  | "too_new";

/** `backup.move.issue` request, new (old instance): prepare a backup, or reuse a prepared one, and issue its code. */
export interface MoveIssueRequest {
  /** Existing prepared full backup to move; omitted to prepare a new one. */
  exportId?: string;
  /** Include secrets when preparing a new one. */
  includeSecrets?: boolean;
  /** Mandatory with secrets; entered again on the new instance, never in the code. */
  passphrase?: string;
  /** Required. */
  reauth: ReauthProof;
}

/** `backup.move.issue` response; the code is shown once and never stored in clear. */
export interface MoveIssueResponse {
  /** Export being moved. */
  exportId: string;
  /** The code to paste on the new instance. */
  code: string;
  /** ISO time by which it must be claimed. */
  expiresAt: string;
}

/** `backup.move.revoke` request, new (old instance). */
export interface MoveRevokeRequest {
  /** Export whose code to revoke. */
  exportId: string;
}

/** `backup.move.revoke` response. */
export interface MoveRevokeResponse {
  /** Always true. */
  revoked: true;
}

/** State of a move on the old instance. */
export type MoveSourceState = "preparing" | "waiting" | "sending" | "done" | "expired" | "revoked" | "failed";

/** `backup.move.status` request, new (old instance). */
export interface MoveStatusRequest {
  /** Export being moved. */
  exportId: string;
}

/** `backup.move.status` response. */
export interface MoveStatusResponse {
  /** Export being moved. */
  exportId: string;
  /** State. */
  state: MoveSourceState;
  /** ISO claim deadline. */
  expiresAt: string;
  /** Who claimed it: the new instance's peer id and label, once claimed. */
  claimedBy: { peerId: string; label: string | null } | null;
  /** Parts whose receipts confirmed arrival. */
  partsConfirmed: number;
  /** Total parts, null while preparing in a rolling window. */
  partsTotal: number | null;
  /** Why it stopped, when refused or failed. */
  refusal: MoveRefusal | null;
  /** Each part from the source's view; the prepared-set manifest is not a part and is not listed. */
  parts: MovePartStatus[];
  /** The part a refusal is about, such as the part over the size ceiling; null otherwise. */
  refusalDetail: MoveRefusalDetail | null;
}

/** A part's state from the source's view during a move. */
export type MovePartState = "waiting" | "sending" | "confirmed" | "failed";

/** One part of a move from the source's view. */
export interface MovePartStatus {
  /** 1-based part number. */
  partNumber: number;
  /** Part size, null while not yet prepared. */
  bytes: number | null;
  /** State. */
  state: MovePartState;
}

/** Names the subject of a refusal, so "part too large" can say which part. */
export interface MoveRefusalDetail {
  /** 1-based part number. */
  partNumber: number;
  /** Its size in bytes. */
  bytes: number;
}

/** `backup.move.availability` response, new (read scope): whether Move can be offered at all, before anything is prepared. */
export interface MoveAvailabilityResponse {
  /** True when this instance can serve a move. */
  available: boolean;
  /** Why not, when unavailable. */
  refusal: Extract<MoveRefusal, "no_public_address"> | null;
  /** The transfer component's per-file ceiling, so the UI can state it without restating the number. */
  maxPartBytes: number;
}

/** `backup.pull.start` request, new (new instance): paste the code. */
export interface PullStartRequest {
  /** The pasted code. */
  code: string;
  /** Required: a pull ends in a restore. */
  reauth: ReauthProof;
}

/** `backup.pull.start` response: the pull becomes an import with source `pull`. */
export interface PullStartResponse {
  /** Import the parts land in. */
  importId: string;
  /** The listing's summary, for the fresh, space, version and passphrase checks before data moves. */
  summary: ManifestSummaryV7;
  /** True when the passphrase is needed (`backup.import.unlock`). */
  encrypted: boolean;
  /** Host of the old instance, with its port when not the default (`new URL(origin).host` of the code's origin): the address this instance pulls from, which the code proves. The Pull panel shows this, not the summary's self-reported `sourceInstanceLabel`. */
  sourceHost: string;
}

/** State of a pull on the new instance, before the import's own phases take over. */
export type PullState =
  | "claiming"
  | "awaitingConfirmation"
  | "waitingForParts"
  | "pulling"
  | "pulled"
  | "refused"
  | "failed";

/** `backup.pull.status` request, new (new instance). */
export interface PullStatusRequest {
  /** Import id from `backup.pull.start`. */
  importId: string;
}

/** `backup.pull.status` response. */
export interface PullStatusResponse {
  /** Import id. */
  importId: string;
  /** State. */
  state: PullState;
  /** Parts as received. */
  parts: ImportPartStatus[];
  /** Why it stopped, when refused. */
  refusal: MoveRefusal | null;
  /** The part a refusal is about; null otherwise. */
  refusalDetail: MoveRefusalDetail | null;
}

/** `backup.pull.confirm` request, new (operator.admin): the operator has seen the summary, and the fresh, space, version and passphrase checks passed, so parts may move. Allowed only from `awaitingConfirmation`; a pull is never moved, and never consumes a rolling window's parts, before this. */
export interface PullConfirmRequest {
  /** Import id. */
  importId: string;
}

/** `backup.pull.confirm` response. */
export interface PullConfirmResponse {
  /** Always true on success. */
  confirmed: true;
}

// ---------------------------------------------------------------------------
// The agent tool
// ---------------------------------------------------------------------------

/** One chat in a previewed backup's holdings: title and exact `except` key only, never content or transcript lines. */
export interface BackupStatusImportChat {
  /** Exact `<type>:<id>` key to pass in `import_plan`'s `except` (always `chat:<sessionKey>`). */
  key: string;
  /** Scrubbed chat title (never message content, transcript lines or a Vault item title), or null when untitled. */
  title: string | null;
  /** Chat kind (`user`, `cron`, `helper`). */
  kind: ImportChatKind;
  /** Source project id in the backup, or null when unknown. */
  projectId: string | null;
  /** Scrubbed source project name in the backup, or null when unknown. */
  projectName: string | null;
}

/**
 * What a previewed backup holds, by display name and grouped by type, for an
 * agent to report before planning (names and keys only: never contents,
 * transcript lines, secrets or paths). Paged like `unrestorable`: pass
 * `bringsCursor` with `importId` for the next page of projects, agents, memory
 * spaces and workspaces, and `chatsCursor` (optionally with `chatKind` or
 * `chatProject`) for the next page of chats.
 */
export interface BackupStatusImportBrings {
  /** Backup projects on this page, by name. */
  projects: string[];
  /** Agents on this page, by name. */
  agents: string[];
  /** Memory Spaces on this page, by name. */
  memorySpaces: string[];
  /** Workspaces on this page, by name. */
  workspaces: string[];
  /**
   * Chats in this previewed backup (titles and `chat:<sessionKey>` keys only),
   * paged independently (`chatsCursor` with `importId`) and optionally filtered
   * by `chatKind` or `chatProject`.
   */
  chats: Page<BackupStatusImportChat>;
  /** Opaque cursor for the next page of projects, agents, memory spaces and workspaces when `importId` is set, or null on the last page. */
  nextCursor: string | null;
  /** Total named items across projects, agents, memory spaces and workspaces in this backup. */
  total: number;
  /** Total count per named group across the whole backup. */
  totals: {
    projects: number;
    agents: number;
    memorySpaces: number;
    workspaces: number;
  };
}

/** Output of the read-only `backup_status` agent tool. Never carries a passphrase, move code, download token or secret material; every entry has a same-origin deep link. */
export interface BackupStatusToolOutput {
  /** Recent backups, newest first. */
  backups: Array<{
    /** Export id. */
    exportId: string;
    /** Full or selective. */
    kind: "full" | "selective";
    /** ISO creation time. */
    createdAt: string;
    /** Export status. */
    status: ExportStatus;
    /** Export preparation phase. */
    phase: ExportPhase;
    /** Preparation mode, for full backups. */
    mode: PreparedSetMode | null;
    /** Parts ready and total. */
    parts: { ready: number; total: number | null };
    /** Total or written archive bytes, when known. */
    bytes: number | null;
    /** One-line progress: phase, parts n of m, bytes, and any error. */
    progress: string;
    /** Credential-shaped strings found in the customer's own content and carried anyway (`ExportStatusResponse.warningCount`). */
    warningCount: number;
    /** True when secrets were ticked. */
    includesSecrets: boolean;
    /** Move state, when a code was issued. */
    move: { state: MoveSourceState; expiresAt: string } | null;
    /** Packed entity counts by type, once the export summary is known. */
    counts?: Partial<Record<EntityTypeV7, number>>;
    /** Non-secret agent/host delivery metadata (Vault refs, item titles, written files), when started by an agent or CLI. */
    delivery?: {
      target: "move" | "file";
      state: "pending" | "ready" | "failed";
      unlockCodeRef?: string;
      unlockCodeTitle?: string;
      moveCodeRef?: string;
      moveCodeTitle?: string;
      moveCodeExpiresAt?: string;
      workspaceId?: string;
      folder?: string;
      writtenFiles?: string[];
      error?: string | null;
    };
    /** Deep link, e.g. `/admin/backups`. */
    link: string;
  }>;
  /** Recent imports, newest first. */
  imports: Array<{
    /** Import id. */
    importId: string;
    /** ISO creation time. */
    createdAt: string;
    /** Status. */
    status: ImportStatusV7;
    /** Phase. */
    phase: ImportPhase;
    /** Upload or pull. */
    source: ImportSource;
    /** Parts received and total. */
    parts: { received: number; total: number | null };
    /** Staged or estimated archive bytes, when known. */
    bytes: number | null;
    /** One-line progress: phase, parts n of m, bytes, and any blocker or error in words. */
    progress: string;
    /** True when the backup carries this instance's own settings (the `instance` part): a full backup. */
    fullRestore: boolean;
    /** Blockers from the preview. */
    blockers: PreviewBlocker[];
    /**
     * True for a previewed import whose every blocker stops only the `instance`
     * part (an instance in use, say): a merge of everything else still works,
     * and an agent's import_plan makes one.
     */
    mergeStillPossible: boolean;
    /** Pull state for an import that is a pull, so "waiting for parts" and "claiming" are visible; null for a dropped backup. */
    pullState: PullState | null;
    /** Pull refusal, when a pull stopped. */
    pullRefusal: MoveRefusal | null;
    /** Plain failure reason. */
    error: string | null;
    /** What the import waits for from the operator, typed (`ImportStatusResponse.errorCode`); null when nothing. */
    errorCode: ImportStatusErrorCode | null;
    /** What a stopped full restore left here, while this instance refuses another one (`ImportStatusResponse.stoppedRestoreLeft`); null otherwise. */
    stoppedRestoreLeft: StoppedRestoreLeft | null;
    /**
     * Non-instance items a full restore did not restore, scrubbed and grouped
     * by why; absent when every item came in, on merges or on older records.
     */
    notRestored?: FullRestoreLeftOut;
    /** Items the backup lists that the restore leaves out, each with why: one page (pass `unrestorableCursor` with the `importId` for the next) and how many in all. */
    unrestorable: Page<PreviewItemProblem>;
    /** Chats in this previewed backup counted by kind (`cron`, `helper`, `user`), or null before preview. */
    chatKindCounts: Record<ImportChatKind, number> | null;
    /** Projects, agents, memory spaces, workspaces and chats (titles and `chat:<sessionKey>` keys) in this previewed backup, paged (`bringsCursor` and `chatsCursor` with `importId`, plus optional `chatKind` / `chatProject` filters), or null before preview. */
    brings: BackupStatusImportBrings | null;
    /** Items still held, and when Go live happened. */
    hold: { held: number; releasedAt: string | null } | null;
    /** Finish setting up checklist. */
    checklist: FinishChecklistItem[];
    /** Deep link, `/admin/backups/restore?import=<id>`. */
    link: string;
  }>;
  /** Latest audit rows, each with a same-origin deep link: the import's Restore view for import and move rows about an import, the Audit log otherwise. */
  audit: Array<AuditListItem & { link: string }>;
  /** Present when called with `wait`: how the wait resolved and the watched job's one-line progress. */
  wait?: {
    id: string;
    kind: "export" | "import";
    waitFor: "next" | "done";
    timedOut: boolean;
    progress: string;
  };
}
