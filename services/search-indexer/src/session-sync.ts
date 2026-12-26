import { CURRENT_INDEX_VERSION, readIndexVersion, writeIndexVersion, type Database } from "./db.js";
import { classifyFailure, failureBackoffMs, failureCode } from "./failure-policy.js";
import {
  GatewayReaderHttpError,
  type GatewayHistoryReader,
  type SessionCatalogEntry,
  type SessionCatalogPage,
  type SessionHistoryPage,
  type SessionReportsResponse,
} from "./gateway-client.js";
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
  deleteSessionMessageRowsNotEmitted,
  deleteSessionMessageRowsOutsideLineage,
  deleteStaleDocumentRows,
  deleteSyncCursor,
  listSessionScopesNotSeen,
  loadScopeTypeDocumentStates,
  readIndexFailure,
  readMetaCursorValue,
  readSyncCursor,
  touchSyncCursorSeen,
  upsertDocumentRows,
  writeIndexFailure,
  writeMetaCursorValue,
  writeSyncCursor,
} from "./tracking.js";

const SESSION_CURSOR_VERSION = 1;
const FULL_CATALOG_CURSOR_SOURCE = "reindex:v4:sessions";
export const SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE = "reindex-scope:v4:sessions";
const SESSION_SCOPE_PREFIX = "session:";
/** The failure mark for a session catalogue the indexer cannot walk. */
const CATALOG_FAILURE_KEY = "catalog:sessions";
/**
 * The session the gateway last stopped answering on, so a second outage in a
 * row on the same session can be pinned on it (see recordSessionFailure).
 */
const OUTAGE_SUSPECT_CURSOR = "session-outage-suspect";

/**
 * What became of one session in a sync. `held_back`: it failed before and its
 * retry backoff has not run out, so it was not read. `still_failing`: its
 * catalogue row failed the same way as the last time it was asked about, or
 * it is held back for a failed history read; nothing was read and its mark
 * already says so. `superseded`: a forced read restarted the session while
 * this sync was reading it, so this sync left the session's cursor and mark
 * to the forced read.
 */
export type SessionSyncOutcome =
  | "indexed"
  | "held_back"
  | "still_failing"
  | "superseded"
  | "failed"
  | "gone";

export type SessionSyncCounters = {
  processed: number;
  upserted: number;
  deleted: number;
  /** Non-fatal problems that were skipped rather than aborting the sweep. */
  errors: number;
  /** The first few skipped problems, named for the run's error summary. */
  errorSamples: string[];
  /** Sessions not read because an earlier failure's backoff has not run out. Not errors. */
  heldBack: number;
  /**
   * Set once if any session's catalog row arrived without a `reportsRev`. The
   * sweep still completes -- it just cannot skip report fetches, so it costs
   * what it did before #518. Recorded once per run rather than once per session:
   * on a corpus where this happens it happens to every session, and 6,000
   * identical error lines would bury the run summary they belong in.
   */
  reportsRevMissing?: boolean;
};

/** How many errors a run's summary names; the rest are counted as "+N more". */
export const MAX_ERROR_SAMPLES = 5;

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

/**
 * One line for the log saying what a completed run did not index: its error
 * summary and the sessions it held back. Undefined for a clean run.
 */
export function syncRunSummary(counters: SessionSyncCounters): string | undefined {
  const parts = [syncErrorSummary(counters)];
  if (counters.heldBack > 0) {
    parts.push(`held back ${counters.heldBack} previously failed session(s)`);
  }
  const text = parts.filter(Boolean).join("; ");
  return text || undefined;
}

type SessionCursorValue = {
  version: 1;
  indexVersion: typeof CURRENT_INDEX_VERSION;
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
  /**
   * Whether the rows were built as a public chat's. A chat whose flag moved is
   * read again from the start, as one whose title moved is, so every row
   * carries the new flag (review of audit item A3, S5).
   */
  publicChat?: boolean;
  /**
   * The chat is read from the start since the gateway named it as one phone
   * calls were held in, so its callers' rows carry their speaker; done once
   * the cursor is `complete`. A chat the gateway names and this does not is
   * read again from the start, once.
   */
  phoneCalls?: true;
};

