import { getOrchestrationDb, runOrchestrationWrite, sqlParams } from "../../player-one-db/orchestration-store.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { DomainEvent, DomainEventQuery, DomainEventRecord, DomainEventSink } from "./types.js";

function rowToDomainEvent(row: Record<string, unknown>): DomainEventRecord {
  return {
    seq: Number(row.seq ?? 0),
    type: textFromUnknown(row.type ?? "job.updated") as DomainEventRecord["type"],
    scopeKey: textFromUnknown(row.scopeKey ?? ""),
    entityType: textFromUnknown(row.entityType ?? "job") as DomainEventRecord["entityType"],
    entityId: textFromUnknown(row.entityId ?? ""),
    createdAt: textFromUnknown(row.createdAt ?? ""),
    jobId: asOptionalString(row.jobId),
    workspaceId: asOptionalString(row.workspaceId),
    taskId: asOptionalString(row.taskId),
    runId: asOptionalString(row.runId),
    payload: parsePayload(row.payload),
  };
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parsePayload(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Append one event to the outbox, waiting out a competing writer off the loop.
 *
 * This is the busiest write in the product: the `sqlite-store` sink is the
 * first INLINE sink on the bus, so `publishDomainEvent` runs it synchronously
 * on the stack of whichever handler emitted the event -- every chat move,
 * every session patch, every job and workspace mutation.
 *
 * `orchestration.db` opens with `PRAGMA busy_timeout = 5000`, which is a
 * sleep-retry loop inside the C call on the thread that runs the event loop,
 * and another PROCESS can hold this file's WAL writer lock (a CLI invocation,
 * a sandboxed runtime principal, the container preflight). Left on the pragma,
 * one contended INSERT stopped the whole gateway for the length of the
 * contention: the 0.3.195 shakedown's `session_index.setProject` answered in
 * 7226 ms with `[event-loop] blocked for 6732ms` on the very next line, and
 * did so on all eight of the run's calls, on a chat with no conversation in
 * it, under load and on a quiet box alike. Reproduced against the real gateway
 * with a 3000 ms cross-process holder: a 3011 ms response, a 2898 ms block and
 * a 2780 ms readiness probe, against a probe timeout of one second.
 *
 * Through the write slot the waiting happens in JavaScript between attempts,
 * with the loop handed back. The tolerance for contention is unchanged -- the
 * budget is the same five seconds the pragma allowed, and a holder that
 * outlives it raises the same `SQLITE_BUSY`, which reaches the same
 * `[events] sink sqlite-store failed` line. The retry contract holds: this is
 * a single `INSERT`, so it takes the write lock as its first act and has
 * written nothing when it fails busy. And an UNCONTENDED write still runs
 * synchronously on the caller's stack, because `runSqliteWrite`'s first
 * attempt is before any `await`, so the ordinary path is what it always was.
 */
export async function appendDomainEvent(event: DomainEvent): Promise<number> {
  const result = await runOrchestrationWrite(
    () =>
      getOrchestrationDb()
        .prepare(
          `INSERT INTO domain_events (type, scopeKey, entityType, entityId, jobId, workspaceId, taskId, runId, payload, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.type ?? null,
          event.scopeKey ?? null,
          event.entityType ?? null,
          event.entityId ?? null,
          event.jobId ?? null,
          event.workspaceId ?? null,
          event.taskId ?? null,
          event.runId ?? null,
          event.payload ? JSON.stringify(event.payload) : null,
          event.createdAt ?? null,
        ) as { lastInsertRowid?: number | bigint },
  );

  const raw = result.lastInsertRowid;
  return typeof raw === "bigint" ? Number(raw) : (raw ?? 0);
}

export async function listDomainEventsSince(query?: DomainEventQuery): Promise<DomainEventRecord[]> {
  const db = getOrchestrationDb();
  const cursor = Number.isFinite(query?.cursor) ? Math.max(0, query?.cursor ?? 0) : 0;
  const limit = Number.isFinite(query?.limit) ? Math.min(Math.max(1, query?.limit ?? 100), 500) : 100;
  const typeList = Array.isArray(query?.types)
    ? query.types.filter((value) => typeof value === "string" && value.trim())
    : [];

  const bindings: unknown[] = [cursor];
  const conditions = ["seq > ?"];
  if (typeList.length > 0) {
    conditions.push(`type IN (${typeList.map(() => "?").join(",")})`);
    bindings.push(...typeList);
  }

  const rows = db
    .prepare(
      `SELECT *
       FROM domain_events
      WHERE ${conditions.join(" AND ")}
      ORDER BY seq ASC
      LIMIT ?`,
    )
    .all(...sqlParams(...bindings, limit)) as Record<string, unknown>[];

  return rows.map(rowToDomainEvent);
}

export async function getLatestDomainEventSeq(): Promise<number> {
  const db = getOrchestrationDb();
  const row = db.prepare("SELECT MAX(seq) as seq FROM domain_events").get() as Record<string, unknown> | undefined;
  return Number(row?.seq ?? 0);
}

/** Default number of most-recent domain_events rows to retain. */
const DEFAULT_DOMAIN_EVENT_CAP = 50_000;
/** Default protection window: never prune rows newer than this. */
const DEFAULT_DOMAIN_EVENT_MIN_AGE_MS = 60 * 60 * 1000; // 1h
/** Rows deleted per statement, with an event-loop yield between batches. */
const PRUNE_BATCH = 2_000;

function resolveCap(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const raw = process.env.PLAYER_ONE_DOMAIN_EVENT_CAP;
  const parsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return DEFAULT_DOMAIN_EVENT_CAP;
}

/**
 * Prune old domain_events so the table stays bounded.
 *
 * domain_events is a dispatched-and-done OUTBOX: consumers (UI live push,
 * search reindex) track their own `seq` cursor and consume near the head;
 * nothing replays old rows, so old rows are safe to delete. With no retention
 * the table grew unbounded (255k rows / ~76 MB on mai, ~80% transient UI-sync
 * churn) which bloated the shared orchestration DB.
 *
 * Keeps the most recent `cap` rows by `seq`, but never deletes a row newer than
 * `minAgeMs` (so a legitimate live burst above the cap is not pruned from under
 * an in-flight consumer). Deletes in chunks with a `setImmediate` yield between
 * batches so a one-time large backlog (mai's ~205k on first run) drains without
 * blocking the single event loop in one statement.
 *
 * node:sqlite DELETE has no bare LIMIT, so each batch deletes via a subquery:
 * `DELETE ... WHERE seq IN (SELECT seq ... ORDER BY seq ASC LIMIT ?)`.
 *
 * Does NOT VACUUM (VACUUM takes an exclusive lock -- a manual ops step). The
 * file shrinks via the freelist as rows are deleted; the WAL the deletes
 * generate is reclaimed by the maintenance pass's checkpoint
 * (`infra/db-maintenance/maintenance-pass.ts`), which is also the only caller
 * in production.
 *
 * @returns total rows deleted.
 */
export async function pruneDomainEvents(opts?: { cap?: number; minAgeMs?: number }): Promise<number> {
  const db = getOrchestrationDb();
  const cap = resolveCap(opts?.cap);
  const minAgeMs =
    typeof opts?.minAgeMs === "number" && Number.isFinite(opts.minAgeMs) && opts.minAgeMs >= 0
      ? opts.minAgeMs
      : DEFAULT_DOMAIN_EVENT_MIN_AGE_MS;

  const maxRow = db.prepare("SELECT MAX(seq) as seq FROM domain_events").get() as Record<string, unknown> | undefined;
  const maxSeq = Number(maxRow?.seq ?? 0);
  if (!Number.isFinite(maxSeq) || maxSeq <= cap) {
    return 0;
  }

  const cutoffSeq = maxSeq - cap;
  const cutoffIso = new Date(Date.now() - minAgeMs).toISOString();

  const stmt = db.prepare(
    `DELETE FROM domain_events
       WHERE seq IN (
         SELECT seq FROM domain_events
          WHERE seq <= ? AND createdAt < ?
          ORDER BY seq ASC
          LIMIT ?
       )`,
  );

  let total = 0;
  for (;;) {
    const result = stmt.run(...sqlParams(cutoffSeq, cutoffIso, PRUNE_BATCH)) as {
      changes?: number | bigint;
    };
    const changesRaw = result.changes;
    const changes = typeof changesRaw === "bigint" ? Number(changesRaw) : (changesRaw ?? 0);
    total += changes;
    if (changes < PRUNE_BATCH) {
      break;
    }
    // Yield the event loop between batches so a large one-time backlog drain
    // does not block the single event loop in one long statement.
    await new Promise((resolve) => setImmediate(resolve));
  }

  return total;
}

export function createDomainEventStoreSink(): DomainEventSink {
  return {
    name: "sqlite-store",
    mode: "inline",
    handle: (event) => appendDomainEvent(event).then(() => undefined),
  };
}
