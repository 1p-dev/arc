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
import { escapeRegExp } from "../utils.js";
import { listAudit } from "./audit.js";
import {
  MOVE_CODE_PREFIXES,
  type AuditActionV7,
  type AuditListItem,
  type BackupStatusToolOutput,
  type ExportListItem,
  type ExportStatusResponse,
  type FinishChecklistItem,
  type ImportStatusResponse,
  type MoveStatusResponse,
  type Page,
  type PreparedSetMode,
  type PreviewBlocker,
  type PreviewItemProblem,
  type PullStatusResponse,
} from "./full-contracts.js";
import { getMove } from "./move/store.js";
import { readerAuditDetails } from "./reader-view.js";
import { isSecretKey, SECRET_SENTINEL } from "./redact.js";
import {
  getImport,
  listExports,
  listImports,
  type ExportAgentDelivery,
  type ExportRecord,
  type ImportRecord,
} from "./registry.js";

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
/** Items an import cannot restore, listed per call. */
const UNRESTORABLE_PAGE = 50;

// ---------------------------------------------------------------------------
// What the tool reads
// ---------------------------------------------------------------------------

/** One backup as read, in the contracts' shapes. */
export interface BackupStatusBackupSource {
  export: Pick<ExportListItem, "exportId" | "kind" | "createdAt" | "status" | "includesSecrets" | "partCount">;
  /** Preparation mode, when known. */
  mode: PreparedSetMode | null;
  /** Parts on offer now: on disk, with a working link to download or move. */
  partsReady: number;
  /** Credential-shaped strings found in the customer's own content and carried anyway. */
  warningCount: number;
  /** The move by code, when one was issued. */
  move: Pick<MoveStatusResponse, "state" | "expiresAt"> | null;
  /** Non-secret agent/host delivery metadata (Vault refs / written files), when present. */
  delivery?: ExportAgentDelivery | null;
}

/** One import as read, in the contracts' shapes. */
export interface BackupStatusImportSource {
  /** ISO creation time. */
  createdAt: string;
  status: Pick<
    ImportStatusResponse,
    "importId" | "status" | "phase" | "source" | "preview" | "hold" | "checklist" | "error" | "errorCode"
  >;
  /** The pull that feeds it, when its parts arrive by code. */
  pull: Pick<PullStatusResponse, "state" | "refusal"> | null;
  /** One page of the items its preview cannot restore. */
  unrestorable: Page<PreviewItemProblem>;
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
  /** Recent backups and imports to return. */
  limit: number;
  /** Audit rows to return. */
  auditLimit: number;
  /** With `importId`: where to continue that import's list of items it cannot restore. */
  unrestorableCursor?: string;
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
  preparedSetStatus(
    exportId: string,
  ): Promise<(Pick<ExportStatusResponse, "mode" | "warningCount"> & { partsOffered: number }) | null>;
  /** A move's state on this, the old, instance, or null when no code was issued for the export. */
  moveStatus(exportId: string): Promise<Pick<MoveStatusResponse, "state" | "expiresAt"> | null>;
  /** A pull's state on this, the new, instance, or null when the import is not a pull. */
  pullStatus(importId: string): Promise<Pick<PullStatusResponse, "state" | "refusal"> | null>;
  /** The import as `backup.import.status` reads it: phase, source, preview, hold and checklist. */
  importStatus(record: ImportRecord): Promise<ImportStatusResponse>;
  /** One page of the items the import's preview cannot restore; throws `InvalidCursorError` for a cursor it never gave. */
  unrestorable(record: ImportRecord, cursor: string | undefined): Promise<Page<PreviewItemProblem>>;
}

/** The real read paths. The prepared set loads on first use; the move loads only for an export with a code. */
export const BACKUP_STATUS_READ_PATHS: BackupStatusReadPaths = {
  async preparedSetStatus(exportId) {
    const { preparedSetOverview } = await import("./prepared-set.js");
    return await preparedSetOverview(exportId);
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
    const [{ readRestoreState }, { pageItemProblems }] = await Promise.all([
      import("./restore-state.js"),
      import("./paging.js"),
    ]);
    const state = readRestoreState(record);
    // An import previewed before every item was kept has the summary's first names only.
    const items = state.itemProblems ?? state.preview?.itemProblems ?? [];
    return pageItemProblems(items, { cursor, limit: UNRESTORABLE_PAGE });
  },
};

/** An optional detail: a failure to read it leaves it out rather than hiding every other backup. */
async function optional<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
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
      includesSecrets: record.flags.includeSecrets, // secret-scan-ok: a flag, not a secret
      partCount: record.partCount,
    },
    mode: prepared?.mode ?? null,
    // A part is on offer while its link works; a part that is still being prepared, was
    // downloaded in a rolling window, or expired has none.
    partsReady: prepared?.partsOffered ?? 0,
    warningCount: prepared?.warningCount ?? 0,
    move: move ? { state: move.state, expiresAt: move.expiresAt } : null,
    ...(record.agentDelivery ? { delivery: record.agentDelivery } : {}),
  };
}

async function importSource(
  record: ImportRecord,
  paths: BackupStatusReadPaths,
  unrestorableCursor: string | undefined,
): Promise<BackupStatusImportSource> {
  const [status, pull, unrestorable] = await Promise.all([
    paths.importStatus(record),
    optional(() => paths.pullStatus(record.id)),
    paths.unrestorable(record, unrestorableCursor),
  ]);
  return {
    createdAt: iso(record.createdAt),
    status,
    pull: pull ? { state: pull.state, refusal: pull.refusal } : null,
    unrestorable,
  };
}