type FullCatalogCursorValue = {
  version: 1;
  indexVersion: typeof CURRENT_INDEX_VERSION;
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
      indexVersion: CURRENT_INDEX_VERSION,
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
      // this sweep already visited is stamped seen, and the walk skips it.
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
      recordCatalogFailure(params.db, error);
      throw error;
    }
    if (
      params.mode === "full" &&
      !page.searchableMarks &&
      readIndexVersion(params.db) < CURRENT_INDEX_VERSION
    ) {
      // Versions 6 and 7 leave out the rows the gateway marks unsearchable.
      // Against a gateway too old to mark them, this rebuild would record the
      // version and keep every row, and nothing would rebuild again. So it stops before reading a
      // session; the index stays on its old version and still serves, and the
      // retry and the hourly tick try again until the gateway has rolled.
      // Gateway and indexer roll in no fixed order on a tenant.
      const error = new Error("gateway_lacks_searchable_marks");
      recordCatalogFailure(params.db, error);
      throw error;
    }
    for (const invalid of page.invalidRows ?? []) {
      // A row the catalogue sent but nobody can parse. Name it, and keep the
      // session's documents: stamped seen, the missing-scope sweep does not
      // mistake it for a session that has gone.
      const invalidScope = invalid.sessionKey ? scopeKey(invalid.sessionKey) : undefined;
      const visited = invalidScope !== undefined &&
        readSyncCursor(params.db, invalidScope)?.seenRunId === sweepId;
      // A walk restarted in this run has already counted it.
      if (catalogRestarted && visited) continue;
      recordSyncError(
        params.counters,
        `catalog_row_invalid:${invalid.sessionKey ?? "unknown"}:${invalid.reason}`,
      );
      if (invalidScope) {
        noteSessionFailure(params.db, invalidScope, "catalog_row_invalid");
        // The forced read this sweep owes the session cannot happen, and it is
        // about to be stamped seen, so a resume will not force it either. Its
        // next ordinary read must start from seq 0 in its place.
        if (params.mode === "full" && !visited) restartSessionCursor(params.db, invalidScope);
        touchSyncCursorSeen(params.db, invalidScope, sweepId);
      }
    }
    for (const catalog of page.sessions) {
      const existing = readSyncCursor(params.db, scopeKey(catalog.sessionKey));
      const visited = existing?.seenRunId === sweepId;
      // After a catalogue restart the walk passes again over sessions this run
      // has already synced, failed or held back: they are not counted twice.
      if (catalogRestarted && visited) continue;
      await syncSessionIsolated({
        db: params.db,
        reader: params.reader,
        catalog,
        catalogSweepId: sweepId,
        counters: params.counters,
        forceFull: params.mode === "full" && !visited,
      });
      params.onProgress?.();
      await pace(params.paceMs);
    }

    catalogCursor = page.nextCursor;
    catalogComplete = !catalogCursor;
    if (pageCursor && catalogCursor === pageCursor) {
      const error = new Error("gateway_catalog_cursor_did_not_advance");
      recordCatalogFailure(params.db, error);
      throw error;
    }
    if (params.mode === "full") {
      writeFullCatalogCursor(params.db, fullCursorSource, {
        version: SESSION_CURSOR_VERSION,
        indexVersion: CURRENT_INDEX_VERSION,
        sweepId,
        ...(catalogCursor ? { nextCursor: catalogCursor } : {}),
        catalogComplete,
      });
    }
    await yieldEventLoop();
  }
  clearIndexFailure(params.db, CATALOG_FAILURE_KEY);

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
    writeIndexVersion(db, CURRENT_INDEX_VERSION);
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
    const noted = noteSessionFailure(params.db, scopeKey(params.sessionKey), failureCode(error));
    recordSyncError(params.counters, `${failureCode(error)}:${params.sessionKey}`);
    return noted === "new" ? "failed" : "still_failing";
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
 * rule, 2026-10-15: "make sure search index never aborts on a fail, it should
 * just mark the session as failed to index, and move on ... and not repeat that
 * failed session over and over"). On mai one session failed every hourly run
 * from 08:18 to 15:18 UTC, and every session after it in catalogue order went
 * unindexed all day.
 *
 * A marked session is not read again until its backoff (1h, doubling to a day)
 * has run out, whether or not it changed since: the mai session was active, so
 * a retry on every change would have read it on every run and every turn. A
 * success clears the mark. Its documents and cursor stay as the failure left
 * them: the cursor never moves past the last page that was fully indexed, and
 * is never marked complete.
 *
 * A forced read (a full reindex or a sessions sweep) is how an operator says
 * "read everything again", so a new forced sweep forgets every mark when it
 * starts. A mark written after that, by the sweep itself, an hourly run or the
 * live trigger, is a failure since the operator asked, and it holds the
 * session back from the sweep too: otherwise every resume of the sweep would
 * read a session that takes the gateway down. The sweep then restarts the
 * session's cursor, so the retry after the backoff reads it from seq 0 as the
 * forced read would have.
 *
 * An excluded session ignores the mark: its documents must go now rather than
 * after the backoff.
 *
 * A failure that belongs to the whole run (see failure-policy.ts) is rethrown
 * and marks nothing, with one exception described in recordSessionFailure.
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
  if (
    failure &&
    !params.catalog.excluded &&
    Date.now() < Date.parse(failure.nextRetryAt)
  ) {
    params.counters.heldBack += 1;
    if (params.forceFull) restartSessionCursor(params.db, sessionScope);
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
    if (error instanceof SessionReadSuperseded) {
      if (params.catalogSweepId) {
        touchSyncCursorSeen(params.db, sessionScope, params.catalogSweepId);
      }
      return "superseded";
    }
    return recordSessionFailure(params, error);
  }
  // Read again rather than trusting `failure`: a live point sync of the same
  // session can mark it while this sync is waiting on the gateway.
  if (readIndexFailure(params.db, sessionScope)) clearIndexFailure(params.db, sessionScope);
  if (readMetaCursorValue(params.db, OUTAGE_SUSPECT_CURSOR) === sessionScope) {
    deleteSyncCursor(params.db, OUTAGE_SUSPECT_CURSOR);
  }
  return "indexed";
}

