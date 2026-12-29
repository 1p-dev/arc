// The read-only `backup_status` agent tool (plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md,
// "Agent skills and tools", decision 9). An agent asked "why is my restore stuck?" or "why is my
// Telegram bot silent after the move?" can only answer from state it cannot otherwise see, and a
// deep link to the exact page and import beats a description of where to click.
//
// Read-only by construction: it lists, it never starts, moves, unlocks or releases anything. Its
// output is built field by field from the contracts' shapes, never by spreading a record, so a
// passphrase, a move code, a download token or secret material has no path into it; the free-form
// parts (audit details, blocker detail, checklist text, failure messages) are scrubbed as well.
// The `backup-router`, `backup-move` and `backup-restore` skills teach what every field means.

import type { AnyAgentTool } from "../agents/tools/common.js";
import { errorResult, jsonResult } from "../agents/tools/common.js";
import { chatKindOf } from "../sessions/session-key-utils.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { listAudit } from "./audit.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  type AuditActionV7,
  type AuditListItem,
  type BackupStatusImportBrings,
  type BackupStatusImportChat,
  type BackupStatusToolOutput,
  type EntityTypeV7,
  type ExportListItem,
  type ExportPhase,
  type ExportStatusResponse,
  type FinishChecklistItem,
  type FullRestoreLeftOut,
  type ImportChatKind,
  type ImportStatusResponse,
  type MoveStatusResponse,
  type Page,
  type PreparedSetMode,
  type PreviewBlocker,
  type PreviewItemProblem,
  type PullStatusResponse,
  type RestoreItemNameGroup,
  type RestoreUnrestoredGroup,
  type RestoreUnrestoredItem,
} from "./full-contracts.js";
import type { EntityDiff } from "./import-types.js";
import { readImportApplyCounts } from "./job-notice.js";
import { getMove } from "./move/store.js";
import { isImportChatKind, type BringsChatEntry } from "./paging.js";
import { formatExportProgressLine, formatImportProgressLine, scrubBackupStatusText } from "./progress.js";
import { readerAuditDetails } from "./reader-view.js";
import { isSecretKey, SECRET_SENTINEL } from "./redact.js";
import {
  getExport,
  getImport,
  listExports,
  listImports,
  type ExportAgentDelivery,
  type ExportRecord,
  type ImportRecord,
} from "./registry.js";
import { readRestoreState, type ImportRestoreState } from "./restore-state.js";
import { waitForBackupJob, type BackupWaitMode, type BackupWaitOutcome, type BackupWaitRequest } from "./wait-job.js";

export { scrubBackupStatusText } from "./progress.js";

export const BACKUP_STATUS_TOOL_NAME = "backup_status";

/** The Backup tab, where every backup and move is shown. */
export const BACKUP_TAB_LINK = "/admin/backups";

/** The Backups page's Log tab, for audit rows about no particular import. */
export const AUDIT_LOG_LINK = "/admin/backups/log";

