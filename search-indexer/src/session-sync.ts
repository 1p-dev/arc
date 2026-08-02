import { writeIndexVersion, type Database } from "./db.js";
import type {
  GatewayHistoryReader,
  SessionCatalogEntry,
  SessionHistoryPage,
} from "./gateway-client.js";
import {
  buildCompactionReportDocuments,
  buildSessionDocument,
  buildSessionMessageDocuments,
  readSessionHistoryItemSeq,
} from "./session-documents.js";
import {
  classifyDocumentsToUpsert,
  deleteScopeRows,
  deleteScopeRowsByType,
  deleteSessionMessageRowsOutsideLineage,
  deleteStaleDocumentRows,
  deleteSyncCursor,
  listSessionScopesNotSeen,
  loadScopeTypeDocumentStates,
  readSyncCursor,
  upsertDocumentRows,
  writeSyncCursor,
} from "./tracking.js";

const SESSION_CURSOR_VERSION = 1;
const INDEX_VERSION = 4;
const FULL_CATALOG_CURSOR_SOURCE = "reindex:v4:sessions";

export type SessionSyncCounters = {
  processed: number;
  upserted: number;
  deleted: number;
};

type SessionCursorValue = {
  version: 1;
  indexVersion: 4;
  lineage: string | null;
  rev: string;
  lastSeq: number;
  complete: boolean;
  excluded: boolean;
  title: string | null;
};

type FullCatalogCursorValue = {
  version: 1;
  indexVersion: 4;
  sweepId: string;
  nextCursor?: string;
  catalogComplete: boolean;
};

export async function streamGatewaySessions(params: {
  db: Database;
  reader: GatewayHistoryReader;
  mode: "full" | "delta";
  runId: string;
  paceMs: number;
  counters: SessionSyncCounters;
}): Promise<void> {
  const storedFullCursor = params.mode === "full"
    ? parseFullCatalogCursor(readSyncCursor(params.db, FULL_CATALOG_CURSOR_SOURCE)?.value)
    : null;
  const sweepId = storedFullCursor?.sweepId ?? params.runId;
  let catalogCursor = storedFullCursor?.nextCursor;
  let catalogComplete = storedFullCursor?.catalogComplete === true;

  if (params.mode === "full" && !storedFullCursor) {
    writeFullCatalogCursor(params.db, {
      version: SESSION_CURSOR_VERSION,
      indexVersion: INDEX_VERSION,
      sweepId,
      catalogComplete: false,
    });
  }

  while (!catalogComplete) {
    const pageCursor = catalogCursor;
    const page = await params.reader.listCatalogPage(pageCursor);
    for (const catalog of page.sessions) {
      const existing = readSyncCursor(params.db, scopeKey(catalog.sessionKey));
      await syncCatalogSession({
        db: params.db,
        reader: params.reader,
        catalog,
        sweepId,
        counters: params.counters,
        forceFull:
          params.mode === "full" && existing?.seenRunId !== sweepId,
      });
      await pace(params.paceMs);
    }

    catalogCursor = page.nextCursor;
    catalogComplete = !catalogCursor;
    if (pageCursor && catalogCursor === pageCursor) {
      throw new Error("gateway_catalog_cursor_did_not_advance");
    }
    if (params.mode === "full") {
      writeFullCatalogCursor(params.db, {
        version: SESSION_CURSOR_VERSION,
        indexVersion: INDEX_VERSION,
        sweepId,
        ...(catalogCursor ? { nextCursor: catalogCursor } : {}),
        catalogComplete,
      });
    }
    await yieldEventLoop();
  }

  await sweepMissingSessionScopes({
    db: params.db,
    sweepId,
    counters: params.counters,
  });
}

