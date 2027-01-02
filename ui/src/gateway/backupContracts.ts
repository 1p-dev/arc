// The UI's copy of the backup RPC shapes. The UI cannot import the runtime, so
// every shape the Backups page sends or reads is mirrored here from its owners:
// runtime/src/backup/full-contracts.ts (the full backup round), manifest.ts,
// registry.ts, audit.ts, apply-types.ts, import-types.ts and planner.ts.
//
// runtime/src/backup/full-contracts.ui-parity.test.ts fails when a copy here
// drifts from its owner: member names and optionality, literal unions, and the
// part-name helpers' outputs. Change the owner first, then this file.
//
// Pure: no React, no aliases, no imports, so the parity test can load it.

// ---------------------------------------------------------------------------
// The existing workbench shapes (manifest.ts, registry.ts, audit.ts, ...)
// ---------------------------------------------------------------------------

export type EntityType =
  | "agent"
  | "skill"
  | "projectSkill"
  | "systemNote"
  | "workspace"
  | "job"
  | "flow"
  | "flowProvider"
  | "memorySystem"
  | "scheduledTask"
  | "contactList"
  | "chat"
  | "projects"
  | "instance";

export type ExportScope =
  | { kind: "project"; projectId: string }
  | { kind: "projects"; projectIds: string[] }
  | { kind: "allProjects" }
  | { kind: "global" }
  | { kind: "instance" };

export interface Selection {
  agents?: "all" | string[];
  skills?: "all" | string[];
  projectSkills?: "all" | string[];
  systemNotes?: "all" | string[];
  workspaces?: "all" | string[];
  jobs?: "all" | string[];
  flows?: "all" | string[];
  flowProviders?: "all" | string[];
  memorySystems?: "all" | string[];
  scheduledTasks?: "all" | string[];
  contactLists?: "all" | string[];
  chats?: "all" | string[];
  projects?: "all" | string[];
  instance?: "all";
}

/** Mirrors `SELECTION_KEY_BY_TYPE` in manifest.ts. */
export const SELECTION_KEY_BY_TYPE = {
  agent: "agents",
  skill: "skills",
  projectSkill: "projectSkills",
  systemNote: "systemNotes",
  workspace: "workspaces",
  job: "jobs",
  flow: "flows",
  flowProvider: "flowProviders",
  memorySystem: "memorySystems",
  scheduledTask: "scheduledTasks",
  contactList: "contactLists",
  chat: "chats",
  projects: "projects",
  instance: "instance",
} as const satisfies Record<EntityType, keyof Selection>;

export interface ExportFlags {
  includeDependencies: boolean;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
  includeAgentSkills?: boolean;
  skipOnError?: boolean;
}

export type ExportStatus = "building" | "ready" | "failed" | "expired";

export type ImportStatus =
  | "uploading"
  | "staged"
  | "previewed"
  | "applying"
  | "applied"
  | "failed"
  | "needs_attention"
  | "cancelled";

export type AuditAction =
  | "export.start"
  | "export.ready"
  | "export.failed"
  | "export.download"
  | "export.delete"
  | "export.expired"
  | "import.upload"
  | "import.staged"
  | "import.preview"
  | "import.apply"
  | "import.cancel"
  | "import.needs_attention"
  | "import.failed"
  | "import.unlock";

export type CollisionResolution = "overwrite" | "skip";

export type ProjectAvatar =
  | { kind: "default" }
  | { kind: "initials"; value?: string }
  | { kind: "icon"; value: string }
  | { kind: "image"; value: string };