/** The Restore tab showing one import's current state. */
export function restoreImportLink(importId: string): string {
  return `/admin/backups/restore?import=${encodeURIComponent(importId)}`;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const DEFAULT_AUDIT_LIMIT = 10;
const MAX_AUDIT_LIMIT = 50;
const DEFAULT_WAIT_SECONDS = 30;
const MIN_WAIT_SECONDS = 1;
const MAX_WAIT_SECONDS = 120;
/** Items an import cannot restore, listed per call. */
const UNRESTORABLE_PAGE = 50;
/** Named holdings (`brings`) returned per call. */
const BRINGS_PAGE = 50;
/** Maximum characters kept for one display name in `brings`. */
const MAX_BRINGS_NAME = 200;
/** How many diff items to scan between event-loop turn budget checks. */
const DIFF_YIELD_STRIDE = 64;

/** Per-ImportRecord caches so one `backup_status` call parses `restoreJson` and `diffJson` at most once. */
const parsedRestoreStateCache = new WeakMap<ImportRecord, ImportRestoreState>();
const parsedDiffCache = new WeakMap<ImportRecord, EntityDiff[] | null>();

function cachedRestoreState(record: ImportRecord): ImportRestoreState {
  const existing = parsedRestoreStateCache.get(record);
  if (existing) {
    return existing;
  }
  const parsed = readRestoreState(record);
  parsedRestoreStateCache.set(record, parsed);
  return parsed;
}

/** Statuses in which no current preview is ready (a re-preview leaves stale `diffJson` until it settles). */
const PRE_PREVIEW_STATUSES: ReadonlySet<string> = new Set(["uploading", "staged", "previewing"]);

class StatusCursorError extends Error {
  constructor(readonly param: "unrestorableCursor" | "bringsCursor" | "chatsCursor") {
    super(`invalid ${param}`);
    this.name = "StatusCursorError";
  }
}

/** Optional chat paging and filter controls for `brings.chats`. */
export interface BackupStatusBringsChatsOptions {
  cursor?: string;
  kind?: ImportChatKind;
  project?: string;
}

function projectNameKey(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// What the tool reads
// ---------------------------------------------------------------------------

/** One backup as read, in the contracts' shapes. */
export interface BackupStatusBackupSource {
  export: Pick<ExportListItem, "exportId" | "kind" | "createdAt" | "status" | "includesSecrets" | "partCount"> & {
    totalBytes?: number | null;
    error?: string | null;
  };
  /** Preparation mode, when known. */
  mode: PreparedSetMode | null;
  /** Preparation phase, when known. */
  phase?: ExportPhase;
  /** Parts on offer now: on disk, with a working link to download or move. */
  partsReady: number;
  /** Parts written so far (equals partCount when ready, or prepared set partsWritten while building). */
  partsWritten?: number;
  /** Archive bytes written or finished, when known. */
  bytes?: number | null;
  /** Entities packed so far, when known. */
  entitiesDone?: number;
  entitiesTotal?: number;
  /** Credential-shaped strings found in the customer's own content and carried anyway. */
  warningCount: number;
  /** Move state, when one was issued. */
  move: Pick<MoveStatusResponse, "state" | "expiresAt"> | null;
  /** Packed entity counts by type, when the export summary is known. */
  counts?: Partial<Record<EntityTypeV7, number>> | null;
  /** Non-secret agent/host delivery metadata (Vault refs / written files), when present. */
  delivery?: ExportAgentDelivery | null;
}

/** One import as read, in the contracts' shapes. */
export interface BackupStatusImportSource {
  /** ISO creation time. */
  createdAt: string;
  status: Pick<
    ImportStatusResponse,
    | "importId"
    | "status"
    | "phase"
    | "source"
    | "preview"
    | "hold"
    | "checklist"
    | "error"
    | "errorCode"
    | "stoppedRestoreLeft"
    | "notRestored"
  > & {
    progress?: ImportStatusResponse["progress"];
    parts?: ImportStatusResponse["parts"];
  };
  /** Parts received so far. */
  partsReceived?: number;
  /** Total parts expected, when known. */
  partCount?: number | null;
  /** Staged or estimated archive bytes, when known. */
  bytes?: number | null;
  /** Applied/skipped counts for an applied import, when known. */
  applyResult?: { applied: number; skipped: number } | null;
  /** The pull that feeds it, when its parts arrive by code. */
  pull: (Pick<PullStatusResponse, "state" | "refusal"> & { parts?: PullStatusResponse["parts"] }) | null;
  /** One page of the items its preview cannot restore. */
  unrestorable: Page<PreviewItemProblem>;
  /** Chats in the previewed backup counted by kind, or null before preview. */
  chatKindCounts?: Record<ImportChatKind, number> | null;
  /** One page of the backup's named holdings grouped by type, or null before preview. */
  brings?: BackupStatusImportBrings | null;
}

/** Everything one call reads. */
export interface BackupStatusSnapshot {
  backups: BackupStatusBackupSource[];
  imports: BackupStatusImportSource[];
  /** Audit rows, each with the import it is about, if any, for its link. */
  audit: Array<{ row: AuditListItem; importId: string | null }>;
}

/** What one call asks for. */
export interface BackupStatusQuery {
  /** One import to focus on; backups are then left out and the audit is that import's. */
  importId?: string;
  /** One export to focus on; imports are then left out and the audit is that export's. */
  exportId?: string;
  /** Recent backups and imports to return. */
  limit: number;
  /** Audit rows to return. */
  auditLimit: number;
  /** With `importId`: where to continue that import's list of items it cannot restore. */
  unrestorableCursor?: string;
  /** With `importId`: where to continue that import's named holdings list (`brings`). */
  bringsCursor?: string;
  /** With `importId`: where to continue that import's chat holdings list (`brings.chats`). */
  chatsCursor?: string;
  /** Optional filter for `brings.chats`: only list chats of this kind. */
  chatKind?: ImportChatKind;
  /** Optional filter for `brings.chats`: only list chats belonging to this project (by source id or name). */
  chatProject?: string;
  /** Calling agent chat session key (trusted tool context, never tool params) for live read-only fresh recomputation. */
  sessionKey?: string;
  /** Test seam for live freshness reads when recomputing cached `not_fresh` preview blockers. */
  freshSources?: Partial<FreshCheckSources>;
}

/** Reads the snapshot; swapped in tests. May be async: the prepared-set and move status readers are. */
export type BackupStatusReader = (query: BackupStatusQuery) => BackupStatusSnapshot | Promise<BackupStatusSnapshot>;

function iso(epochMs: number | null | undefined): string {
  return typeof epochMs === "number" && Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : "";
}

/**
 * The read paths behind the default reader, each owned by the lane that owns the state and each the
 * one the Backups page reads through; swapped in tests.
 */
export interface BackupStatusReadPaths {
  /**
   * The prepared set's mode, how many parts are on offer and its warnings, or null for an unknown
   * export. Read without any link: an agent never sees one, and its read serves none.
   */
  preparedSetStatus(exportId: string): Promise<
    | (Pick<ExportStatusResponse, "mode" | "warningCount"> & {
        partsOffered: number;
        phase?: ExportPhase;
        partsWritten?: number;
        bytesWritten?: number;
        entitiesDone?: number;
        entitiesTotal?: number;
        counts?: Partial<Record<EntityTypeV7, number>> | null;
      })
    | null
  >;
  /** A move's state on this, the old, instance, or null when no code was issued for the export. */
  moveStatus(exportId: string): Promise<Pick<MoveStatusResponse, "state" | "expiresAt"> | null>;
  /** A pull's state on this, the new, instance, or null when the import is not a pull. */
  pullStatus(
    importId: string,
  ): Promise<(Pick<PullStatusResponse, "state" | "refusal"> & { parts?: PullStatusResponse["parts"] }) | null>;
  /** The import as `backup.import.status` reads it: phase, source, preview, hold and checklist. */
  importStatus(record: ImportRecord): Promise<ImportStatusResponse>;
  /** One page of the items the import's preview cannot restore; throws `InvalidCursorError` for a cursor it never gave. */
  unrestorable(record: ImportRecord, cursor: string | undefined): Promise<Page<PreviewItemProblem>>;
  /** One page of the backup's named holdings (projects, agents, memory spaces, workspaces and chats); throws `InvalidCursorError` or `StatusCursorError` for a bad cursor. */
  brings(
    record: ImportRecord,
    cursor: string | undefined,
    chats?: BackupStatusBringsChatsOptions,
  ): Promise<BackupStatusImportBrings | null>;
}

/** The real read paths. The prepared set loads on first use; the move loads only for an export with a code. */
export const BACKUP_STATUS_READ_PATHS: BackupStatusReadPaths = {
  async preparedSetStatus(exportId) {
    const { preparedSetOverview, preparedSetProgressSnapshot, preparedSetSummary } = await import("./prepared-set.js");
    const overview = await preparedSetOverview(exportId);
    if (!overview) {
      return null;
    }
    const progress = preparedSetProgressSnapshot(exportId);
    const counts = preparedSetSummary(exportId)?.counts ?? null;
    return {
      ...overview,
      ...progress,
      ...(counts ? { counts } : {}),
    };
  },
  async moveStatus(exportId) {
    if (!getMove(exportId)) {
      return null;
    }
    const { readMoveStatus } = await import("./move/readers.js");
    return await readMoveStatus(exportId);
  },
  async pullStatus(importId) {
    const { readPullStatus } = await import("./move/readers.js");
    return await readPullStatus(importId);
  },
  async importStatus(record) {
    const { buildImportStatusResponse } = await import("./restore-state.js");
    return await buildImportStatusResponse(record);
  },
  async unrestorable(record, cursor) {
    const { pageItemProblems } = await import("./paging.js");
    const state = cachedRestoreState(record);
    // An import previewed before every item was kept has the summary's first names only.
    const items = state.itemProblems ?? state.preview?.itemProblems ?? [];
    return pageItemProblems(items, { cursor, limit: UNRESTORABLE_PAGE });
  },
  async brings(record, cursor, chatOptions) {
    const { pageBringsChats, pageBringsItems } = await import("./paging.js");
    const pageNamed = <T>(run: () => T, param: "bringsCursor" | "chatsCursor"): T => {
      try {
        return run();
      } catch (cause) {
        if (cause instanceof Error && cause.name === "InvalidCursorError") {
          throw new StatusCursorError(param);
        }
        throw cause;
      }
    };
    if (PRE_PREVIEW_STATUSES.has(record.status)) {
      if (cursor !== undefined) {
        pageNamed(() => pageBringsItems([], { cursor, limit: BRINGS_PAGE }), "bringsCursor");
      }
      if (chatOptions?.cursor !== undefined) {
        pageNamed(() => pageBringsChats([], { cursor: chatOptions.cursor, limit: BRINGS_PAGE }), "chatsCursor");
      }
      return null;
    }
    const state = cachedRestoreState(record);
    const diff = parseDiffEntities(record);
    if (!state.preview && !diff) {
      if (cursor !== undefined) {
        pageNamed(() => pageBringsItems([], { cursor, limit: BRINGS_PAGE }), "bringsCursor");
      }
      if (chatOptions?.cursor !== undefined) {
        pageNamed(() => pageBringsChats([], { cursor: chatOptions.cursor, limit: BRINGS_PAGE }), "chatsCursor");
      }
      return null;
    }
    const entries: Array<{ group: "projects" | "agents" | "memorySpaces" | "workspaces"; id: string; name: string }> =
      [];
    const totals = { projects: 0, agents: 0, memorySpaces: 0, workspaces: 0 };
    const projectNameById = new Map<string, string | null>();
    const previewProjects = state.preview?.projects ?? [];
    for (let i = 0; i < previewProjects.length; i += 1) {
      if (i > 0 && i % DIFF_YIELD_STRIDE === 0) {
        await yieldTurnIfDue();
      }
      const project = previewProjects[i];
      const name = scrubBringsName(project.name);
      projectNameById.set(project.sourceId, name);
      if (name === null) {
        continue;
      }
      totals.projects += 1;
      entries.push({ group: "projects", id: project.sourceId, name });
    }
    const groupByType: Record<string, "agents" | "memorySpaces" | "workspaces" | undefined> = {
      agent: "agents",
      memorySystem: "memorySpaces",
      workspace: "workspaces",
    };
    const grouped: Record<"agents" | "memorySpaces" | "workspaces", Array<{ id: string; name: string }>> = {
      agents: [],
      memorySpaces: [],
      workspaces: [],
    };
    const rawChatProject = chatOptions?.project?.trim() || undefined;
    const chatProjectKey = rawChatProject ? projectNameKey(rawChatProject) : null;
    const kindMatchedChats: Array<{
      id: string;
      kind: ImportChatKind;
      hasChatTitle: boolean;
      rawChatTitle: string | null;
      hasProjectId: boolean;
      rawProjectId: string | null;
    }> = [];
    const diffEntities = diff ?? [];
    for (let i = 0; i < diffEntities.length; i += 1) {
      if (i > 0 && i % DIFF_YIELD_STRIDE === 0) {
        await yieldTurnIfDue();
      }
      const entity = diffEntities[i];
      if (entity.type === "chat") {
        const kind = entity.chatKind ?? chatKindOf(entity.id);
        if (chatOptions?.kind && kind !== chatOptions.kind) {
          continue;
        }
        const hasChatTitle = Object.hasOwn(entity, "chatTitle") && entity.chatTitle !== undefined;
        const rawChatTitle = typeof entity.chatTitle === "string" ? entity.chatTitle : null;
        const hasProjectId = Object.hasOwn(entity, "projectId") && entity.projectId !== undefined;
        const rawProjectId =
          typeof entity.projectId === "string" && entity.projectId.trim() ? entity.projectId.trim() : null;
        kindMatchedChats.push({
          id: entity.id,
          kind,
          hasChatTitle,
          rawChatTitle,
          hasProjectId,
          rawProjectId,
        });
        continue;
      }
      const group = groupByType[entity.type];
      if (!group) {
        continue;
      }
      const name = scrubBringsName(entity.name);
      if (name === null) {
        continue;
      }
      totals[group] += 1;
      grouped[group].push({ id: entity.id, name });
    }
    // Pre-#1136 previews lack `chatTitle` / `projectId` on diff rows. Filter
    // strictly on the `projectId` recorded in `diffJson` (failing closed for
    // legacy rows with no `projectId` key) so staged fallback stays strictly
    // page-bounded (<= BRINGS_PAGE files) on every call, including `chatProject`.
    const chatEntries: BringsChatEntry[] = [];
    const candidateByEntry = new WeakMap<BringsChatEntry, (typeof kindMatchedChats)[number]>();
    for (let i = 0; i < kindMatchedChats.length; i += 1) {
      if (i > 0 && i % DIFF_YIELD_STRIDE === 0) {
        await yieldTurnIfDue();
      }
      const chat = kindMatchedChats[i];
      if (rawChatProject && chatProjectKey) {
        const effectiveProjectId = chat.hasProjectId ? chat.rawProjectId : null;
        const projectName = effectiveProjectId ? (projectNameById.get(effectiveProjectId) ?? null) : null;
        const idMatches = effectiveProjectId !== null && effectiveProjectId === rawChatProject;
        const nameMatches = projectName !== null && projectNameKey(projectName) === chatProjectKey;
        if (!idMatches && !nameMatches) {
          continue;
        }
      }
      // Defer title/project scrubbing and staged chat.json fallback until after
      // paging so per-chat formatting only runs on the <= 50 items shown.
      const entry: BringsChatEntry = {
        key: scrubBackupStatusText(`chat:${chat.id}`),
        title: null,
        kind: chat.kind,
        projectId: null,
        projectName: null,
      };
      candidateByEntry.set(entry, chat);
      chatEntries.push(entry);
    }
    for (const group of ["agents", "memorySpaces", "workspaces"] as const) {
      const groupItems = grouped[group];
      for (let i = 0; i < groupItems.length; i += 1) {
        if (i > 0 && i % DIFF_YIELD_STRIDE === 0) {
          await yieldTurnIfDue();
        }
        const item = groupItems[i];
        entries.push({ group, id: item.id, name: item.name });
      }
    }
    await yieldTurnIfDue();
    const page = pageNamed(() => pageBringsItems(entries, { cursor, limit: BRINGS_PAGE }), "bringsCursor");
    await yieldTurnIfDue();
    const chatsPage = pageNamed(
      () =>
        pageBringsChats(chatEntries, {
          cursor: chatOptions?.cursor,
          limit: BRINGS_PAGE,
          cursorScope: [record.id, chatOptions?.kind ?? null, chatProjectKey],
        }),
      "chatsCursor",
    );
    const pageNeedHydrateIds: string[] = [];
    for (const item of chatsPage.items) {
      const candidate = candidateByEntry.get(item);
      if (!candidate) {
        continue;
      }
      if (!candidate.hasChatTitle || !candidate.hasProjectId) {
        pageNeedHydrateIds.push(candidate.id);
      }
    }
    let pageHydrated: Map<string, { chatTitle: string | null; projectId?: string }> | null = null;
    if (pageNeedHydrateIds.length > 0) {
      const { readStagedChatMetaForImport } = await import("./staged-chat-meta.js");
      pageHydrated = await readStagedChatMetaForImport(record.id, pageNeedHydrateIds);
    }
    for (const item of chatsPage.items) {
      const candidate = candidateByEntry.get(item);
      if (!candidate) {
        continue;
      }
      const staged = pageHydrated?.get(candidate.id);
      // Fail closed: only an explicit title recorded in `diffJson` or read
      // from staged `chat.json` is shown; never fall back to `entity.name`.
      const rawTitle = candidate.hasChatTitle ? candidate.rawChatTitle : (staged?.chatTitle ?? null);
      const effectiveProjectId = candidate.hasProjectId ? candidate.rawProjectId : (staged?.projectId ?? null);
      item.title = typeof rawTitle === "string" ? scrubBringsName(rawTitle) : null;
      item.projectId = effectiveProjectId ? scrubBackupStatusText(effectiveProjectId) : null;
      item.projectName = effectiveProjectId ? (projectNameById.get(effectiveProjectId) ?? null) : null;
    }
    const out: BackupStatusImportBrings = {
      projects: [],
      agents: [],
      memorySpaces: [],
      workspaces: [],
      chats: chatsPage,
      nextCursor: page.nextCursor,
      total: page.total,
      totals,
    };
    for (const entry of page.items) {
      out[entry.group].push(entry.name);
    }
    return out;
  },
};

function parseDiffEntities(record: ImportRecord): EntityDiff[] | null {
  if (parsedDiffCache.has(record)) {
    return parsedDiffCache.get(record) ?? null;
  }
  let result: EntityDiff[] | null = null;
  if (record.diffJson) {
    try {
      const parsed = JSON.parse(record.diffJson) as unknown;
      result = Array.isArray(parsed) ? (parsed as EntityDiff[]) : null;
    } catch {
      result = null;
    }
  }
  parsedDiffCache.set(record, result);
  return result;
}

async function chatKindCountsFromDiff(diff: readonly EntityDiff[]): Promise<Record<ImportChatKind, number>> {
  const counts: Record<ImportChatKind, number> = { cron: 0, helper: 0, user: 0 };
  for (let i = 0; i < diff.length; i += 1) {
    if (i > 0 && i % DIFF_YIELD_STRIDE === 0) {
      await yieldTurnIfDue();
    }
    const entity = diff[i];
    if (entity.type === "chat") {
      counts[entity.chatKind ?? chatKindOf(entity.id)] += 1;
    }
  }
  return counts;
}

/** An optional detail: a failure to read it leaves it out rather than hiding every other backup. */
async function optional<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

function derivedExportPhase(status: ExportRecord["status"]): ExportPhase {
  if (status === "failed") {
    return "failed";
  }
  return status === "building" ? "packing" : "done";
}

async function backupSource(record: ExportRecord, paths: BackupStatusReadPaths): Promise<BackupStatusBackupSource> {
  const [prepared, move] = await Promise.all([
    optional(() => paths.preparedSetStatus(record.id)),
    optional(() => paths.moveStatus(record.id)),
  ]);
  return {
    export: {
      exportId: record.id,
      kind: record.scope.kind === "instance" ? "full" : "selective",
      createdAt: iso(record.createdAt),
      status: record.status,
      includesSecrets: record.flags.includeSecrets, // secret-scan-ok: a flag, not a credential
      partCount: record.partCount,
      totalBytes: record.totalBytes,
      error: record.error,
    },
    mode: prepared?.mode ?? null,
    phase: prepared?.phase ?? derivedExportPhase(record.status),
    // A part is on offer while its link works; a part that is still being prepared, was
    // downloaded in a rolling window, or expired has none.
    partsReady: prepared?.partsOffered ?? 0,
    partsWritten: prepared?.partsWritten ?? (record.status === "ready" ? (record.partCount ?? 0) : undefined),
    bytes: record.totalBytes ?? prepared?.bytesWritten ?? null,
    entitiesDone: prepared?.entitiesDone,
    entitiesTotal: prepared?.entitiesTotal,
    warningCount: prepared?.warningCount ?? 0,
    move: move ? { state: move.state, expiresAt: move.expiresAt } : null,
    ...(prepared?.counts ? { counts: prepared.counts } : {}),
    ...(record.agentDelivery ? { delivery: record.agentDelivery } : {}),
  };
}

function sumPartBytes(parts: readonly { bytes?: number | null }[] | undefined): number | null {
  if (!parts || parts.length === 0) {
    return null;
  }
  let total = 0;
  let seen = false;
  for (const part of parts) {
    if (typeof part.bytes === "number" && Number.isFinite(part.bytes) && part.bytes >= 0) {
      total += part.bytes;
      seen = true;
    }
  }
  return seen ? total : null;
}

async function importSource(
  record: ImportRecord,
  paths: BackupStatusReadPaths,
  unrestorableCursor: string | undefined,
  bringsCursor: string | undefined,
  chatsOptions: BackupStatusBringsChatsOptions | undefined,
  sessionKey: string | undefined,
  freshSources: Partial<FreshCheckSources> | undefined,
): Promise<BackupStatusImportSource> {
  const readUnrestorable = async () => {
    try {
      return await paths.unrestorable(record, unrestorableCursor);
    } catch (cause) {
      if (cause instanceof Error && cause.name === "InvalidCursorError") {
        throw new StatusCursorError("unrestorableCursor");
      }
      throw cause;
    }
  };
  const readBrings = async () => {
    try {
      return await paths.brings(record, bringsCursor, chatsOptions);
    } catch (cause) {
      if (cause instanceof StatusCursorError) {
        throw cause;
      }
      if (cause instanceof Error && cause.name === "InvalidCursorError") {
        throw new StatusCursorError("bringsCursor");
      }
      throw cause;
    }
  };
  const [rawStatus, pull, unrestorable, brings] = await Promise.all([
    paths.importStatus(record),
    optional(() => paths.pullStatus(record.id)),
    readUnrestorable(),
    readBrings(),
  ]);
  const restoreState = cachedRestoreState(record);
  // Read-only live fresh recomputation for agent callers: the cached preview's
  // `not_fresh` blocker was computed without agent own-traces for the Backups
  // page, so recompute it strictly in memory with this calling session's own
  // traces and never mutate `restoreJson` or the stored preview.
  let status = rawStatus;
  if (
    sessionKey &&
    rawStatus.status === "previewed" &&
    rawStatus.preview?.blockers?.some((blocker) => blocker.code === "not_fresh")
  ) {
    const { checkFresh, ownTracesFromRestoreState } = await import("./fresh-check.js");
    const liveFresh = await checkFresh(freshSources, undefined, ownTracesFromRestoreState(restoreState, sessionKey));
    const nextBlockers = rawStatus.preview.blockers.flatMap((blocker) => {
      if (blocker.code !== "not_fresh") {
        return [blocker];
      }
      return liveFresh.fresh
        ? []
        : [{ code: "not_fresh" as const, detail: { instanceOnly: true, findings: liveFresh.findings } }];
    });
    status = {
      ...rawStatus,
      preview: {
        ...rawStatus.preview,
        fresh: liveFresh,
        blockers: nextBlockers,
      },
    };
  }
  let chatKindCounts: Record<ImportChatKind, number> | null = null;
  if (!PRE_PREVIEW_STATUSES.has(record.status)) {
    if (status.preview?.chatKindCounts) {
      chatKindCounts = status.preview.chatKindCounts;
    } else {
      const diff = parseDiffEntities(record);
      chatKindCounts = diff ? await chatKindCountsFromDiff(diff) : null;
    }
  }
  const bytes =
    restoreState.bytesReceived ??
    sumPartBytes(pull?.parts) ??
    sumPartBytes(status.parts) ??
    status.preview?.summary?.restoredBytes ??
    null;
  const applyResult = record.status === "applied" ? readImportApplyCounts(record.id, restoreState) : null;
  return {
    createdAt: iso(record.createdAt),
    status,
    partsReceived: record.partsReceived,
    partCount: record.partCount,
    bytes,
    applyResult,
    pull: pull ? { state: pull.state, refusal: pull.refusal, ...(pull.parts ? { parts: pull.parts } : {}) } : null,
    unrestorable,
    chatKindCounts,
    brings,
  };
}

/** A reader over the backup registry, the audit log and the given read paths. */
export function createBackupStatusReader(paths: BackupStatusReadPaths = BACKUP_STATUS_READ_PATHS): BackupStatusReader {
  return async (query) => {
    const exportRecords = query.exportId
      ? [getExport(query.exportId)].filter((record): record is ExportRecord => record !== null)
      : query.importId
        ? []
        : listExports(query.limit);
    const importRecords = query.importId
      ? [getImport(query.importId)].filter((record): record is ImportRecord => record !== null)
      : query.exportId
        ? []
        : listImports(query.limit);
    const auditTargetId = query.importId ?? query.exportId;
    const auditRows = query.auditLimit
      ? listAudit(query.auditLimit, 0, auditTargetId ? { targetId: auditTargetId } : undefined)
      : [];
    const isImport = new Map(importRecords.map((record) => [record.id, true]));
    const aboutImport = (row: { action: string; targetId: string }): boolean => {
      if (row.action.startsWith("import.")) {
        return true;
      }
      // A move row's target is an export on the old instance; on the new one it can be the import.
      if (row.action.startsWith("move.")) {
        if (!isImport.has(row.targetId)) {
          isImport.set(row.targetId, getImport(row.targetId) !== null);
        }
        return isImport.get(row.targetId) === true;
      }
      return false;
    };
    const chatOptions: BackupStatusBringsChatsOptions | undefined =
      (query.importId && query.chatsCursor) || query.chatKind || query.chatProject
        ? {
            ...(query.importId && query.chatsCursor ? { cursor: query.chatsCursor } : {}),
            ...(query.chatKind ? { kind: query.chatKind } : {}),
            ...(query.chatProject ? { project: query.chatProject } : {}),
          }
        : undefined;
    const [backups, imports] = await Promise.all([
      Promise.all(exportRecords.map((record) => backupSource(record, paths))),
      Promise.all(
        importRecords.map((record) =>
          importSource(
            record,
            paths,
            query.importId ? query.unrestorableCursor : undefined,
            query.importId ? query.bringsCursor : undefined,
            chatOptions,
            query.sessionKey,
            query.freshSources,
          ),
        ),
      ),
    ]);
    return {
      backups,
      imports,
      audit: auditRows.map((row) => ({
        row: { ...row, action: row.action as AuditActionV7 },
        importId: aboutImport(row) ? row.targetId : null,
      })),
    };
  };
}

/** Reads the same stores, through the same read paths, as the Backups page. */
export const readBackupStatusSnapshot: BackupStatusReader = createBackupStatusReader();

// ---------------------------------------------------------------------------
// Scrubbing the free-form parts
// ---------------------------------------------------------------------------

/**
 * Keys dropped wherever they appear, beside every key `isSecretKey` names (token, secret, passphrase,
 * password and the rest). A bare `code` stays: blocker and refusal codes live under it, and a move
 * code is caught by its prefix wherever it sits.
 */
const DROPPED_KEYS = new Set(["movecode", "downloadurl", "manifesturl", "ageheaderbase64"]);

const MAX_DEPTH = 4;
const MAX_ITEMS = 20;
const MAX_DETAIL_CHARS = 2000;

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return scrubBackupStatusText(value);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return SECRET_SENTINEL;
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ITEMS).map((item) => scrubValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        isSecretKey(key) || DROPPED_KEYS.has(key.toLowerCase()) ? SECRET_SENTINEL : scrubValue(item, depth + 1);
    }
    return out;
  }
  return null;
}