export function finalizeFullSessionReindex(db: Database): void {
  db.exec("BEGIN");
  try {
    writeIndexVersion(db, INDEX_VERSION);
    deleteSyncCursor(db, FULL_CATALOG_CURSOR_SOURCE);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function syncGatewaySessionByKey(params: {
  db: Database;
  reader: GatewayHistoryReader;
  sessionKey: string;
  runId: string;
  counters: SessionSyncCounters;
}): Promise<void> {
  const catalog = await params.reader.getCatalogSession(params.sessionKey);
  if (!catalog) {
    params.counters.deleted += await deleteScopeRows({
      db: params.db,
      scopeKey: scopeKey(params.sessionKey),
    });
    deleteSyncCursor(params.db, scopeKey(params.sessionKey));
    return;
  }
  await syncCatalogSession({
    db: params.db,
    reader: params.reader,
    catalog,
    sweepId: params.runId,
    counters: params.counters,
    forceFull: false,
  });
}

async function syncCatalogSession(params: {
  db: Database;
  reader: GatewayHistoryReader;
  catalog: SessionCatalogEntry;
  sweepId: string;
  counters: SessionSyncCounters;
  forceFull: boolean;
}): Promise<void> {
  const sessionScope = scopeKey(params.catalog.sessionKey);
  const storedRow = readSyncCursor(params.db, sessionScope);
  const stored = parseSessionCursor(storedRow?.value);

  if (params.catalog.excluded) {
    params.counters.deleted += await deleteScopeRows({ db: params.db, scopeKey: sessionScope });
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      seenRunId: params.sweepId,
      value: {
        version: SESSION_CURSOR_VERSION,
        indexVersion: INDEX_VERSION,
        lineage: params.catalog.lineage,
        rev: params.catalog.rev,
        lastSeq: 0,
        complete: true,
        excluded: true,
        title: params.catalog.title,
      },
    });
    return;
  }

  if (
    !params.forceFull &&
    stored?.complete === true &&
    stored.excluded === false &&
    stored.rev === params.catalog.rev &&
    stored.title === params.catalog.title &&
    lineageCompatible(stored.lineage, params.catalog.lineage)
  ) {
    // Report repair is eventually consistent with transcript indexing and has no revision
    // of its own. Refresh this small set even when the transcript revision is unchanged.
    await replaceReportDocuments({
      db: params.db,
      reader: params.reader,
      catalog: params.catalog,
      lineage: stored.lineage,
      counters: params.counters,
    });
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      seenRunId: params.sweepId,
      value: stored,
    });
    return;
  }

  let after = 0;
  let lineage: string | null = params.catalog.lineage;
  if (
    !params.forceFull &&
    stored &&
    stored.excluded === false &&
    stored.title === params.catalog.title &&
    lineageCompatible(stored.lineage, params.catalog.lineage)
  ) {
    after = stored.lastSeq;
    lineage = stored.lineage ?? params.catalog.lineage;
  }

  let latestSeq = after;
  let finalRev = params.catalog.rev;
  let restarts = 0;
  for (;;) {
    const page = await params.reader.readHistoryPage(params.catalog.sessionKey, after);
    const pageLineage = page.lineage ?? params.catalog.lineage;
    if (page.items.length > 0 && !pageLineage) {
      throw new Error(`gateway_history_lineage_missing:${params.catalog.sessionKey}`);
    }
    if (lineage && pageLineage && lineage !== pageLineage) {
      if (restarts >= 1) {
        throw new Error(`gateway_history_lineage_unstable:${params.catalog.sessionKey}`);
      }
      restarts += 1;
      after = 0;
      latestSeq = 0;
      lineage = pageLineage;
      continue;
    }
    lineage = pageLineage ?? lineage;

    const documentLineage = lineage;
    const documents = documentLineage
      ? page.items.flatMap((item) =>
          buildSessionMessageDocuments({
            catalog: params.catalog,
            lineage: documentLineage,
            item,
          }),
        )
      : [];
    if (documents.length > 0) {
      await upsertDocumentRows({ db: params.db, documents });
    }
    params.counters.processed += page.items.length;
    params.counters.upserted += documents.length;

    const pageLastSeq = maxItemSeq(page, after);
    if (page.hasMore && pageLastSeq <= after) {
      throw new Error(`gateway_history_cursor_did_not_advance:${params.catalog.sessionKey}`);
    }
    latestSeq = Math.max(latestSeq, pageLastSeq, page.hasMore ? 0 : page.latestSeq);
    finalRev = page.rev;
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      seenRunId: params.sweepId,
      value: {
        version: SESSION_CURSOR_VERSION,
        indexVersion: INDEX_VERSION,
        lineage,
        rev: finalRev,
        lastSeq: latestSeq,
        complete: false,
        excluded: false,
        title: params.catalog.title,
      },
    });

    if (!page.hasMore) break;
    after = pageLastSeq;
    await yieldEventLoop();
  }

  if (lineage) {
    params.counters.deleted += await deleteSessionMessageRowsOutsideLineage({
      db: params.db,
      scopeKey: sessionScope,
      lineage,
      latestSeq,
    });
  } else {
    params.counters.deleted += await deleteScopeRowsByType({
      db: params.db,
      scopeKey: sessionScope,
      type: "session_message",
    });
  }

  await replaceParentDocument({
    db: params.db,
    catalog: params.catalog,
    lineage,
    rev: finalRev,
    counters: params.counters,
  });
  await replaceReportDocuments({
    db: params.db,
    reader: params.reader,
    catalog: params.catalog,
    lineage,
    counters: params.counters,
  });

  writeSessionCursor({
    db: params.db,
    scopeKey: sessionScope,
    seenRunId: params.sweepId,
    value: {
      version: SESSION_CURSOR_VERSION,
      indexVersion: INDEX_VERSION,
      lineage,
      rev: finalRev,
      lastSeq: latestSeq,
      complete: true,
      excluded: false,
      title: params.catalog.title,
    },
  });
}