/** A reader over the backup registry, the audit log and the given read paths. */
export function createBackupStatusReader(paths: BackupStatusReadPaths = BACKUP_STATUS_READ_PATHS): BackupStatusReader {
  return async (query) => {
    const importRecords = query.importId
      ? [getImport(query.importId)].filter((record): record is ImportRecord => record !== null)
      : listImports(query.limit);
    const auditRows = query.auditLimit
      ? listAudit(query.auditLimit, 0, query.importId ? { targetId: query.importId } : undefined)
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
    const [backups, imports] = await Promise.all([
      Promise.all((query.importId ? [] : listExports(query.limit)).map((record) => backupSource(record, paths))),
      Promise.all(
        importRecords.map((record) =>
          importSource(record, paths, query.importId ? query.unrestorableCursor : undefined),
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

/** A move code under any prefix it is read under: one from an older instance carries a live secret too. */
const MOVE_CODE_RE = new RegExp(`(?:${MOVE_CODE_PREFIXES.map(escapeRegExp).join("|")})[A-Za-z0-9_-]*`, "g");
const FILE_TOKEN_RE = /\/__files__\/[^\s"'<>]+/g;
const MAX_DEPTH = 4;
const MAX_ITEMS = 20;
const MAX_DETAIL_CHARS = 2000;

/** Replaces a move code or a tokened download path inside free text. */
export function scrubBackupStatusText(text: string): string {
  return text.replace(MOVE_CODE_RE, SECRET_SENTINEL).replace(FILE_TOKEN_RE, `/__files__/${SECRET_SENTINEL}`);
}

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
    backups: snapshot.backups.map(({ export: item, mode, partsReady, warningCount, move, delivery }) => ({
      exportId: item.exportId,
      kind: item.kind,
      createdAt: item.createdAt,
      status: item.status,
      mode: item.kind === "full" ? mode : null,
      parts: { ready: partsReady, total: item.partCount },
      warningCount,
      includesSecrets: item.includesSecrets, // secret-scan-ok: a flag, not a secret
      move: move ? { state: move.state, expiresAt: move.expiresAt } : null,
      ...(delivery
        ? {
            delivery: {
              target: delivery.target,
              state: delivery.state,
              ...(delivery.unlockCodeRef ? { unlockCodeRef: scrubBackupStatusText(delivery.unlockCodeRef) } : {}),
              ...(delivery.unlockCodeTitle ? { unlockCodeTitle: scrubBackupStatusText(delivery.unlockCodeTitle) } : {}),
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
    })),
    imports: snapshot.imports.map(({ createdAt, status, pull, unrestorable }) => ({
      importId: status.importId,
      createdAt,
      status: status.status,
      phase: status.phase,
      source: status.source,
      fullRestore: status.preview?.fullRestore === true,
      blockers: (status.preview?.blockers ?? []).map(blockerOut),
      mergeStillPossible: mergeStillPossible(status.status, status.preview?.blockers ?? []),
      pullState: pull?.state ?? null,
      pullRefusal: pull?.refusal ?? null,
      error: scrubNullableText(status.error),
      errorCode: status.errorCode ?? null,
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
      hold: status.hold
        ? {
            held: status.hold.releasedAt ? 0 : status.hold.items.length,
            releasedAt: status.hold.releasedAt,
          }
        : null,
      checklist: status.checklist.map(checklistOut),
      link: restoreImportLink(status.importId),
    })),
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

export const BACKUP_STATUS_TOOL_DESCRIPTION =
  "Read this instance's backups and restores: recent backups (full or selective, state, parts ready, " +
  "secrets included, a move by code in progress), recent imports (state, phase, what blocks a restore, " +
  "a pull's state and why it was refused, what it waits for, the items it cannot restore and why, items paused until " +
  "Go live, the Finish setting up checklist) and the latest audit entries, each with a link to the exact page. Pass " +
  "importId for one import, and unrestorableCursor with it for the next page of items it cannot restore. Read-only: it never " +
  "returns a passphrase, move code, download link or secret, and starting a backup, moving, restoring " +
  "and Go live stay with the operator on the Backups page. The backup-router skill explains every field.";

export function createBackupStatusTool(options: { read?: BackupStatusReader } = {}): AnyAgentTool {
  const read = options.read ?? readBackupStatusSnapshot;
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
      const query: BackupStatusQuery = {
        ...(importId ? { importId } : {}),
        limit: boundedInteger(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
        auditLimit: boundedInteger(params.auditLimit, DEFAULT_AUDIT_LIMIT, 0, MAX_AUDIT_LIMIT),
        ...(importId && unrestorableCursor ? { unrestorableCursor } : {}),
      };
      let snapshot: BackupStatusSnapshot;
      try {
        snapshot = await read(query);
      } catch (cause) {
        if (cause instanceof Error && cause.name === "InvalidCursorError") {
          return errorResult({
            tool: BACKUP_STATUS_TOOL_NAME,
            kind: "unsupported",
            message: "That unrestorableCursor was not given for this import, or its preview has been run again.",
            remedy: "Call backup_status with the importId and no unrestorableCursor to start from the first page.",
          });
        }
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "transient",
          retriable: true,
          message: `Could not read the backup records: ${scrubBackupStatusText(cause instanceof Error ? cause.message : String(cause))}`,
        });
      }
      if (importId && snapshot.imports.length === 0) {
        return errorResult({
          tool: BACKUP_STATUS_TOOL_NAME,
          kind: "missing",
          message: "There is no import with that id on this instance.",
          remedy: "Call backup_status without importId to list the recent imports and their ids.",
        });
      }
      return jsonResult(buildBackupStatusOutput(snapshot));
    },
  };
}