export type ManifestProject = {
  sourceId: string;
  name: string;
  description: string | null;
  defaultWorkspaceSourceId?: string | null;
  avatar?: ProjectAvatar;
  avatarAsset?: {
    path: string;
    sha256: string;
    bytes: number;
  };
  icon?: string | null;
  isDefault: boolean;
  /** Whether the project was pinned on the source instance; absent only in older backups. */
  isPinned?: boolean;
  /** The parent project's id in the source instance; absent or null for a top-level project. */
  parentSourceId?: string | null;
  /** Optional account pool IDs allowed for this project; absent allows only `defaultPoolId`, or Default Pool without one. */
  allowedPools?: string[];
  /** The project's allowed pools could not be read when it was backed up; one created from it starts the same. */
  allowedPoolsUnreadable?: true;
  /** Optional default account pool ID for this project; absent uses the first of `allowedPools`, or Default Pool with no list. */
  defaultPoolId?: string;
};

export type ProjectMappingProposal = {
  sourceProjectId: string;
  status: "automatic" | "suggested" | "create" | "ambiguous";
  targetProjectId?: string;
  suggestedName?: string;
  candidates?: string[];
};

export interface ImportResolution {
  perEntity: Record<string, CollisionResolution>;
  missingDeps: "abort" | "skip";
  selectedEntityKeys?: string[];
  exceptEntityKeys?: string[];
  exceptChatKinds?: ImportChatKind[];
  projectIdMap?: Record<string, string>;
  projectCreateNames?: Record<string, string>;
  entityIdMap?: Record<string, string>;
  targetProjectId?: string;
  linkExistingToProjects?: string[];
  expectedPlan?: unknown;
}

export type ImportWarning = {
  code:
    | "missing_dependency"
    | "orphan_agent"
    | "unmapped_project"
    | "skipped_dependency"
    | "duplicate_target"
    | "fold_source_missing"
    | "fold_source_ambiguous"
    | "project_home_unlinked"
    | "contact_list_other_id"
    | "flow_provider_other_id"
    | "flow_provider_new_id"
    | "agent_files_replaced"
    | "agent_joins_folder"
    | "agent_joins_replaced"
    | "flow_replaces_other"
    | "agent_memory_taken"
    | "workspace_beside"
    | "agent_shares_folder"
    | "workspace_is_memory"
    | "agent_in_memory"
    | "agent_stays";
  entityKey?: string;
  dependencyKey?: string;
  sourceProjectId?: string;
  targetId?: string;
  foldProjectId?: string;
  foldProjectSlug?: string;
  sourceName?: string;
  candidateSourceIds?: string[];
  candidateProjects?: Array<{ id: string; name: string }>;
  /** No flow the warning is about was ever built. */
  neverBuilt?: true;
  /** Different flows here whose folder the backup's flow is written to. */
  replacedFlows?: string[];
  /** The agent and the Memory Space here that the warning is about. */
  agentName?: string;
  memoryName?: string;
  blocking: boolean;
};

// ---------------------------------------------------------------------------
// Schema 7 (full-contracts.ts)
// ---------------------------------------------------------------------------

export type InstanceExportScope = Extract<ExportScope, { kind: "instance" }>;

export type ExportScopeV7 = ExportScope;

export const INSTANCE_ENTITY_TYPE = "instance" as const;

export const INSTANCE_SELECTION_KEY = "instance" as const;

export type EntityTypeV7 = EntityType;

export type SelectionV7 = Selection;

export interface ManifestSummaryV7 {
  sourceRuntimeVersion: string;
  sourceInstanceLabel: string | null;
  counts: Partial<Record<EntityTypeV7, number>>;
  restoredBytes: number;
  hasInstanceEntity: boolean;
  includesSecrets: boolean;
  encrypted: boolean;
}

// ---------------------------------------------------------------------------
// Parts and the prepared set
// ---------------------------------------------------------------------------

export const PART_HEADER_ENTRY = "part.json" as const;

export interface PartHeader {
  v: 1;
  schemaVersion: 7;
  exportId: string;
  partNumber: number;
  createdAt: string;
}

export const AGE_FILE_MAGIC = "age-encryption.org/v1" as const;

export type PreparedSetMode = "wholeSet" | "rollingWindow";

export const ROLLING_WINDOW_PARTS = 2 as const;

const EXPORT_ID_RE = /^[0-9a-z]{1,64}$/i;

