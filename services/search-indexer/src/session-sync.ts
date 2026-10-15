import { writeIndexVersion, type Database } from "./db.js";
import { classifyFailure, failureBackoffMs, failureCode } from "./failure-policy.js";
import {
  GatewayReaderHttpError,
  type GatewayHistoryReader,
  type SessionCatalogEntry,
  type SessionCatalogPage,
  type SessionHistoryPage,
  type SessionReportsResponse,
} from "./gateway-client.js";
import { sha256 } from "./hash.js";
import {
  buildCompactionReportDocuments,
  buildSessionDocument,
  buildSessionMessageDocuments,
  readSessionHistoryItemSeq,
} from "./session-documents.js";
import {
  classifyDocumentsToUpsert,
  clearIndexFailure,
  clearIndexFailures,
  deleteScopeRows,
  deleteScopeRowsByType,
  deleteSessionMessageRowsOutsideLineage,
  deleteStaleDocumentRows,
  deleteSyncCursor,
  listSessionScopesNotSeen,
  loadScopeTypeDocumentStates,
  readIndexFailure,
  readSyncCursor,
  touchSyncCursorSeen,
  upsertDocumentRows,
  writeIndexFailure,
  writeSyncCursor,
} from "./tracking.js";

const SESSION_CURSOR_VERSION = 1;
const INDEX_VERSION = 4;
const FULL_CATALOG_CURSOR_SOURCE = "reindex:v4:sessions";
export const SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE = "reindex-scope:v4:sessions";
const SESSION_SCOPE_PREFIX = "session:";

/**
 * What became of one session in a sync. `held_back`: it failed before, has not
 * changed since, and its retry backoff has not run out, so it was not read.
 */
export type SessionSyncOutcome = "indexed" | "held_back" | "failed" | "gone";

export type SessionSyncCounters = {
  processed: number;
  upserted: number;
  deleted: number;
  /** Non-fatal problems that were skipped rather than aborting the sweep. */
  errors: number;
  /** The first few skipped problems, named for the run's error summary. */
  errorSamples: string[];
  /**
   * Set once if any session's catalog row arrived without a `reportsRev`. The
   * sweep still completes -- it just cannot skip report fetches, so it costs
   * what it did before #518. Recorded once per run rather than once per session:
   * on a corpus where this happens it happens to every session, and 6,000
   * identical error lines would bury the run summary they belong in.
   */
  reportsRevMissing?: boolean;
};

const MAX_ERROR_SAMPLES = 5;

export function recordSyncError(counters: SessionSyncCounters, text: string): void {
  counters.errors += 1;
  if (counters.errorSamples.length < MAX_ERROR_SAMPLES) counters.errorSamples.push(text);
}

/**
 * Record, at most once per run, that the runtime served catalog rows without a
 * `reportsRev`. Not fatal: the sweep falls back to fetching reports per session.
 */
export function noteMissingReportsRev(counters: SessionSyncCounters): void {
  if (counters.reportsRevMissing) return;
  counters.reportsRevMissing = true;
  recordSyncError(
    counters,
    "catalog_reports_rev_missing: gateway served no reportsRev; refreshing reports per session",
  );
}

/** One bounded line naming what a completed run skipped, or undefined for a clean run. */
export function syncErrorSummary(counters: SessionSyncCounters): string | undefined {
  if (counters.errors === 0) return undefined;
  const overflow = counters.errors - counters.errorSamples.length;
  const suffix = overflow > 0 ? `; +${overflow} more` : "";
  return `skipped ${counters.errors} non-fatal error(s): ${counters.errorSamples.join("; ")}${suffix}`;
}

