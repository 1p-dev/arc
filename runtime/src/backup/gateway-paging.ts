// The paged backup RPCs: export candidates, counts, the export list, what a
// finished export left out or flagged, the preview's items and the audit log.
//
// Registered from `registerBackupGatewayMethods`. Shapes: full-contracts.ts.
// Rules: paging.ts. The packers load on a handler's first call, as they always
// have here, so registration stays synchronous and light.

import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { isPlatformCallerClient, redactBackupExportForPlatformCaller } from "../gateway/platform-caller.js";
import { snapshotProjectGraph } from "../projects/store.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { listAuditPage } from "./audit.js";
import { exportProjectGraphFor } from "./export-project-graph.js";
import type {
  AuditListResponse,
  ExportCandidatesResponse,
  ExportCountsResponse,
  ExportListItem,
  ExportListKind,
  ExportListResponse,
  ExportNotesResponse,
  ExportScopeV7,
  ExportSection,
  ImportChatKind,
  ImportItemsRequest,
  ImportItemsResponse,
} from "./full-contracts.js";
import type { GatewayApi } from "./gateway.js";
import type { EntityDiff } from "./import-types.js";
import { SELECTION_KEY_BY_TYPE, type EntityType, type ExportScope, type Selection } from "./manifest.js";
import {
  InvalidCursorError,
  clampLimit,
  encodeCursor,
  exportSectionOf,
  isExportListKind,
  isExportSection,
  isImportChatKind,
  pageImportItems,
  readCursor,
} from "./paging.js";
import { exportNotesPage, preparedSetEncrypted } from "./prepared-set.js";
import { readerText } from "./reader-view.js";
import { verifySignedInAdminRestoreCaller } from "./reauth.js";
import { getImport, listExportsBefore, type ExportRecord } from "./registry.js";
import { eligibleIdsByEntityType, scopeEligibleIds, validateExportScope, type ExportProjectGraph } from "./scope.js";

/** Rows the export list reads per query while it scans; the table holds hundreds, not millions. */
const EXPORT_SCAN_BATCH = 200;

const SCOPE_REQUIRED = { code: "scope_required", message: "export scope is required" };