export interface PartFileName {
  exportId: string;
  partNumber: number;
  encrypted: boolean;
}

export function formatPartFileName(exportId: string, partNumber: number, encrypted: boolean): string {
  if (!EXPORT_ID_RE.test(exportId) || !Number.isInteger(partNumber) || partNumber < 1) {
    throw new Error("invalid_part_name");
  }
  return `export-${exportId}-part-${String(partNumber).padStart(3, "0")}.zip${encrypted ? ".age" : ""}`;
}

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

export function formatPreparedSetManifestFileName(exportId: string, encrypted: boolean): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}.master-manifest.json${encrypted ? ".age" : ""}`;
}

/** The plain-language note beside a set's parts; never encrypted. */
export function formatPreparedSetInfoFileName(exportId: string): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}-info.txt`;
}

/** A finished whole set as one uncompressed tar. */
export function formatPreparedSetBundleFileName(exportId: string): string {
  if (!EXPORT_ID_RE.test(exportId)) {
    throw new Error("invalid_export_id");
  }
  return `export-${exportId}.tar`;
}

/** The note's name inside the single file. */
export const BUNDLE_INFO_ENTRY = "info.txt";

export type PreparedPartState = "preparing" | "ready" | "downloaded" | "moved" | "deleted";

export interface PreparedPartStatus {
  partNumber: number;
  filename: string;
  bytes: number | null;
  sha256: string | null;
  state: PreparedPartState;
  downloadUrl: string | null;
}

// ---------------------------------------------------------------------------
// Fresh check, hold, checklist
// ---------------------------------------------------------------------------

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

export type FreshCheckArea =
  | { kind: "entity"; entityType: EntityTypeV7 }
  | { kind: "store"; censusKey: string; store: FreshCheckStore };

export interface FreshCheckFinding {
  area: FreshCheckArea;
  count: number;
  examples: string[];
}

export type FreshCheckResult =
  | { fresh: true; checkedAt: string }
  | { fresh: false; checkedAt: string; findings: FreshCheckFinding[] };

export type HeldItem =
  | { kind: "channelAccount"; channel: string; accountId: string }
  | { kind: "scheduledTask"; id: string; name?: string }
  | { kind: "flowTrigger"; flowId: string; name?: string; subscriptionIds: string[] }
  | { kind: "webhook"; id: string; name?: string }
  | { kind: "phoneLine"; id: string; name?: string }
  | { kind: "hooks"; flags: Array<"enabled" | "internal.enabled"> }
  | { kind: "hostedApp"; id: string; name?: string }
  | { kind: "installedCode"; store: "plugins" | "hooks"; name: string; workspaceId?: string }
  | { kind: "secretProvider"; name: string }
  | { kind: "a2aGrant"; grantId: string };

export interface RestoreHold {
  importId: string;
  createdAt: string;
  items: HeldItem[];
  releasedAt: string | null;
  failed?: string[];
}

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

export interface FinishChecklistItem {
  kind: FinishChecklistKind;
  label: string;
  link: string | null;
  done: boolean;
  detail: string | null;
}

// ---------------------------------------------------------------------------
// RPC shapes
// ---------------------------------------------------------------------------

/** The re-check: the signed-in administrator's password, or a fresh platform sign-in's one-time code with this page's verifier (#88). */
export type ReauthProof = ReauthPasswordProof | ReauthSignInProof;

export interface ReauthPasswordProof {
  password: string;
}

export interface ReauthSignInProof {
  signIn: { code: string; codeVerifier: string };
}

export type ReauthRefusalCode = "reauth_required" | "reauth_failed" | "reauth_locked" | "reauth_unavailable";

export type PassphraseRefusalCode = "passphrase_required" | "weak_passphrase" | "passphrase_too_long";

export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

export const MAX_BACKUP_PASSPHRASE_LENGTH = 1024;

export type UnlockRefusalCode =
  | "invalid_request"
  | "passphrase_required"
  | "wrong_passphrase"
  | "too_many_attempts"
  | "not_encrypted"
  | "no_part"
  | "integrity"
  | "unsupported";