/** A structured detail blob with secrets dropped, codes and tokens scrubbed, and its size bounded. */
function scrubDetails(details: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!details || typeof details !== "object") {
    return null;
  }
  const scrubbed = scrubValue(details, 0) as Record<string, unknown>;
  if (JSON.stringify(scrubbed).length <= MAX_DETAIL_CHARS) {
    return scrubbed;
  }
  return { truncated: true, keys: Object.keys(scrubbed).slice(0, MAX_ITEMS) };
}

function scrubNullableText(text: string | null | undefined): string | null {
  return typeof text === "string" ? scrubBackupStatusText(text) : null;
}

function scrubBringsName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const plain = scrubBackupStatusText(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  if (!plain) {
    return null;
  }
  return plain.length > MAX_BRINGS_NAME ? `${plain.slice(0, MAX_BRINGS_NAME - 1).trimEnd()}…` : plain;
}

function scrubBringsNames(names: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const name of names ?? []) {
    const clean = scrubBringsName(name);
    if (clean !== null) {
      out.push(clean);
    }
  }
  return out;
}

function scrubNameGroup(group: RestoreItemNameGroup | undefined): RestoreItemNameGroup {
  const names = scrubBringsNames(group?.names);
  const rawTotal = typeof group?.total === "number" && Number.isFinite(group.total) ? Math.trunc(group.total) : 0;
  return { names, total: Math.max(rawTotal, names.length) };
}