/**
 * Decide whose failure `error` is, mark the session when it is the session's,
 * and rethrow when it is the run's.
 *
 * A timeout or a dropped connection says nothing about the session by itself,
 * so the gateway is asked for the session's catalogue row: an answer means the
 * gateway is up and the failure was the session's; no answer means the gateway
 * is down, and marking every session after this one failed would be wrong.
 *
 * Usually that outage is a gateway restart and the session is innocent, so
 * nothing is marked. But a session whose read crashes the gateway, or blocks it
 * past the probe, looks exactly the same, and would end every run. So the
 * session an outage happened on is remembered, and a second outage in a row on
 * the same session marks it like any other failure. The run still ends, since
 * the gateway is down right now, but the next run holds that session back,
 * a resumed forced sweep included (see syncSessionIsolated).
 */
async function recordSessionFailure(
  params: {
    db: Database;
    reader: GatewayHistoryReader;
    catalog: SessionCatalogEntry;
    catalogSweepId?: string;
    counters: SessionSyncCounters;
  },
  error: unknown,
): Promise<SessionSyncOutcome> {
  const sessionScope = scopeKey(params.catalog.sessionKey);
  const owner = await failureOwner(params.reader, params.catalog.sessionKey, error);
  if (owner === "run") throw error;
  if (owner === "outage") {
    if (readMetaCursorValue(params.db, OUTAGE_SUSPECT_CURSOR) !== sessionScope) {
      writeMetaCursorValue(params.db, OUTAGE_SUSPECT_CURSOR, sessionScope);
      throw error;
    }
    writeSessionFailure(params.db, params.catalog, failureCode(error));
    throw error;
  }
  // A catalogued session whose history route answers 404 (e.g. a host's
  // `agent:team-miles`) keeps the name the run summaries have always used.
  const code = error instanceof GatewayReaderHttpError && error.status === 404
    ? "session_history_gone"
    : failureCode(error);
  writeSessionFailure(params.db, params.catalog, code);
  recordSyncError(params.counters, `${code}:${params.catalog.sessionKey}`);
  if (params.catalogSweepId) {
    touchSyncCursorSeen(params.db, sessionScope, params.catalogSweepId);
  }
  return "failed";
}

/**
 * `session`: the failure is this session's. `outage`: the gateway stopped
 * answering while it read this session. `run`: the gateway refuses the
 * indexer, or the indexer's own database failed.
 */
async function failureOwner(
  reader: GatewayHistoryReader,
  sessionKey: string,
  error: unknown,
): Promise<"session" | "outage" | "run"> {
  const scope = classifyFailure(error);
  if (scope === "item") return "session";
  if (scope === "run") return "run";
  try {
    await reader.getCatalogSession(sessionKey);
    return "session";
  } catch (probeError) {
    const probeScope = classifyFailure(probeError);
    if (probeScope === "item") return "session";
    return probeScope === "probe" ? "outage" : "run";
  }
}

/**
 * Mark a session failed: one more attempt, and a backoff that doubles with
 * each. `attempts` counts failed history reads only (see noteSessionFailure).
 */