export type SelectionMode<T = string> = { mode: "all"; except: T[] } | { mode: "some"; ids: T[] };

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}

export interface PageRequest {
  cursor?: string;
  limit?: number;
}

export interface ExportStartRequest {
  selection: SelectionV7;
  scope: ExportScopeV7;
  flags: ExportFlags;
  passphrase?: string;
  reauth?: ReauthProof;
  exclude?: Partial<Record<keyof SelectionV7, string[]>>;
}

export interface ExportStartResponse {
  exportId: string;
  /** Null when the reply came before the backup was sized: the export's status carries it. */
  mode: PreparedSetMode | null;
}

export interface ExportEstimateRequest {
  scope: ExportScopeV7;
  selection?: SelectionV7;
  flags: ExportFlags;
  retry?: boolean;
}

/** `backup.export.estimate.release`, asked with the estimated request when the Backup tab closes or asks for another backup. */
export interface ExportEstimateReleaseResponse {
  released: boolean;
}

/** Answered at once: the size once measured, or how far the measuring has got (ask again to follow it). */
export type ExportEstimateResponse = ExportEstimateReady | ExportEstimateMeasuring;

export interface ExportEstimateMeasuring {
  state: "measuring";
  progress: ExportEstimateProgress;
}

export interface ExportEstimateProgress {
  entitiesDone: number;
  entitiesTotal: number;
  files: number;
  bytes: number;
}

export interface ExportEstimateReady {
  state: "ready";
  counts: Partial<Record<EntityTypeV7, number>>;
  bytes: number;
  archiveBytes: number;
  partCount: number;
  freeBytes: number;
  mode: PreparedSetMode;
  fits: boolean;
  notMeasured?: string[];
}

/** `preparing` from the moment a start claims the export while it is sized and planned, then `packing`. */
export type ExportPhase = "preparing" | "packing" | "waitingForDownload" | "finishing" | "done" | "failed";

export interface ExportStatusResponse {
  exportId: string;
  status: ExportStatus;
  mode: PreparedSetMode;
  phase: ExportPhase;
  progress: { entitiesDone: number; entitiesTotal: number };
  /** How far the sizing has got while the phase is `preparing`. */
  measuring?: ExportEstimateProgress | null;
  parts: PreparedPartStatus[];
  manifestUrl: string | null;
  infoUrl?: string | null;
  bundleUrl?: string | null;
  bundleBytes?: number | null;
  expiresAt: string | null;
  skipped: Array<{ type: string; id: string; reason: string }>;
  skippedCount: number;
  warnings: ExportWarning[];
  warningCount: number;
  error: string | null;
  backupCodes?: {
    unlock?: { itemId: string; title: string };
    move?: { itemId: string; title: string; expiresAt?: string };
  } | null;
}

export interface ExportWarning {
  /** `tokenShape`: carried as it is; `masked`: an instance database whose values of that shape were masked. */
  kind: "tokenShape" | "masked";
  /** A vendored package's folder ends in `/`. */
  archivePath: string;
  /** The store it belongs to, for grouping the list. */
  group: string;
}

export const EXPORT_WARNINGS_LISTED = 100;

export const EXPORT_SKIPPED_LISTED = 100;

export interface ExportNotesRequest extends PageRequest {
  exportId: string;
}

export type ExportNote = { kind: "skipped"; type: string; id: string; reason: string } | ExportWarning;

export type ExportNotesResponse = Page<ExportNote>;

export interface ExportCandidatesRequest extends PageRequest {
  type: EntityType;
  scope: ExportScope;
  query?: string;
}

export interface ExportCandidate {
  id: string;
  name: string;
}

export type ExportCandidatesResponse = Page<ExportCandidate>;

export interface ExportCountsRequest {
  scope: ExportScopeV7;
}

export interface ExportCountsResponse {
  counts: Partial<Record<EntityType, number>>;
}

export type ExportListKind = "full" | "selective" | "all";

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