function scrubUnrestoredGroup(group: RestoreUnrestoredGroup | undefined): RestoreUnrestoredGroup {
  const items: RestoreUnrestoredItem[] = [];
  for (const item of group?.items ?? []) {
    const clean = scrubBringsName(item?.name);
    if (clean !== null) {
      items.push(item.problem ? { name: clean, problem: item.problem } : { name: clean });
    }
  }
  const rawTotal = typeof group?.total === "number" && Number.isFinite(group.total) ? Math.trunc(group.total) : 0;
  return { items, total: Math.max(rawTotal, items.length) };
}

function notRestoredOut(leftOut: FullRestoreLeftOut | undefined): FullRestoreLeftOut | null {
  if (!leftOut || typeof leftOut !== "object") {
    return null;
  }
  const collidingChats = scrubNameGroup(leftOut.collidingChats);
  const out: FullRestoreLeftOut = {
    engram: scrubNameGroup(leftOut.engram),
    collidingChats,
    alreadyHere: scrubNameGroup(leftOut.alreadyHere),
    missingDep: scrubNameGroup(leftOut.missingDep),
    other: scrubUnrestoredGroup(leftOut.other),
  };
  const total =
    out.engram.total + collidingChats.total + out.alreadyHere.total + out.missingDep.total + out.other.total;
  return total > 0 ? out : null;
}