function failure(code: string, err: unknown): { code: string; message: string } {
  if (err instanceof InvalidCursorError) {
    return { code: err.code, message: err.message };
  }
  return { code, message: err instanceof Error ? err.message : String(err) };
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function projectIdsOf(graph: ExportProjectGraph): string[] {
  return graph.projects.map((project) => project.sourceId);
}

function selectionKeyOf(type: string): keyof Selection | undefined {
  return Object.hasOwn(SELECTION_KEY_BY_TYPE, type) ? SELECTION_KEY_BY_TYPE[type as EntityType] : undefined;
}

/** Whether an export in this scope may select every item of the type: the scope validator is the one owner of that rule. */
function scopeAllowsType(scope: ExportScope, type: EntityType): boolean {
  try {
    validateExportScope(scope, { [SELECTION_KEY_BY_TYPE[type]]: "all" } as Selection);
    return true;
  } catch {
    return false;
  }
}

/** What a scope lists: its selectable types, its projects and, for a project scope, the graph's eligible ids. */
async function scopeListing(scope: ExportScopeV7): Promise<{
  types: EntityType[];
  projectIds: string[];
  eligible: Partial<Record<EntityType, Set<string>>> | undefined;
}> {
  const { hasPacker } = await import("./pack.js");
  const types = (Object.keys(SELECTION_KEY_BY_TYPE) as EntityType[]).filter((type) => hasPacker(type));
  if (scope.kind === "instance") {
    // A full backup takes every type, member of a project or not, across all projects.
    const projectIds = snapshotProjectGraph({ kind: "allProjects" }).projects.map((project) => project.sourceId);
    return { types, projectIds, eligible: undefined };
  }
  const graph = await exportProjectGraphFor(scope, { scheduledTasks: "all" });
  return {
    types: types.filter((type) => scopeAllowsType(scope, type)),
    projectIds: projectIdsOf(graph),
    eligible: scope.kind === "global" ? undefined : eligibleIdsByEntityType(graph),
  };
}

// ---------------------------------------------------------------------------
// The export list
// ---------------------------------------------------------------------------

function isFullBackup(record: ExportRecord): boolean {
  return record.scope.kind === "instance";
}

function toExportListItem(record: ExportRecord, paths: boolean): ExportListItem {
  return {
    exportId: record.id,
    kind: isFullBackup(record) ? "full" : "selective",
    createdAt: new Date(record.createdAt).toISOString(),
    status: record.status,
    includesSecrets: record.flags.includeSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: preparedSetEncrypted(record.id),
    partCount: record.partCount,
    totalBytes: record.totalBytes,
    section: exportSectionOf(record.selection, record.scope),
    selection: record.selection,
    ...(record.exclude ? { exclude: record.exclude } : {}),
    ...(record.added && record.added.length > 0 ? { added: record.added } : {}),
    expiresAt:
      record.status === "ready" && record.ttlExpiresAt !== null ? new Date(record.ttlExpiresAt).toISOString() : null,
    error:
      record.status === "failed" && record.error !== null ? (paths ? record.error : readerText(record.error)) : null,
    errorCode: record.status === "failed" ? (record.errorCode ?? "failed") : null,
  };
}

/**
 * Newest first, keyset on `(createdAt, id)`, with the kind and section filters
 * applied here rather than in the browser. Every row is scanned so `total` is
 * exact, in batches so no single query materialises the table.
 */
function listExportPage(request: {
  cursor: unknown;
  limit: unknown;
  kind: ExportListKind;
  section: ExportSection | undefined;
  /** An `operator.admin` caller: a failure's error names its file (reader-view.ts). */
  paths: boolean;
}): ExportListResponse {
  const limit = clampLimit(request.limit);
  const after = readCursor(request.cursor, { key: "number", id: "string" });
  const matches = (record: ExportRecord): boolean =>
    (request.kind === "all" || request.kind === (isFullBackup(record) ? "full" : "selective")) &&
    (request.section === undefined || exportSectionOf(record.selection, record.scope) === request.section);
  const page: ExportRecord[] = [];
  let total = 0;
  let more = false;
  let before: { createdAt: number; id: string } | null = null;
  for (;;) {
    const batch = listExportsBefore(before, EXPORT_SCAN_BATCH);
    for (const record of batch) {
      if (!matches(record)) {
        continue;
      }
      total += 1;
      if (after && !(record.createdAt < after.key || (record.createdAt === after.key && record.id < after.id))) {
        continue;
      }
      if (page.length < limit) {
        page.push(record);
      } else {
        more = true;
      }
    }
    const last = batch.at(-1);
    if (batch.length < EXPORT_SCAN_BATCH || !last) {
      break;
    }
    before = { createdAt: last.createdAt, id: last.id };
  }
  const last = page.at(-1);
  return {
    items: page.map((record) => toExportListItem(record, request.paths)),
    nextCursor: more && last ? encodeCursor({ key: last.createdAt, id: last.id }) : null,
    total,
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * True when the requesting connection holds `operator.admin`. A backup's
 * download links are the whole of its parts' protection, so only such a
 * caller is given them; `backup.export.status` itself is a read.
 */
export function holdsAdmin(client: { connect?: { scopes?: unknown } | null } | null | undefined): boolean {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

export function registerBackupPagingMethods(api: GatewayApi): void {
  // The selectable items of one type for the export pickers, a page at a time.
  api.registerGatewayMethod("backup.export.candidates", async ({ params, respond }) => {
    const type = textFromUnknown(params?.type ?? "");
    const scope = params?.scope as ExportScope | undefined;
    if (!scope) {
      respond(false, undefined, SCOPE_REQUIRED);
      return;
    }
    try {
      const { getPacker } = await import("./pack.js");
      const selectionKey = selectionKeyOf(type);
      if (!selectionKey) {
        throw new Error(`unknown backup entity type: ${type}`);
      }
      const typeSelection = { [selectionKey]: "all" } as Selection;
      validateExportScope(scope, typeSelection);
      const graph = await exportProjectGraphFor(scope, typeSelection);
      // Global types and the whole-instance scope list every item; a project scope its members.
      const eligible = scopeEligibleIds(scope, typeSelection, graph)?.[type as EntityType];
      const page: ExportCandidatesResponse = await getPacker(type as EntityType).listPage(
        {
          cursor: params?.cursor as string | undefined,
          limit: params?.limit as number | undefined,
          query: optionalText(params?.query),
          eligible,
        },
        { projectIds: projectIdsOf(graph) },
      );
      respond(true, page);
    } catch (err) {
      respond(false, undefined, failure("candidates_failed", err));
    }
  });

  // Every count a scope's pickers show, in one call.
  api.registerGatewayMethod("backup.export.counts", async ({ params, respond }) => {
    const scope = params?.scope as ExportScopeV7 | undefined;
    if (!scope) {
      respond(false, undefined, SCOPE_REQUIRED);
      return;
    }
    try {
      const { getPacker } = await import("./pack.js");
      const listing = await scopeListing(scope);
      const counts: ExportCountsResponse["counts"] = {};
      for (const type of listing.types) {
        try {
          counts[type] = await getPacker(type).count({
            projectIds: listing.projectIds,
            eligible: listing.eligible?.[type],
          });
        } catch (err) {
          throw new Error(`${type}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      }
      respond(true, { counts } satisfies ExportCountsResponse);
    } catch (err) {
      respond(false, undefined, failure("counts_failed", err));
    }
  });

  api.registerGatewayMethod("backup.export.list", async ({ params, respond, client }) => {
    const kind = params?.kind ?? "all";
    const section = params?.section;
    if (!isExportListKind(kind)) {
      respond(false, undefined, { code: "invalid_params", message: `unknown export kind: ${textFromUnknown(kind)}` });
      return;
    }
    if (section !== undefined && !isExportSection(section)) {
      respond(false, undefined, {
        code: "invalid_params",
        message: `unknown export section: ${textFromUnknown(section)}`,
      });
      return;
    }
    try {
      const page = listExportPage({
        cursor: params?.cursor,
        limit: params?.limit,
        kind,
        section,
        paths: holdsAdmin(client),
      });
      respond(
        true,
        isPlatformCallerClient(client)
          ? { ...page, items: page.items.map((item) => redactBackupExportForPlatformCaller(item)) }
          : page,
      );
    } catch (err) {
      respond(false, undefined, failure("list_failed", err));
    }
  });

  // What a finished export left out, and what it carried but flagged, each with its reason.
  // A read: the paths of files left out for a credential store's name go only
  // to an administrator; anyone else reads how many there were, per store.
  api.registerGatewayMethod("backup.export.notes", async ({ params, respond, client }) => {
    const exportId = textFromUnknown(params?.exportId ?? "");
    try {
      const page: ExportNotesResponse | null = exportNotesPage(
        {
          exportId,
          cursor: params?.cursor as string | undefined,
          limit: params?.limit as number | undefined,
        },
        { paths: holdsAdmin(client) },
      );
      if (!page) {
        respond(false, undefined, { code: "not_found", message: "export not found" });
        return;
      }
      respond(true, page);
    } catch (err) {
      respond(false, undefined, failure("notes_failed", err));
    }
  });

  // Paged, filtered preview entity rows; handler enforces `operator.admin` and a
  // signed-in administrator browser session.
  api.registerGatewayMethod("backup.import.items", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const importId = textFromUnknown(params?.importId ?? "");
    const record = getImport(importId);
    if (!record) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    if (!record.diffJson) {
      respond(false, undefined, { code: "not_previewed", message: "import has not been previewed" });
      return;
    }
    const rawFilter =
      params?.filter && typeof params.filter === "object" ? (params.filter as Record<string, unknown>) : {};
    const rawExclude = rawFilter.excludeChatKinds;
    const excludeChatKinds = Array.isArray(rawExclude)
      ? rawExclude.filter((value): value is ImportChatKind => isImportChatKind(value))
      : undefined;
    const filter: ImportItemsRequest["filter"] = {
      action: optionalText(rawFilter.action) as NonNullable<ImportItemsRequest["filter"]>["action"],
      type: optionalText(rawFilter.type) as NonNullable<ImportItemsRequest["filter"]>["type"],
      query: optionalText(rawFilter.query),
      ...(excludeChatKinds && excludeChatKinds.length > 0 ? { excludeChatKinds } : {}),
    };
    try {
      const page: ImportItemsResponse = pageImportItems(JSON.parse(record.diffJson) as EntityDiff[], {
        cursor: params?.cursor as string | undefined,
        limit: params?.limit as number | undefined,
        filter,
      });
      respond(true, page);
    } catch (err) {
      respond(false, undefined, failure("items_failed", err));
    }
  });

  // Paged backup and restore audit entries; handler enforces `operator.admin` and a
  // signed-in administrator browser session.
  api.registerGatewayMethod("backup.audit.list", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    try {
      const page: AuditListResponse = listAuditPage({
        cursor: params?.cursor,
        limit: params?.limit,
        action: optionalText(params?.action),
        targetId: optionalText(params?.targetId),
      });
      respond(true, page);
    } catch (err) {
      respond(false, undefined, failure("audit_failed", err));
    }
  });
}