export interface ExportListRequest extends PageRequest {
  kind?: ExportListKind;
  section?: ExportSection;
}

/** Why a listed backup failed, for its row's short reason. */
export type ExportFailureCode = "credentialShaped" | "interrupted" | "notDownloadedInTime" | "failed";

/** Something a chosen-items export carries that was not chosen, because a chosen item needs it. */
export interface ExportAddition {
  type: EntityTypeV7;
  name: string;
  /** `projectHome`: a project's home Workspace, which travels with anything from that project as its record only (empty). */
  why: "projectHome" | "dependency";
  projectName?: string;
}

export interface ExportListItem {
  exportId: string;
  kind: "full" | "selective";
  createdAt: string;
  status: ExportStatus;
  includesSecrets: boolean;
  encrypted: boolean;
  partCount: number | null;
  totalBytes: number | null;
  section: ExportSection | null;
  selection: SelectionV7;
  exclude?: NonNullable<ExportStartRequest["exclude"]>;
  added?: ExportAddition[];
  expiresAt: string | null;
  error: string | null;
  errorCode?: ExportFailureCode | null;
}

export type ExportListResponse = Page<ExportListItem>;

export interface AuditListRequest extends PageRequest {
  action?: AuditActionV7;
  targetId?: string;
}

export type AuditActionV7 =
  | AuditAction
  | "move.issue"
  | "move.claim"
  | "move.revoke"
  | "move.part"
  | "import.unlock"
  | "import.restart"
  | "import.golive";

export interface AuditListItem {
  id: number;
  at: number;
  actor: string;
  action: AuditActionV7;
  targetId: string;
  details: Record<string, unknown> | null;
}

export type AuditListResponse = Page<AuditListItem>;

export type ImportSource = "upload" | "pull";

export type ImportStatusV7 = ImportStatus | "previewing" | "awaiting_restart";

export type ImportPhase =
  | "receiving"
  | "checking"
  | "previewing"
  | "applying"
  | "stagingInstance"
  | "restarting"
  | "reconciling"
  | "done";

export interface ImportCreateRequest {
  expectedBytes?: number;
  source?: ImportSource;
}

export interface ImportCreateResponse {
  importId: string;
  uploadTarget: { type: "backup-import"; importId: string };
  freeBytes: number;
}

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

export interface PreviewBlocker {
  code: PreviewBlockerCode;
  detail: Record<string, unknown> | null;
}

export type PreviewItemProblemCode = "missing_file" | "checksum_mismatch" | "too_large" | "unsafe_path";

export interface PreviewItemProblem {
  type: EntityTypeV7;
  id: string;
  name: string;
  problem: PreviewItemProblemCode;
}

export interface ImportPreviewSummary {
  summary: ManifestSummaryV7;
  fullRestore: boolean;
  fresh: FreshCheckResult | null;
  blockers: PreviewBlocker[];
  counts: { new: number; collision: number; missingDep: number };
  projectMappings: ProjectMappingProposal[];
  requiresTargetProject: boolean;
  projects: ManifestProject[];
  brings: RestoreAccessStore[];
  leftBehind: string[];
  leftBehindCount: number;
  itemProblems?: PreviewItemProblem[];
  itemProblemCount?: number;
  /** This instance's built-in items a full restore replaces with the backup's; null for a merge. */
  replacesBuiltIns?: ReplacedBuiltIns | null;
  chatKindCounts?: Record<ImportChatKind, number>;
  orphanAgentCounts?: Partial<Record<EntityTypeV7, number>>;
}

/** This instance's built-in items a full restore replaces, by group and by their names here. Never Engram's. */
export interface ReplacedBuiltIns {
  agents: string[];
  memorySpaces: string[];
  contactLists: string[];
  workspaces: string[];
}

export type RestoreAccessStoreKind =
  | "plugins"
  | "hooks"
  | "hostedApps"
  | "mcpServers"
  | "execPermissionMode"
  | "apiKeys"
  | "a2aPairings"
  | "secretProviders";