function chatKindCountsOut(
  counts: Partial<Record<ImportChatKind, number>> | null | undefined,
): Record<ImportChatKind, number> | null {
  if (!counts || typeof counts !== "object") {
    return null;
  }
  return {
    cron: typeof counts.cron === "number" && Number.isFinite(counts.cron) ? counts.cron : 0,
    helper: typeof counts.helper === "number" && Number.isFinite(counts.helper) ? counts.helper : 0,
    user: typeof counts.user === "number" && Number.isFinite(counts.user) ? counts.user : 0,
  };
}

function bringsChatOut(item: BackupStatusImportChat | null | undefined): BackupStatusImportChat | null {
  if (!item || typeof item !== "object" || typeof item.key !== "string" || !item.key.trim()) {
    return null;
  }
  const key = scrubBackupStatusText(item.key.trim());
  const kind = isImportChatKind(item.kind) ? item.kind : chatKindOf(key.replace(/^chat:/, ""));
  const projectId =
    typeof item.projectId === "string" && item.projectId.trim() ? scrubBackupStatusText(item.projectId.trim()) : null;
  return {
    key,
    title: scrubBringsName(item.title),
    kind,
    projectId,
    projectName: scrubBringsName(item.projectName),
  };
}

function bringsOut(brings: BackupStatusImportBrings | null | undefined): BackupStatusImportBrings | null {
  if (!brings || typeof brings !== "object") {
    return null;
  }
  const rawChats = brings.chats && typeof brings.chats === "object" ? brings.chats : null;
  return {
    projects: scrubBringsNames(brings.projects),
    agents: scrubBringsNames(brings.agents),
    memorySpaces: scrubBringsNames(brings.memorySpaces),
    workspaces: scrubBringsNames(brings.workspaces),
    chats: {
      items: Array.isArray(rawChats?.items)
        ? rawChats.items.map(bringsChatOut).filter((item): item is BackupStatusImportChat => item !== null)
        : [],
      nextCursor: typeof rawChats?.nextCursor === "string" ? rawChats.nextCursor : null,
      total: typeof rawChats?.total === "number" && Number.isFinite(rawChats.total) ? rawChats.total : 0,
    },
    nextCursor: typeof brings.nextCursor === "string" ? brings.nextCursor : null,
    total: typeof brings.total === "number" && Number.isFinite(brings.total) ? brings.total : 0,
    totals: {
      projects:
        typeof brings.totals?.projects === "number" && Number.isFinite(brings.totals.projects)
          ? brings.totals.projects
          : 0,
      agents:
        typeof brings.totals?.agents === "number" && Number.isFinite(brings.totals.agents) ? brings.totals.agents : 0,
      memorySpaces:
        typeof brings.totals?.memorySpaces === "number" && Number.isFinite(brings.totals.memorySpaces)
          ? brings.totals.memorySpaces
          : 0,
      workspaces:
        typeof brings.totals?.workspaces === "number" && Number.isFinite(brings.totals.workspaces)
          ? brings.totals.workspaces
          : 0,
    },
  };
}