function writeSessionFailure(db: Database, catalog: SessionCatalogEntry, code: string): void {
  const sessionScope = scopeKey(catalog.sessionKey);
  const now = Date.now();
  const previous = readIndexFailure(db, sessionScope);
  const attempts = (previous?.attempts ?? 0) + 1;
  writeIndexFailure(db, {
    scopeKey: sessionScope,
    errorCode: code,
    itemRev: catalog.rev,
    attempts,
    firstFailedAt: previous?.firstFailedAt ?? new Date(now).toISOString(),
    lastFailedAt: new Date(now).toISOString(),
    nextRetryAt: new Date(now + failureBackoffMs(attempts)).toISOString(),
  });
}

/**
 * Mark a session whose catalogue row could not be read: a malformed row, or an
 * exact lookup the gateway answered with an error. Its history was never
 * asked for, so there is nothing to hold back: the row is read again on the
 * next walk either way. The mark is there so the status page names the
 * session rather than a run summary that keeps only the first few errors.
 *
 * It is not a failed read, so `attempts` stays as it was (0 for a new mark):
 * a history failure after it starts its backoff at an hour, not at a day. A
 * session held back for a failed history read keeps that mark untouched, its
 * backoff and its reason with it.
 *
 * Returns `repeat` when the mark already said this, so the live trigger, which
 * asks on every turn, need not write a run row each time.
 */
function noteSessionFailure(db: Database, sessionScope: string, code: string): "new" | "repeat" {
  const now = new Date().toISOString();
  const previous = readIndexFailure(db, sessionScope);
  if (previous && previous.nextRetryAt > now) return "repeat";
  writeIndexFailure(db, {
    scopeKey: sessionScope,
    errorCode: code,
    itemRev: previous?.itemRev ?? null,
    attempts: previous?.attempts ?? 0,
    firstFailedAt: previous?.firstFailedAt ?? now,
    lastFailedAt: now,
    nextRetryAt: now,
  });
  return previous?.errorCode === code ? "repeat" : "new";
}

/**
 * Make a session's next read start from seq 0, as a forced read does: for a
 * forced sweep that owes the session a read it cannot make now (its row is
 * unreadable, or it is held back). The sweep stamps it seen, so a resume will
 * not force it either; without this the next ordinary read would find the old
 * complete cursor and skip it. Its documents stay until that read replaces them.
 */
function restartSessionCursor(db: Database, sessionScope: string): void {
  const stored = parseSessionCursor(readSyncCursor(db, sessionScope)?.value);
  if (!stored || (!stored.complete && stored.lastSeq === 0)) return;
  writeSessionCursor({ db, scopeKey: sessionScope, value: { ...stored, lastSeq: 0, complete: false } });
}

/**
 * Thrown when a forced read restarted a session's cursor while another sync of
 * the same session was reading it. The live trigger is not serialised with the
 * sweeps, so it can start from the old cursor, finish after the forced read
 * failed, and write the session back to complete: the seqs before its start
 * would never be read again, and its success would clear the forced read's mark.
 */
class SessionReadSuperseded extends Error {
  constructor(sessionKey: string) {
    super(`session_read_superseded:${sessionKey}`);
    this.name = "SessionReadSuperseded";
  }
}

/**
 * Throw SessionReadSuperseded when the session's cursor has moved back since
 * this sync last read or wrote it (`known`). Only a forced read's restart or a
 * lineage restart moves a cursor back, and either way somebody else is now
 * reading the session from the start.
 */
function assertCursorNotRestarted(
  db: Database,
  sessionScope: string,
  sessionKey: string,
  known: SessionCursorValue | null,
): void {
  if (!known) return;
  const current = parseSessionCursor(readSyncCursor(db, sessionScope)?.value);
  if (!current) return;
  if (current.lastSeq < known.lastSeq || (known.complete && !current.complete)) {
    throw new SessionReadSuperseded(sessionKey);
  }
}

/**
 * Record that the session catalogue could not be walked, so the status page
 * names it while it lasts: a catalogue page that fails ends the run, since
 * the next page's cursor comes from the one that failed. `attempts` counts the
 * runs in a row it has failed; every run tries again, and a walk that reaches
 * the end of the catalogue clears it.
 */