async function replaceParentDocument(params: {
  db: Database;
  catalog: SessionCatalogEntry;
  lineage: string | null;
  rev: string;
  counters: SessionSyncCounters;
}): Promise<void> {
  const document = buildSessionDocument(params);
  const existingStates = loadScopeTypeDocumentStates(
    params.db,
    scopeKey(params.catalog.sessionKey),
    "session",
  );
  const { activeIds, documentsToUpsert } = classifyDocumentsToUpsert({
    documents: [document],
    existingStates,
  });
  const stale = await deleteStaleDocumentRows({
    db: params.db,
    activeIds,
    existingIds: existingStates,
  });
  if (documentsToUpsert.length > 0) {
    await upsertDocumentRows({ db: params.db, documents: documentsToUpsert });
  }
  params.counters.processed += 1;
  params.counters.upserted += documentsToUpsert.length;
  params.counters.deleted += stale.length;
}

async function replaceReportDocuments(params: {
  db: Database;
  reader: GatewayHistoryReader;
  catalog: SessionCatalogEntry;
  lineage: string | null;
  counters: SessionSyncCounters;
}): Promise<void> {
  const response = await params.reader.readReports(params.catalog.sessionKey);
  const documents = buildCompactionReportDocuments({
    catalog: params.catalog,
    lineage: params.lineage,
    reports: response.reports,
  });
  const existingStates = loadScopeTypeDocumentStates(
    params.db,
    scopeKey(params.catalog.sessionKey),
    "compaction_report",
  );
  const { activeIds, documentsToUpsert } = classifyDocumentsToUpsert({
    documents,
    existingStates,
  });
  const stale = await deleteStaleDocumentRows({
    db: params.db,
    activeIds,
    existingIds: existingStates,
  });
  if (documentsToUpsert.length > 0) {
    await upsertDocumentRows({ db: params.db, documents: documentsToUpsert });
  }
  params.counters.processed += documents.length;
  params.counters.upserted += documentsToUpsert.length;
  params.counters.deleted += stale.length;
}

async function sweepMissingSessionScopes(params: {
  db: Database;
  sweepId: string;
  counters: SessionSyncCounters;
}): Promise<void> {
  for (;;) {
    const staleScopes = listSessionScopesNotSeen({
      db: params.db,
      seenRunId: params.sweepId,
    });
    if (staleScopes.length === 0) return;
    for (const staleScope of staleScopes) {
      params.counters.deleted += await deleteScopeRows({
        db: params.db,
        scopeKey: staleScope,
      });
      deleteSyncCursor(params.db, staleScope);
    }
    await yieldEventLoop();
  }
}

function maxItemSeq(page: SessionHistoryPage, fallback: number): number {
  let maximum = fallback;
  for (const item of page.items) {
    maximum = Math.max(maximum, readSessionHistoryItemSeq(item) ?? fallback);
  }
  return maximum;
}

function writeSessionCursor(params: {
  db: Database;
  scopeKey: string;
  seenRunId: string;
  value: SessionCursorValue;
}): void {
  writeSyncCursor({
    db: params.db,
    source: params.scopeKey,
    value: JSON.stringify(params.value),
    seenRunId: params.seenRunId,
  });
}

function writeFullCatalogCursor(db: Database, value: FullCatalogCursorValue): void {
  writeSyncCursor({
    db,
    source: FULL_CATALOG_CURSOR_SOURCE,
    value: JSON.stringify(value),
  });
}

function parseSessionCursor(value: string | undefined): SessionCursorValue | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<SessionCursorValue>;
    if (
      parsed.version !== SESSION_CURSOR_VERSION ||
      parsed.indexVersion !== INDEX_VERSION ||
      typeof parsed.rev !== "string" ||
      !Number.isSafeInteger(parsed.lastSeq) ||
      (parsed.lastSeq ?? -1) < 0 ||
      typeof parsed.complete !== "boolean" ||
      typeof parsed.excluded !== "boolean" ||
      !(parsed.lineage === null || typeof parsed.lineage === "string") ||
      !(parsed.title === null || typeof parsed.title === "string")
    ) {
      return null;
    }
    return parsed as SessionCursorValue;
  } catch {
    return null;
  }
}

function parseFullCatalogCursor(value: string | undefined): FullCatalogCursorValue | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<FullCatalogCursorValue>;
    if (
      parsed.version !== SESSION_CURSOR_VERSION ||
      parsed.indexVersion !== INDEX_VERSION ||
      typeof parsed.sweepId !== "string" ||
      !parsed.sweepId ||
      typeof parsed.catalogComplete !== "boolean" ||
      !(parsed.nextCursor === undefined || typeof parsed.nextCursor === "string")
    ) {
      return null;
    }
    return parsed as FullCatalogCursorValue;
  } catch {
    return null;
  }
}

function lineageCompatible(left: string | null, right: string | null): boolean {
  return left === null || right === null || left === right;
}

function scopeKey(sessionKey: string): string {
  return `session:${sessionKey}`;
}

function pace(milliseconds: number): Promise<void> {
  return milliseconds > 0
    ? new Promise((resolve) => setTimeout(resolve, milliseconds))
    : yieldEventLoop();
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