/** Only a same-origin page link survives: never a download link, never another origin. */
function pageLink(link: string | null | undefined): string | null {
  if (typeof link !== "string" || !link.startsWith("/") || link.startsWith("//") || link.includes("/__files__/")) {
    return null;
  }
  return link;
}

// ---------------------------------------------------------------------------
// The output, field by field
// ---------------------------------------------------------------------------

/** A previewed import blocked only on its `instance` part: everything else still merges. */
function mergeStillPossible(status: string, blockers: readonly PreviewBlocker[]): boolean {
  return (
    status === "previewed" &&
    blockers.length > 0 &&
    blockers.every((blocker) => blocker.detail !== null && blocker.detail.instanceOnly === true)
  );
}

function blockerOut(blocker: PreviewBlocker): PreviewBlocker {
  return { code: blocker.code, detail: scrubDetails(blocker.detail) };
}

function checklistOut(item: FinishChecklistItem): FinishChecklistItem {
  return {
    kind: item.kind,
    label: scrubBackupStatusText(item.label),
    link: pageLink(item.link),
    done: item.done === true,
    detail: scrubNullableText(item.detail),
  };
}

function auditOut({ row, importId }: BackupStatusSnapshot["audit"][number]): BackupStatusToolOutput["audit"][number] {
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    targetId: row.targetId,
    // An agent reads what a reader of the Backups page reads: no path of a file that names a credential's.
    details: scrubDetails(readerAuditDetails(row.details)),
    link: importId ? restoreImportLink(importId) : AUDIT_LOG_LINK,
  };
}