type SessionCursorValue = {
  version: 1;
  indexVersion: 4;
  lineage: string | null;
  rev: string;
  /**
   * The `reportsRev` this session's report rows were last built from. Absent on
   * cursors written before reports had a revision; such a session re-reads its
   * reports once and records the revision, so the fleet heals itself over one
   * pass without a cursor version bump.
   */
  reportsRev?: string;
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
  fullCursorSource?: string;
  /** Called after each session so a long sweep can publish how far it has got. */
  onProgress?: () => void;
}): Promise<void> {
  const fullCursorSource = params.fullCursorSource ?? FULL_CATALOG_CURSOR_SOURCE;
  const storedFullCursor = params.mode === "full"
    ? parseFullCatalogCursor(readSyncCursor(params.db, fullCursorSource)?.value)
    : null;
  const sweepId = storedFullCursor?.sweepId ?? params.runId;
  let catalogCursor = storedFullCursor?.nextCursor;
  let catalogComplete = storedFullCursor?.catalogComplete === true;

  if (params.mode === "full" && !storedFullCursor) {
    // A new forced sweep is how an operator says "try everything again", so
    // it forgets which sessions failed before and reads each of them once more.
    // A resumed sweep keeps the marks it wrote itself.
    clearIndexFailures(params.db, SESSION_SCOPE_PREFIX);
    writeFullCatalogCursor(params.db, fullCursorSource, {
      version: SESSION_CURSOR_VERSION,
      indexVersion: INDEX_VERSION,
      sweepId,
      catalogComplete: false,
    });
  }

  let catalogRestarted = false;
  while (!catalogComplete) {
    const pageCursor = catalogCursor;
    let page: SessionCatalogPage;
    try {
      page = await params.reader.listCatalogPage(pageCursor);
    } catch (error) {
      // A catalogue cursor names the agent the walk had reached. Once that
      // agent is deleted the gateway answers 400 for the cursor, and a full
      // sweep resumes from its stored cursor on every run, so it would fail
      // for good. Walk again from the first page instead, once per run: what
      // this sweep already visited is stamped seen, so it costs a skip each.
      // Any other catalogue failure leaves the whole catalogue unreadable,
      // which ends the run without marking a single session.
      if (
        pageCursor &&
        !catalogRestarted &&
        error instanceof GatewayReaderHttpError &&
        error.status === 400
      ) {
        catalogRestarted = true;
        recordSyncError(params.counters, `catalog_cursor_rejected:${failureCode(error)}`);
        catalogCursor = undefined;
        continue;
      }
      throw error;
    }
    for (const invalid of page.invalidRows ?? []) {
      // A row the catalogue sent but nobody can parse. Name it, and keep the
      // session's documents: stamped seen, the missing-scope sweep does not
      // mistake it for a session that has gone.
      recordSyncError(
        params.counters,
        `catalog_row_invalid:${invalid.sessionKey ?? "unknown"}:${invalid.reason}`,
      );
      if (invalid.sessionKey) {
        touchSyncCursorSeen(params.db, scopeKey(invalid.sessionKey), sweepId);
      }
    }
    for (const catalog of page.sessions) {
      const existing = readSyncCursor(params.db, scopeKey(catalog.sessionKey));
      await syncSessionIsolated({
        db: params.db,
        reader: params.reader,
        catalog,
        catalogSweepId: sweepId,
        counters: params.counters,
        forceFull:
          params.mode === "full" && existing?.seenRunId !== sweepId,
      });
      params.onProgress?.();
      await pace(params.paceMs);
    }

    catalogCursor = page.nextCursor;
    catalogComplete = !catalogCursor;
    if (pageCursor && catalogCursor === pageCursor) {
      throw new Error("gateway_catalog_cursor_did_not_advance");
    }
    if (params.mode === "full") {
      writeFullCatalogCursor(params.db, fullCursorSource, {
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
    reader: params.reader,
    sweepId,
    forceFull: params.mode === "full",
    paceMs: params.paceMs,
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

export function clearSessionScopeReindexCursor(db: Database): void {
  deleteSyncCursor(db, SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE);
}

export function hasPendingFullSessionReindex(db: Database): boolean {
  return readSyncCursor(db, FULL_CATALOG_CURSOR_SOURCE) !== null;
}

export async function syncGatewaySessionByKey(params: {
  db: Database;
  reader: GatewayHistoryReader;
  sessionKey: string;
  counters: SessionSyncCounters;
}): Promise<SessionSyncOutcome> {
  let catalog: SessionCatalogEntry | null;
  try {
    catalog = await params.reader.getCatalogSession(params.sessionKey);
  } catch (error) {
    // Only an answer about this one row is the session's failure; a gateway
    // that does not answer at all fails the run.
    if (classifyFailure(error) !== "item") throw error;
    recordSyncError(params.counters, `${failureCode(error)}:${params.sessionKey}`);
    return "failed";
  }
  if (!catalog) {
    params.counters.deleted += await deleteScopeRows({
      db: params.db,
      scopeKey: scopeKey(params.sessionKey),
    });
    deleteSyncCursor(params.db, scopeKey(params.sessionKey));
    clearIndexFailure(params.db, scopeKey(params.sessionKey));
    return "gone";
  }
  return syncSessionIsolated({
    db: params.db,
    reader: params.reader,
    catalog,
    counters: params.counters,
    forceFull: false,
  });
}

/**
 * Sync one catalogue session so that its failure is its own (the operator's
 * rule, 2026-10-15): the session is marked failed to index and the caller moves
 * on. On mai one session failed every hourly run from 08:18 to 15:18 UTC, and
 * every session after it in catalogue order went unindexed all day.
 *
 * A marked session is not read again while it is unchanged and its backoff
 * (1h, doubling to a day) has not run out; it is retried as soon as its
 * catalogue row changes, and a success clears the mark. Its documents and
 * cursor stay as the failure left them: the cursor never moves past the last
 * page that was fully indexed, and is never marked complete.
 *
 * A failure that belongs to the whole run (see failure-policy.ts) is rethrown
 * and marks nothing.
 */
async function syncSessionIsolated(params: {
  db: Database;
  reader: GatewayHistoryReader;
  catalog: SessionCatalogEntry;
  catalogSweepId?: string;
  counters: SessionSyncCounters;
  forceFull: boolean;
}): Promise<SessionSyncOutcome> {
  const sessionScope = scopeKey(params.catalog.sessionKey);
  const failure = readIndexFailure(params.db, sessionScope);
  const fingerprint = catalogFingerprint(params.catalog);
  if (
    failure &&
    !params.catalog.excluded &&
    failure.itemFingerprint === fingerprint &&
    Date.now() < Date.parse(failure.nextRetryAt)
  ) {
    // Stamped seen like any visited session, or the missing-scope sweep would
    // read it again in this same run.
    if (params.catalogSweepId) {
      touchSyncCursorSeen(params.db, sessionScope, params.catalogSweepId);
    }
    return "held_back";
  }

  try {
    await syncCatalogSession(params);
  } catch (error) {
    await rethrowUnlessSessionFailure(params.reader, params.catalog.sessionKey, error);
    // A catalogued session whose history route answers 404 (host.example.com's
    // `agent:team-miles`) keeps the name the run summaries have always used.
    const code = error instanceof GatewayReaderHttpError && error.status === 404
      ? "session_history_gone"
      : failureCode(error);
    const now = Date.now();
    const previous = readIndexFailure(params.db, sessionScope);
    const attempts = (previous?.attempts ?? 0) + 1;
    writeIndexFailure(params.db, {
      scopeKey: sessionScope,
      errorCode: code,
      itemRev: params.catalog.rev,
      itemFingerprint: fingerprint,
      attempts,
      firstFailedAt: previous?.firstFailedAt ?? new Date(now).toISOString(),
      lastFailedAt: new Date(now).toISOString(),
      nextRetryAt: new Date(now + failureBackoffMs(attempts)).toISOString(),
    });
    recordSyncError(params.counters, `${code}:${params.catalog.sessionKey}`);
    if (params.catalogSweepId) {
      touchSyncCursorSeen(params.db, sessionScope, params.catalogSweepId);
    }
    return "failed";
  }
  // Read again rather than trusting `failure`: a live point sync of the same
  // session can mark it while this sync is waiting on the gateway.
  if (readIndexFailure(params.db, sessionScope)) clearIndexFailure(params.db, sessionScope);
  return "indexed";
}

/**
 * Rethrow `error` unless it is this session's own failure. A timeout or a
 * dropped connection says nothing about the session by itself, so ask the
 * gateway for the session's catalogue row: an answer means the gateway is up
 * and the failure was the session's; no answer means the gateway is down, and
 * marking every session after this one failed would be wrong.
 */
async function rethrowUnlessSessionFailure(
  reader: GatewayHistoryReader,
  sessionKey: string,
  error: unknown,
): Promise<void> {
  const scope = classifyFailure(error);
  if (scope === "item") return;
  if (scope === "probe") {
    try {
      await reader.getCatalogSession(sessionKey);
      return;
    } catch (probeError) {
      if (classifyFailure(probeError) === "item") return;
    }
  }
  throw error;
}

/** What a failed session is compared on: when any of these move, read it again. */
function catalogFingerprint(catalog: SessionCatalogEntry): string {
  return sha256(JSON.stringify([catalog.rev, catalog.lineage, catalog.title]));
}

async function syncCatalogSession(params: {
  db: Database;
  reader: GatewayHistoryReader;
  catalog: SessionCatalogEntry;
  catalogSweepId?: string;
  counters: SessionSyncCounters;
  forceFull: boolean;
}): Promise<void> {
  const sessionScope = scopeKey(params.catalog.sessionKey);
  const storedRow = readSyncCursor(params.db, sessionScope);
  const stored = parseSessionCursor(storedRow?.value);

  if (params.catalog.reportsRev === null) noteMissingReportsRev(params.counters);

  if (params.catalog.excluded) {
    params.counters.deleted += await deleteScopeRows({ db: params.db, scopeKey: sessionScope });
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      catalogSweepId: params.catalogSweepId,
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
    // Report repair is eventually consistent with transcript indexing, so its
    // revision moves independently of the transcript's. Refresh this small set
    // only when the catalog says it moved: re-reading it unconditionally cost one
    // runtime round trip per session per pass, which is O(corpus) work every hour
    // no matter how little changed (#518).
    const catalogReportsRev = params.catalog.reportsRev;
    const alreadyCurrent = catalogReportsRev !== null && stored.reportsRev === catalogReportsRev;
    const refreshed =
      alreadyCurrent ||
      (await replaceReportDocuments({
        db: params.db,
        reader: params.reader,
        catalog: params.catalog,
        lineage: stored.lineage,
        counters: params.counters,
      }));
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      catalogSweepId: params.catalogSweepId,
      // Bank only a revision the rows were actually built from. A failed refresh,
      // or a runtime that did not send one, leaves the stored value alone so the
      // next pass retries rather than skipping on a promise nobody made.
      value:
        refreshed && catalogReportsRev !== null
          ? { ...stored, reportsRev: catalogReportsRev }
          : stored,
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
    // Items arrived, but not one carries a locator this build can read: the
    // gateway speaks another version of the wire. Building no documents and
    // carrying on would store the session complete and empty, and nothing
    // reads a complete session again while its rev holds. That is how mai lost
    // fifteen hours of messages on 2026-10-15.
    if (
      page.items.length > 0 &&
      !page.items.some((item) => readSessionHistoryItemSeq(item) !== undefined)
    ) {
      throw new Error(`gateway_history_locator_missing:${params.catalog.sessionKey}`);
    }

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

    // `throughSeq` also covers rows the gateway read but did not render, so a
    // window of suppressed markers still moves the cursor. Gateways that do
    // not send it leave the item seqs as the only measure.
    const pageLastSeq = Math.max(maxItemSeq(page, after), page.throughSeq ?? after);
    if (page.hasMore && pageLastSeq <= after) {
      throw new Error(`gateway_history_cursor_did_not_advance:${params.catalog.sessionKey}`);
    }
    latestSeq = Math.max(latestSeq, pageLastSeq, page.hasMore ? 0 : page.latestSeq);
    finalRev = page.rev;
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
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
  const reportsRefreshed = await replaceReportDocuments({
    db: params.db,
    reader: params.reader,
    catalog: params.catalog,
    lineage,
    counters: params.counters,
  });

  writeSessionCursor({
    db: params.db,
    scopeKey: sessionScope,
    catalogSweepId: params.catalogSweepId,
    value: {
      version: SESSION_CURSOR_VERSION,
      indexVersion: INDEX_VERSION,
      lineage,
      rev: finalRev,
      // Recording it here is what lets the NEXT pass skip the fetch. Omitted on a
      // failed refresh, or when the runtime sent none, so that pass retries instead.
      ...(reportsRefreshed && params.catalog.reportsRev !== null
        ? { reportsRev: params.catalog.reportsRev }
        : {}),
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

/** Returns false when the refresh failed, so the caller does not bank its revision. */
async function replaceReportDocuments(params: {
  db: Database;
  reader: GatewayHistoryReader;
  catalog: SessionCatalogEntry;
  lineage: string | null;
  counters: SessionSyncCounters;
}): Promise<boolean> {
  let response: SessionReportsResponse;
  try {
    response = await params.reader.readReports(params.catalog.sessionKey);
  } catch (error) {
    // Reports are a small, eventually-consistent side set; a failed refresh
    // must not abort a whole-corpus sweep. The session keeps its existing
    // report rows, the run summary names the miss, and the next sweep retries --
    // which only happens if the caller leaves the stored reportsRev alone, so
    // the failure has to be visible to it rather than swallowed here.
    recordSyncError(
      params.counters,
      `reports_refresh_failed:${params.catalog.sessionKey}:${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
  for (const skipped of response.skippedReports) {
    recordSyncError(
      params.counters,
      `compaction_report_skipped:${params.catalog.sessionKey}:${skipped.ref}:${skipped.reason}`,
    );
  }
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
  return true;
}

async function sweepMissingSessionScopes(params: {
  db: Database;
  reader: GatewayHistoryReader;
  sweepId: string;
  forceFull: boolean;
  paceMs: number;
  counters: SessionSyncCounters;
}): Promise<void> {
  for (;;) {
    const staleScopes = listSessionScopesNotSeen({
      db: params.db,
      seenRunId: params.sweepId,
    });
    if (staleScopes.length === 0) return;
    // Every scope listed here must end up stamped seen or deleted, or this
    // loop lists it again forever. Each branch below does one or the other.
    for (const staleScope of staleScopes) {
      const sessionKey = staleScope.slice(SESSION_SCOPE_PREFIX.length);
      let catalog: SessionCatalogEntry | null;
      try {
        catalog = sessionKey
          ? await params.reader.getCatalogSession(sessionKey)
          : null;
      } catch (error) {
        // The exact lookup is already the cheapest question the gateway takes,
        // so only an answer about this row is the session's failure.
        if (classifyFailure(error) !== "item") throw error;
        recordSyncError(params.counters, `${failureCode(error)}:${sessionKey}`);
        touchSyncCursorSeen(params.db, staleScope, params.sweepId);
        await pace(params.paceMs);
        continue;
      }
      if (catalog) {
        await syncSessionIsolated({
          db: params.db,
          reader: params.reader,
          catalog,
          catalogSweepId: params.sweepId,
          counters: params.counters,
          forceFull: params.forceFull,
        });
      } else {
        params.counters.deleted += await deleteScopeRows({
          db: params.db,
          scopeKey: staleScope,
        });
        deleteSyncCursor(params.db, staleScope);
        clearIndexFailure(params.db, staleScope);
      }
      await pace(params.paceMs);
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
  catalogSweepId?: string;
  value: SessionCursorValue;
}): void {
  writeSyncCursor({
    db: params.db,
    source: params.scopeKey,
    value: JSON.stringify(params.value),
    ...(params.catalogSweepId ? { seenRunId: params.catalogSweepId } : {}),
    preserveSeenRunId: !params.catalogSweepId,
  });
}

function writeFullCatalogCursor(
  db: Database,
  source: string,
  value: FullCatalogCursorValue,
): void {
  writeSyncCursor({
    db,
    source,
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