function recordCatalogFailure(db: Database, error: unknown): void {
  const now = new Date().toISOString();
  const previous = readIndexFailure(db, CATALOG_FAILURE_KEY);
  writeIndexFailure(db, {
    scopeKey: CATALOG_FAILURE_KEY,
    errorCode: failureCode(error),
    itemRev: null,
    attempts: (previous?.attempts ?? 0) + 1,
    firstFailedAt: previous?.firstFailedAt ?? now,
    lastFailedAt: now,
    nextRetryAt: now,
  });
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

  // A gateway that does not name the chat says nothing about it, so a mark it has stays.
  const phoneCalls = params.catalog.phoneCalls ?? stored?.phoneCalls;

  if (params.catalog.reportsRev === null) noteMissingReportsRev(params.counters);

  if (params.catalog.excluded) {
    params.counters.deleted += await deleteScopeRows({ db: params.db, scopeKey: sessionScope });
    writeSessionCursor({
      db: params.db,
      scopeKey: sessionScope,
      catalogSweepId: params.catalogSweepId,
      value: {
        version: SESSION_CURSOR_VERSION,
        indexVersion: CURRENT_INDEX_VERSION,
        lineage: params.catalog.lineage,
        rev: params.catalog.rev,
        lastSeq: 0,
        complete: true,
        excluded: true,
        title: params.catalog.title,
        publicChat: params.catalog.publicChat === true,
      },
    });
    return;
  }

  if (
    !params.forceFull &&
    stored?.complete === true &&
    stored.excluded === false &&
    stored.rev === params.catalog.rev &&
    rowsBuiltFor(stored, params.catalog) &&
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
    assertCursorNotRestarted(params.db, sessionScope, params.catalog.sessionKey, stored);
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
    rowsBuiltFor(stored, params.catalog) &&
    lineageCompatible(stored.lineage, params.catalog.lineage)
  ) {
    after = stored.lastSeq;
    lineage = stored.lineage ?? params.catalog.lineage;
  }
  let known = stored;
  if (params.forceFull) {
    // A forced read starts the session over, so say so in its cursor before
    // the first page. If this read fails, the retry is an ordinary one, and it
    // must read from seq 0 too rather than find the old complete cursor and
    // skip: that is how the backfill after the locator skew would have left a
    // session empty for good while clearing its mark.
    restartSessionCursor(params.db, sessionScope);
    known = parseSessionCursor(readSyncCursor(params.db, sessionScope)?.value);
  }

  let latestSeq = after;
  let finalRev = params.catalog.rev;
  let restarts = 0;
  // The window this read goes through whole, and every row it builds there,
  // so the rows it no longer builds can go once it has finished.
  let windowStart = after;
  const emitted = new Set<string>();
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
      windowStart = 0;
      emitted.clear();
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
    for (const document of documents) emitted.add(document.id);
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
    assertCursorNotRestarted(params.db, sessionScope, params.catalog.sessionKey, known);
    known = {
      version: SESSION_CURSOR_VERSION,
      indexVersion: CURRENT_INDEX_VERSION,
      lineage,
      rev: finalRev,
      lastSeq: latestSeq,
      complete: false,
      excluded: false,
      title: params.catalog.title,
      publicChat: params.catalog.publicChat === true,
      ...(phoneCalls ? { phoneCalls } : {}),
    };
    writeSessionCursor({ db: params.db, scopeKey: sessionScope, value: known });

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
    params.counters.deleted += await deleteSessionMessageRowsNotEmitted({
      db: params.db,
      scopeKey: sessionScope,
      lineage,
      afterSeq: windowStart,
      throughSeq: latestSeq,
      emitted,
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

  assertCursorNotRestarted(params.db, sessionScope, params.catalog.sessionKey, known);
  writeSessionCursor({
    db: params.db,
    scopeKey: sessionScope,
    catalogSweepId: params.catalogSweepId,
    value: {
      version: SESSION_CURSOR_VERSION,
      indexVersion: CURRENT_INDEX_VERSION,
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
      publicChat: params.catalog.publicChat === true,
      ...(phoneCalls ? { phoneCalls } : {}),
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
        noteSessionFailure(params.db, staleScope, failureCode(error));
        recordSyncError(params.counters, `${failureCode(error)}:${sessionKey}`);
        // As for a malformed catalogue row: the forced read it is owed starts
        // from seq 0 whenever it can next be read.
        if (params.forceFull) restartSessionCursor(params.db, staleScope);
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

/**
 * Whether the rows read so far carry what the catalogue says of the chat now:
 * its title, its public flag and, for a chat phone calls were held in, their
 * speakers. If not, the chat is read again from the start.
 */
function rowsBuiltFor(stored: SessionCursorValue, catalog: SessionCatalogEntry): boolean {
  return (
    stored.title === catalog.title &&
    (stored.publicChat ?? false) === (catalog.publicChat === true) &&
    (catalog.phoneCalls !== true || stored.phoneCalls === true)
  );
}

function parseSessionCursor(value: string | undefined): SessionCursorValue | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<SessionCursorValue>;
    if (
      parsed.version !== SESSION_CURSOR_VERSION ||
      parsed.indexVersion !== CURRENT_INDEX_VERSION ||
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
      parsed.indexVersion !== CURRENT_INDEX_VERSION ||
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