/** Projects what was read onto the tool's output, copying only the fields the contract names. */
export function buildBackupStatusOutput(snapshot: BackupStatusSnapshot): BackupStatusToolOutput {
  return {
    backups: snapshot.backups.map(
      ({
        export: item,
        mode,
        phase: rawPhase,
        partsReady,
        partsWritten,
        bytes: rawBytes,
        entitiesDone,
        entitiesTotal,
        warningCount,
        move,
        counts,
        delivery,
      }) => {
        const phase = rawPhase ?? derivedExportPhase(item.status);
        const bytes = rawBytes ?? item.totalBytes ?? null;
        const cleanCounts: Partial<Record<EntityTypeV7, number>> = {};
        if (counts && typeof counts === "object") {
          for (const [type, value] of Object.entries(counts) as Array<[EntityTypeV7, unknown]>) {
            if (typeof value === "number" && Number.isFinite(value) && value > 0) {
              cleanCounts[type] = Math.trunc(value);
            }
          }
        }
        return {
          exportId: item.exportId,
          kind: item.kind,
          createdAt: item.createdAt,
          status: item.status,
          phase,
          mode: item.kind === "full" ? mode : null,
          parts: { ready: partsReady, total: item.partCount },
          bytes,
          progress: formatExportProgressLine({
            status: item.status,
            phase,
            partsReady: partsWritten ?? partsReady,
            partsTotal: item.partCount,
            bytes,
            entitiesDone,
            entitiesTotal,
            error: item.error ?? null,
          }),
          warningCount,
          includesSecrets: item.includesSecrets, // secret-scan-ok: a flag, not a secret
          move: move ? { state: move.state, expiresAt: move.expiresAt } : null,
          ...(Object.keys(cleanCounts).length > 0 ? { counts: cleanCounts } : {}),
          ...(delivery
            ? {
                delivery: {
                  target: delivery.target,
                  state: delivery.state,
                  ...(delivery.unlockCodeRef ? { unlockCodeRef: scrubBackupStatusText(delivery.unlockCodeRef) } : {}),
                  ...(delivery.unlockCodeTitle
                    ? { unlockCodeTitle: scrubBackupStatusText(delivery.unlockCodeTitle) }
                    : {}),
                  ...(delivery.moveCodeRef ? { moveCodeRef: scrubBackupStatusText(delivery.moveCodeRef) } : {}),
                  ...(delivery.moveCodeTitle ? { moveCodeTitle: scrubBackupStatusText(delivery.moveCodeTitle) } : {}),
                  ...(delivery.moveCodeExpiresAt ? { moveCodeExpiresAt: delivery.moveCodeExpiresAt } : {}),
                  ...(delivery.workspaceId ? { workspaceId: delivery.workspaceId } : {}),
                  ...(delivery.folder !== undefined ? { folder: scrubBackupStatusText(delivery.folder) } : {}),
                  ...(delivery.writtenFiles
                    ? { writtenFiles: delivery.writtenFiles.map((file) => scrubBackupStatusText(file)) }
                    : {}),
                  ...(delivery.error ? { error: scrubNullableText(delivery.error) } : {}),
                },
              }
            : {}),
          link: BACKUP_TAB_LINK,
        };
      },
    ),
    imports: snapshot.imports.map(
      ({
        createdAt,
        status,
        partsReceived,
        partCount,
        bytes: rawBytes,
        applyResult,
        pull,
        unrestorable,
        chatKindCounts,
        brings,
      }) => {
        const blockers = (status.preview?.blockers ?? []).map(blockerOut);
        const canMerge = mergeStillPossible(status.status, status.preview?.blockers ?? []);
        const received = partsReceived ?? status.parts?.length ?? 0;
        const total = partCount ?? null;
        const bytes =
          rawBytes ??
          sumPartBytes(pull?.parts) ??
          sumPartBytes(status.parts) ??
          status.preview?.summary?.restoredBytes ??
          null;
        const error = scrubNullableText(status.error);
        const errorCode = error && error.trim().length > 0 ? null : (status.errorCode ?? null);
        const notRestored = notRestoredOut(status.notRestored);
        return {
          importId: status.importId,
          createdAt,
          status: status.status,
          phase: status.phase,
          source: status.source,
          parts: { received, total },
          bytes,
          progress: formatImportProgressLine({
            status: status.status,
            phase: status.phase,
            partsReceived: received,
            partsTotal: total,
            bytes,
            entitiesDone: status.progress?.entitiesDone,
            entitiesTotal: status.progress?.entitiesTotal,
            blockers,
            errorCode,
            pullState: pull?.state ?? null,
            pullRefusal: pull?.refusal ?? null,
            mergeStillPossible: canMerge,
            error,
            appliedCount: applyResult?.applied ?? null,
            skippedCount: applyResult?.skipped ?? null,
          }),
          fullRestore: status.preview?.fullRestore === true,
          blockers,
          mergeStillPossible: canMerge,
          pullState: pull?.state ?? null,
          pullRefusal: pull?.refusal ?? null,
          error,
          errorCode,
          stoppedRestoreLeft: status.stoppedRestoreLeft ?? null,
          ...(notRestored ? { notRestored } : {}),
          // Names and ids come from the archive: scrubbed like any other free text.
          unrestorable: {
            items: unrestorable.items.map((item) => ({
              type: item.type,
              id: scrubBackupStatusText(item.id),
              name: scrubBackupStatusText(item.name),
              problem: item.problem,
            })),
            nextCursor: unrestorable.nextCursor,
            total: unrestorable.total,
          },
          chatKindCounts: chatKindCountsOut(chatKindCounts ?? status.preview?.chatKindCounts ?? null),
          brings: bringsOut(brings),
          hold: status.hold
            ? {
                held: status.hold.releasedAt ? 0 : status.hold.items.length,
                releasedAt: status.hold.releasedAt,
              }
            : null,
          checklist: status.checklist.map(checklistOut),
          link: restoreImportLink(status.importId),
        };
      },
    ),
    audit: snapshot.audit.map(auditOut),
  };
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function parseWaitParam(
  raw: unknown,
): { ok: true; value?: { id: string; waitFor: BackupWaitMode; timeoutMs: number } } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "wait must be an object with id and waitFor ('next' or 'done')." };
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) {
    return { ok: false, message: "wait.id must name an exportId or importId." };
  }
  if (obj.waitFor !== "next" && obj.waitFor !== "done") {
    return { ok: false, message: "wait.waitFor must be 'next' or 'done'." };
  }
  const seconds = boundedNumber(obj.timeoutSeconds, DEFAULT_WAIT_SECONDS, MIN_WAIT_SECONDS, MAX_WAIT_SECONDS);
  return { ok: true, value: { id, waitFor: obj.waitFor, timeoutMs: Math.round(seconds * 1000) } };
}

export const BACKUP_STATUS_TOOL_DESCRIPTION =
  "Read this instance's backups and restores: recent backups (full or selective, state, phase, parts ready, " +
  "bytes, one-line progress, secrets included, a move by code in progress), recent imports (state, phase, parts, " +
  "bytes, one-line progress, what blocks a restore, a pull's state and why it was refused, what it waits for, what " +
  "the backup holds by name in brings — including paged chat titles with their exact chat:<sessionKey> keys for " +
  "import_plan except in brings.chats — and chat counts by kind in chatKindCounts, the items it cannot restore and " +
  "why, items paused until Go live, the Finish setting up checklist) and the latest audit entries. Pass importId " +
  "for one import, unrestorableCursor with it for the next page of items it cannot restore, bringsCursor with it " +
  "for the next page of named holdings, and chatsCursor (optionally with chatKind or chatProject) for the next " +
  "page of chat titles and keys. Pass wait: { id, waitFor: 'next' | 'done', timeoutSeconds } (at most 120 s) to " +
  "wait on a running backup or import without polling. Read-only: it never returns a passphrase, move code, " +
  "download link, transcript line or secret.";