export interface RestoreAccessStore {
  kind: RestoreAccessStoreKind;
  count: number;
  examples: string[];
  arrival: "paused" | "live" | "notRestored";
}

export interface ImportPartStatus {
  partNumber: number;
  bytesDone: number;
  bytes: number | null;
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

export interface RestoreItemNameGroup {
  names: string[];
  total: number;
}

export interface RestoreUnrestoredItem {
  name: string;
  problem?: PreviewItemProblemCode;
}

export interface RestoreUnrestoredGroup {
  items: RestoreUnrestoredItem[];
  total: number;
}

export interface FullRestoreLeftOut {
  engram: RestoreItemNameGroup;
  collidingChats?: RestoreItemNameGroup;
  alreadyHere: RestoreItemNameGroup;
  missingDep: RestoreItemNameGroup;
  other: RestoreUnrestoredGroup;
}

export interface ImportStatusResponse {
  importId: string;
  status: ImportStatusV7;
  phase: ImportPhase;
  source: ImportSource;
  progress: { entitiesDone: number; entitiesTotal: number };
  parts: ImportPartStatus[];
  preview: ImportPreviewSummary | null;
  hold: RestoreHold | null;
  checklist: FinishChecklistItem[];
  error: string | null;
  /** `passphrase_required` while the instance holds no passphrase for an encrypted import whose parts it still reads (a restart forgets it). */
  errorCode?: ImportStatusErrorCode;
  /** True beside `passphrase_required` when the import was unlocked before and a restart forgot the passphrase: ask for it again, not for the first time. */
  unlockedBefore?: boolean;
  /** For a pull: the old instance's host from the pasted code's origin, which the code proves. Absent for an upload. */
  sourceHost?: string;
  /** Once chosen items are imported: the projects already here that they went into. Absent for a full restore and when there are none. */
  existingProjects?: ImportExistingProject[];
  /** Set only while both are certain: this full restore began and stopped, and the fresh check refuses another one here. */
  stoppedRestoreLeft?: StoppedRestoreLeft;
  /** Set when an agent started this full restore, it stopped, and `stoppedRestoreLeft` is absent: that chat can try again, while the page's stricter fresh check counts the chat itself. */
  tryAgainInChat?: true;
  /** Every non-instance item a full restore did not restore, grouped by why (empty groups when every item came in; absent on merges and older records). */
  notRestored?: FullRestoreLeftOut;
}

/**
 * What it left: `items` when nothing but the items came across, `most` when only some of the steps after the restart
 * failed, `unknown` when it was cut short, could not be undone whole, or its outcome was not recorded.
 */
export type StoppedRestoreLeft = "items" | "most" | "unknown";

export type ImportStatusErrorCode = "passphrase_required";

export interface ImportPreviewRequest {
  importId: string;
}

export interface ImportPreviewResponse {
  started: true;
}

export type ImportChatKind = "cron" | "helper" | "user";

export interface ImportItem {
  type: EntityTypeV7;
  id: string;
  name: string;
  action: "new" | "collision" | "missing_dep";
  missing: string[];
  addedBy: "selection" | "dependency" | null;
  dependencyReason: string | null;
  chatKind?: ImportChatKind;
}

export interface ImportItemsRequest extends PageRequest {
  importId: string;
  filter?: {
    action?: ImportItem["action"];
    type?: EntityTypeV7;
    query?: string;
    excludeChatKinds?: ImportChatKind[];
  };
}

export type ImportItemsResponse = Page<ImportItem>;

export type ImportResolutionV7 = Omit<ImportResolution, "perEntity" | "selectedEntityKeys" | "expectedPlan"> & {
  defaultCollision: CollisionResolution;
  collisionExceptions?: Record<string, CollisionResolution>;
  selection: SelectionMode;
};

export interface ImportPlanRequest {
  importId: string;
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

export interface ImportPlanResponse {
  planDigest: string;
  counts: {
    create: number;
    overwrite: number;
    keep: number;
    skip: number;
    memberships: number;
    foldSourceConnections: number;
  };
  warnings: ImportWarning[];
  createdProjects: string[];
  /** What it does to who pays; absent when it changes nothing about that, and for a full restore. */
  accountPools?: ImportAccountPools;
  excludedChatKinds?: Partial<Record<ImportChatKind, number>>;
  /** Present for a backup in the oldest format, which is imported whole and without a plan, so `counts` counts nothing. */
  wholeBackup?: true;
}

export interface ImportApplyRequest {
  importId: string;
  resolution: ImportResolutionV7;
  planDigest: string;
  reauth: ReauthProof;
}

export interface ImportApplyResponse {
  started: true;
}

export interface ImportUnlockRequest {
  importId: string;
  passphrase: string;
  ageHeaderBase64?: string;
}

export interface ImportUnlockResponse {
  unlocked: true;
}

export interface ImportGoLiveRequest {
  importId: string;
}

export interface ImportGoLiveResponse {
  enabled: HeldItem[];
  failed: string[];
  restarting: boolean;
}

// ---------------------------------------------------------------------------
// The move between instances
// ---------------------------------------------------------------------------

export const MOVE_CODE_PREFIX = "player-one-move-1." as const;

/**
 * Every prefix a pasted code is taken under: ours, then the one an instance on
 * a build from before the rename mints (operator ruling 45). A copy of the
 * runtime's, pinned by its parity test.
 */
export const MOVE_CODE_PREFIXES: readonly string[] = [MOVE_CODE_PREFIX, "easy-move-1."];

export const MOVE_CODE_TTL_MS = 60 * 60 * 1000;

export const MOVE_CODE_MAX_LENGTH = 2048;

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

export interface MoveIssueRequest {
  exportId?: string;
  includeSecrets?: boolean;
  passphrase?: string;
  reauth: ReauthProof;
}

export interface MoveIssueResponse {
  exportId: string;
  code: string;
  expiresAt: string;
}

export interface MoveRevokeRequest {
  exportId: string;
}

export interface MoveRevokeResponse {
  revoked: true;
}

export type MoveSourceState = "preparing" | "waiting" | "sending" | "done" | "expired" | "revoked" | "failed";

export interface MoveStatusRequest {
  exportId: string;
}

export interface MoveStatusResponse {
  exportId: string;
  state: MoveSourceState;
  expiresAt: string;
  claimedBy: { peerId: string; label: string | null } | null;
  partsConfirmed: number;
  partsTotal: number | null;
  refusal: MoveRefusal | null;
  parts: MovePartStatus[];
  refusalDetail: MoveRefusalDetail | null;
}

export type MovePartState = "waiting" | "sending" | "confirmed" | "failed";

export interface MovePartStatus {
  partNumber: number;
  bytes: number | null;
  state: MovePartState;
}

export interface MoveRefusalDetail {
  partNumber: number;
  bytes: number;
}

export interface MoveAvailabilityResponse {
  available: boolean;
  refusal: Extract<MoveRefusal, "no_public_address"> | null;
  maxPartBytes: number;
}

export interface PullStartRequest {
  code: string;
  reauth: ReauthProof;
}

export interface PullStartResponse {
  importId: string;
  summary: ManifestSummaryV7;
  encrypted: boolean;
  /** Host of the old instance from the code's origin, which the code proves; shown instead of the summary's self-reported label. */
  sourceHost: string;
}

export type PullState =
  | "claiming"
  | "awaitingConfirmation"
  | "waitingForParts"
  | "pulling"
  | "pulled"
  | "refused"
  | "failed";

export interface PullStatusRequest {
  importId: string;
}

export interface PullStatusResponse {
  importId: string;
  state: PullState;
  parts: ImportPartStatus[];
  refusal: MoveRefusal | null;
  refusalDetail: MoveRefusalDetail | null;
}

export interface PullConfirmRequest {
  importId: string;
}

export interface PullConfirmResponse {
  confirmed: true;
}