export function createBackupStatusTool(
  options: {
    read?: BackupStatusReader;
    wait?: (request: BackupWaitRequest) => Promise<BackupWaitOutcome | null>;
    /** Calling agent chat session key (trusted tool context, never from params). */
    sessionKey?: string;
    /** Test seam for live freshness recomputation on previewed imports. */
    freshSources?: Partial<FreshCheckSources>;
  } = {},
): AnyAgentTool {
  const read = options.read ?? readBackupStatusSnapshot;
  const waitJob = options.wait ?? waitForBackupJob;
  const sessionKey =
    typeof options.sessionKey === "string" && options.sessionKey.trim() ? options.sessionKey.trim() : undefined;
  return {
    name: BACKUP_STATUS_TOOL_NAME,
    label: "Backup status",
    // Backups hold the whole instance: only a turn the operator is driving reads them.
    ownerOnly: true,
    description: BACKUP_STATUS_TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        importId: {
          type: "string",
          description: "One import to report on in full, with its audit rows. Omit for the recent list.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Recent backups and imports to return. Defaults to ${DEFAULT_LIMIT}.`,
        },
        auditLimit: {
          type: "integer",
          minimum: 0,
          maximum: MAX_AUDIT_LIMIT,
          description: `Latest audit rows to return. Defaults to ${DEFAULT_AUDIT_LIMIT}.`,
        },
        unrestorableCursor: {
          type: "string",
          description:
            "With importId: the unrestorable.nextCursor a previous call gave, for the next page of items the import cannot restore.",
        },
        bringsCursor: {
          type: "string",
          description:
            "With importId: the brings.nextCursor a previous call gave, for the next page of projects, agents, memory spaces and workspaces in the backup.",
        },
        chatsCursor: {
          type: "string",
          description:
            "With importId: the brings.chats.nextCursor a previous call gave, for the next page of chat titles and keys in the backup.",
        },
        chatKind: {
          type: "string",
          enum: ["user", "cron", "helper"],
          description: "Optional filter for brings.chats: only list chats of this kind (user, cron or helper).",
        },
        chatProject: {
          type: "string",
          description:
            "Optional filter for brings.chats: only list chats in this backup project (by source project id or project name from brings.projects).",
        },
        wait: {
          type: "object",
          additionalProperties: false,
          required: ["id", "waitFor"],
          description:
            "Wait on a running backup or import using in-process events (no polling), returning on the next phase change ('next'), when it ends ('done'), or at timeoutSeconds (max 120).",
          properties: {
            id: { type: "string", description: "The exportId or importId to wait on." },
            waitFor: {
              type: "string",
              enum: ["next", "done"],
              description: "Return on the next phase change ('next') or when the job ends ('done').",
            },
            timeoutSeconds: {
              type: "number",
              minimum: MIN_WAIT_SECONDS,
              maximum: MAX_WAIT_SECONDS,
              description: `Maximum seconds to wait before returning the current state (1 to ${MAX_WAIT_SECONDS}; defaults to ${DEFAULT_WAIT_SECONDS}).`,
            },
          },
        },
      },
    },
    async execute(_toolCallId: string, rawParams: unknown) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const importId =
        typeof params.importId === "string" && params.importId.trim() ? params.importId.trim() : undefined;
      const unrestorableCursor =
        typeof params.unrestorableCursor === "string" && params.unrestorableCursor
          ? params.unrestorableCursor
          : undefined;
      const bringsCursor =
        typeof params.bringsCursor === "string" && params.bringsCursor ? params.bringsCursor : undefined;
      const chatsCursor = typeof params.chatsCursor === "string" && params.chatsCursor ? params.chatsCursor : undefined;
      let chatKind: ImportChatKind | undefined;
      if (params.chatKind !== undefined && params.chatKind !== null && params.chatKind !== "") {
        if (!isImportChatKind(params.chatKind)) {
          return errorResult({
            tool: BACKUP_STATUS_TOOL_NAME,
            kind: "unsupported",
            message: 'chatKind must be "user", "cron" or "helper".',
            remedy: 'Pass chatKind as "user", "cron" or "helper", or omit it to list all chat kinds.',
          });
        }
        chatKind = params.chatKind;
      }
      let chatProject: string | undefined;
      if (params.chatProject !== undefined && params.chatProject !== null) {
        if (typeof params.chatProject !== "string") {
          return errorResult({
            tool: BACKUP_STATUS_TOOL_NAME,
            kind: "unsupported",
            message: "chatProject must be a project name or source project id string.",
            remedy: "Pass chatProject as a project name from brings.projects or a source project id, or omit it.",
          });
        }
        chatProject = params.chatProject.trim() || undefined;
      }
      const parsedWait = parseWaitParam(params.wait);
      if (!parsedWait.ok) {
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "unsupported",
          message: parsedWait.message,
          remedy: "Pass wait as { id, waitFor: 'next' | 'done', timeoutSeconds } with timeoutSeconds up to 120.",
        });
      }
      const waitReq = parsedWait.value;
      if (waitReq && importId && importId !== waitReq.id) {
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "unsupported",
          message: "importId and wait.id name different jobs.",
          remedy: "Pass wait.id alone, or pass the same id in both importId and wait.id.",
        });
      }

      let waited: BackupWaitOutcome | null = null;
      if (waitReq) {
        waited = await waitJob(waitReq);
        if (!waited) {
          const { startRefusal } = await import("./full-backup.js");
          const refused = startRefusal(waitReq.id);
          if (refused) {
            const progress = `failed — parts 0 of ?, 0 B; ${scrubBackupStatusText(refused.message)}`;
            return jsonResult({
              backups: [],
              imports: [],
              audit: [],
              wait: {
                id: waitReq.id,
                kind: "export",
                waitFor: waitReq.waitFor,
                timedOut: false,
                progress,
              },
            });
          }
          return errorResult({
            tool: BACKUP_STATUS_TOOL_NAME,
            kind: "missing",
            message: "There is no backup or import with that id on this instance.",
            remedy: "Call backup_status without wait to list the recent backups and imports and their ids.",
          });
        }
      }

      const focusImportId = waited?.kind === "import" ? waitReq?.id : importId;
      const focusExportId = waited?.kind === "export" ? waitReq?.id : undefined;
      const query: BackupStatusQuery = {
        ...(focusImportId ? { importId: focusImportId } : {}),
        ...(focusExportId ? { exportId: focusExportId } : {}),
        limit: boundedInteger(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
        auditLimit: boundedInteger(params.auditLimit, DEFAULT_AUDIT_LIMIT, 0, MAX_AUDIT_LIMIT),
        ...(focusImportId && unrestorableCursor ? { unrestorableCursor } : {}),
        ...(focusImportId && bringsCursor ? { bringsCursor } : {}),
        ...(focusImportId && chatsCursor ? { chatsCursor } : {}),
        ...(chatKind ? { chatKind } : {}),
        ...(chatProject ? { chatProject } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(options.freshSources ? { freshSources: options.freshSources } : {}),
      };
      let snapshot: BackupStatusSnapshot;
      try {
        snapshot = await read(query);
      } catch (cause) {
        if (cause instanceof StatusCursorError || (cause instanceof Error && cause.name === "InvalidCursorError")) {
          const cursorParam = cause instanceof StatusCursorError ? cause.param : "unrestorableCursor";
          return errorResult({
            tool: BACKUP_STATUS_TOOL_NAME,
            kind: "unsupported",
            message: `That ${cursorParam} was not given for this import, or its preview has been run again.`,
            remedy: `Call backup_status with the importId and no ${cursorParam} to start from the first page.`,
          });
        }
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "transient",
          retriable: true,
          message: `Could not read the backup records: ${scrubBackupStatusText(cause instanceof Error ? cause.message : String(cause))}`,
        });
      }
      if (!waited && importId && snapshot.imports.length === 0) {
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "missing",
          message: "There is no import with that id on this instance.",
          remedy: "Call backup_status without importId to list the recent imports and their ids.",
        });
      }
      const output = buildBackupStatusOutput(snapshot);
      if (waitReq && waited) {
        let progress: string;
        if (waited.kind === "import") {
          progress =
            output.imports[0]?.progress ??
            (waited.discarded ? "cancelled — parts 0 of ?, 0 B" : "missing — parts 0 of ?, 0 B");
        } else if (output.backups[0]) {
          progress = output.backups[0].progress;
        } else {
          const { startRefusal } = await import("./full-backup.js");
          const refused = startRefusal(waitReq.id);
          progress = refused
            ? `failed — parts 0 of ?, 0 B; ${scrubBackupStatusText(refused.message)}`
            : "discarded — parts 0 of ?, 0 B";
        }
        output.wait = {
          id: waitReq.id,
          kind: waited.kind,
          waitFor: waitReq.waitFor,
          timedOut: waited.timedOut,
          progress,
        };
      }
      return jsonResult(output);
    },
  };
}
