import { randomUUID } from "node:crypto";
import { renderExecApprovalRequestForClients } from "../infra/exec-approval-client-payload.js";
import type {
  ExecApprovalDecision,
  ExecApprovalRequestPayload as InfraExecApprovalRequestPayload,
} from "../infra/exec-approvals.js";

// Grace period to keep resolved entries for late awaitDecision calls
const RESOLVED_ENTRY_GRACE_MS = 15_000;

/**
 * How long an expired approval keeps its NAME after the record itself is gone.
 *
 * The record leaves the pending map fifteen seconds after it expires, so a
 * click on a card that expired minutes ago used to be indistinguishable from a
 * click on an id that never existed: both answered "unknown or expired approval
 * id", and the operator saw "Failed to submit approval" (2026-09-07, item 30 of
 * the incident report -- the click landed 29 minutes after the prompts expired).
 *
 * The ledger below keeps the instant it expired and the copy of the request
 * that may leave the gateway, so the resolve path can tell the operator WHICH
 * it was and `exec.approval.list` can still show it. One hour, matching the
 * window the operator's list keeps an expired entry visible: a card a person
 * can still see is a card the gateway can still name.
 *
 * The stored copy is the rendered, publishable one, never the record the
 * gateway executes from. Nothing here outlives the hour, and the raw request
 * leaves with the pending entry.
 */
const EXPIRED_ENTRY_RETENTION_MS = 60 * 60 * 1000;

export type ExecApprovalRequestPayload = InfraExecApprovalRequestPayload;

export type ExecApprovalRecord = {
  id: string;
  request: ExecApprovalRequestPayload;
  createdAtMs: number;
  expiresAtMs: number;
  // Caller metadata (best-effort). Used to prevent other clients from replaying an approval id.
  requestedByConnId?: string | null;
  requestedByDeviceId?: string | null;
  requestedByClientId?: string | null;
  resolvedAtMs?: number;
  decision?: ExecApprovalDecision;
  resolvedBy?: string | null;
};

type PendingEntry = {
  record: ExecApprovalRecord;
  resolve: (decision: ExecApprovalDecision | null) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  promise: Promise<ExecApprovalDecision | null>;
};

export type ExecApprovalIdLookupResult =
  | { kind: "exact" | "prefix"; id: string }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "none" };

/**
 * The shortest id prefix a lookup accepts (T-1207): the 8-character slug the
 * chat card tells the operator to type (`createApprovalSlug`). Below it a
 * prefix of a random id was a guess, and `/approve 0` to `/approve f` found a
 * lone card in 16 tries; 8 hex characters is 2^32. A whole id shorter than
 * this still matches exactly.
 */
export const EXEC_APPROVAL_MIN_PREFIX_LENGTH = 8;

export type ExecApprovalExpiredLookup = {
  id: string;
  expiredAtMs: number;
  /** A take-on card the previous process left waiting when it restarted (`rememberDroppedOnRestart`). */
  restarted?: true;
};

/**
 * An approval nobody answered, as the operator's list shows it. Finding 3 of
 * the 0.3.206 integration probe: `exec.approval.list` mapped `listPending()`
 * alone, so two minutes after a card expired the snapshot was `[]` and a reload
 * -- or a second browser, or an operator arriving after the fact -- saw nothing
 * at all. That is precisely the "the agent says it asked me and I never saw a
 * prompt" case the visible window was written for.
 */
export type ExecApprovalExpiredRecord = {
  id: string;
  request: ExecApprovalRequestPayload;
  createdAtMs: number;
  expiresAtMs: number;
  expiredAtMs: number;
};

export class ExecApprovalManager {
  private pending = new Map<string, PendingEntry>();

  /** id -> the expired entry. Insertion order is expiry order, so the prune
   *  can stop at the first entry still inside the window. */
  private expiredAt = new Map<string, ExecApprovalExpiredRecord>();

  /** id -> when boot found it: take-on cards dropped by a restart (`take-on-card-restart.ts`), never listed. */
  private droppedOnRestart = new Map<string, number>();

  /**
   * Record a take-on card that was waiting when the previous process stopped: its id answers a late Yes as expired
   * during a restart for as long as expired cards are retained. Its chat entry is closed by the boot sweep.
   */
  rememberDroppedOnRestart(id: string, atMs: number): void {
    const normalized = id.trim();
    if (!normalized || !Number.isFinite(atMs)) {
      return;
    }
    this.pruneExpired();
    this.droppedOnRestart.set(normalized, atMs);
  }

  create(request: ExecApprovalRequestPayload, timeoutMs: number, id?: string | null): ExecApprovalRecord {
    const now = Date.now();
    const resolvedId = id && id.trim().length > 0 ? id.trim() : randomUUID();
    const record: ExecApprovalRecord = {
      id: resolvedId,
      request,
      createdAtMs: now,
      expiresAtMs: now + timeoutMs,
    };
    return record;
  }

  /**
   * Register an approval record and return a promise that resolves when the decision is made.
   * This separates registration (synchronous) from waiting (async), allowing callers to
   * confirm registration before the decision is made.
   */
  register(record: ExecApprovalRecord, timeoutMs: number): Promise<ExecApprovalDecision | null> {
    const existing = this.pending.get(record.id);
    if (existing) {
      // Idempotent: return existing promise if still pending
      if (existing.record.resolvedAtMs === undefined) {
        return existing.promise;
      }
      // Already resolved - don't allow re-registration
      throw new Error(`approval id '${record.id}' already resolved`);
    }
    let resolvePromise: (decision: ExecApprovalDecision | null) => void;
    let rejectPromise: (err: Error) => void;
    const promise = new Promise<ExecApprovalDecision | null>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // Create entry first so we can capture it in the closure (not re-fetch from map)
    const entry: PendingEntry = {
      record,
      resolve: resolvePromise!,
      reject: rejectPromise!,
      timer: null as unknown as ReturnType<typeof setTimeout>,
      promise,
    };
    entry.timer = setTimeout(() => {
      this.expire(record.id);
    }, timeoutMs);
    this.pending.set(record.id, entry);
    return promise;
  }

  /**
   * @deprecated Use register() instead for explicit separation of registration and waiting.
   */
  async waitForDecision(record: ExecApprovalRecord, timeoutMs: number): Promise<ExecApprovalDecision | null> {
    return this.register(record, timeoutMs);
  }

  resolve(recordId: string, decision: ExecApprovalDecision, resolvedBy?: string | null): boolean {
    const pending = this.pending.get(recordId);
    if (!pending) {
      return false;
    }
    // Prevent double-resolve (e.g., if called after timeout already resolved)
    if (pending.record.resolvedAtMs !== undefined) {
      return false;
    }
    clearTimeout(pending.timer);
    pending.record.resolvedAtMs = Date.now();
    pending.record.decision = decision;
    pending.record.resolvedBy = resolvedBy ?? null;
    // Resolve the promise first, then delete after a grace period.
    // This allows in-flight awaitDecision calls to find the resolved entry.
    pending.resolve(decision);
    setTimeout(() => {
      // Only delete if the entry hasn't been replaced
      if (this.pending.get(recordId) === pending) {
        this.pending.delete(recordId);
      }
    }, RESOLVED_ENTRY_GRACE_MS);
    return true;
  }

  expire(recordId: string, resolvedBy?: string | null): boolean {
    const pending = this.pending.get(recordId);
    if (!pending) {
      return false;
    }
    if (pending.record.resolvedAtMs !== undefined) {
      return false;
    }
    clearTimeout(pending.timer);
    const expiredAtMs = Date.now();
    pending.record.resolvedAtMs = expiredAtMs;
    pending.record.decision = undefined;
    pending.record.resolvedBy = resolvedBy ?? null;
    this.rememberExpired(pending.record, expiredAtMs);
    pending.resolve(null);
    setTimeout(() => {
      if (this.pending.get(recordId) === pending) {
        this.pending.delete(recordId);
      }
    }, RESOLVED_ENTRY_GRACE_MS);
    return true;
  }

  getSnapshot(recordId: string): ExecApprovalRecord | null {
    const entry = this.pending.get(recordId);
    return entry?.record ?? null;
  }

  /**
   * The approvals that expired inside the retention window, oldest first. The
   * list method publishes these beside the pending ones, marked, so a reload
   * and the chat tell the same story.
   */
  listExpired(): ExecApprovalExpiredRecord[] {
    this.pruneExpired();
    return [...this.expiredAt.values()]
      .toSorted((left, right) => left.createdAtMs - right.createdAtMs)
      .map((record) => ({ ...record, request: structuredClone(record.request) }));
  }

  listPending(): ExecApprovalRecord[] {
    const now = Date.now();
    return [...this.pending.values()]
      .map((entry) => entry.record)
      .filter((record) => record.resolvedAtMs === undefined && record.expiresAtMs > now)
      .toSorted((left, right) => left.createdAtMs - right.createdAtMs)
      .map((record) => ({
        ...record,
        request: structuredClone(record.request),
      }));
  }

  consumeAllowOnce(recordId: string): boolean {
    const entry = this.pending.get(recordId);
    if (!entry) {
      return false;
    }
    const record = entry.record;
    if (record.decision !== "allow-once") {
      return false;
    }
    // One-time approvals must be consumed atomically so the same runId
    // cannot be replayed during the resolved-entry grace window.
    record.decision = undefined;
    return true;
  }

  /**
   * Wait for decision on an already-registered approval.
   * Returns the decision promise if the ID is pending, null otherwise.
   */
  awaitDecision(recordId: string): Promise<ExecApprovalDecision | null> | null {
    const entry = this.pending.get(recordId);
    return entry?.promise ?? null;
  }

  lookupPendingId(input: string): ExecApprovalIdLookupResult {
    const normalized = input.trim();
    if (!normalized) {
      return { kind: "none" };
    }

    const exact = this.pending.get(normalized);
    if (exact) {
      return exact.record.resolvedAtMs === undefined ? { kind: "exact", id: normalized } : { kind: "none" };
    }

    if (normalized.length < EXEC_APPROVAL_MIN_PREFIX_LENGTH) {
      return { kind: "none" };
    }
    const lowerPrefix = normalized.toLowerCase();
    const matches: string[] = [];
    for (const [id, entry] of this.pending.entries()) {
      if (entry.record.resolvedAtMs !== undefined) {
        continue;
      }
      if (id.toLowerCase().startsWith(lowerPrefix)) {
        matches.push(id);
      }
    }

    if (matches.length === 1) {
      return { kind: "prefix", id: matches[0] };
    }
    if (matches.length > 1) {
      return { kind: "ambiguous", ids: matches };
    }
    return { kind: "none" };
  }

  /**
   * The same id lookup against the expired ledger, for a caller that already
   * has "none" from `lookupPendingId` and has to say WHY. Exact match first,
   * then a unique prefix, on the same case-insensitive rule as the pending
   * lookup; an ambiguous prefix is no answer, so it reads as unknown.
   */
  lookupExpiredId(input: string): ExecApprovalExpiredLookup | null {
    const normalized = input.trim();
    if (!normalized) {
      return null;
    }
    this.pruneExpired();

    const exact = this.expiredAt.get(normalized);
    if (exact !== undefined) {
      return { id: normalized, expiredAtMs: exact.expiredAtMs };
    }
    const dropped = this.droppedOnRestart.get(normalized);
    if (dropped !== undefined) {
      return { id: normalized, expiredAtMs: dropped, restarted: true };
    }

    if (normalized.length < EXEC_APPROVAL_MIN_PREFIX_LENGTH) {
      return null;
    }
    const lowerPrefix = normalized.toLowerCase();
    let match: ExecApprovalExpiredLookup | null = null;
    for (const [id, entry] of this.expiredAt.entries()) {
      if (!id.toLowerCase().startsWith(lowerPrefix)) {
        continue;
      }
      if (match) {
        return null;
      }
      match = { id, expiredAtMs: entry.expiredAtMs };
    }
    for (const [id, atMs] of this.droppedOnRestart.entries()) {
      if (!id.toLowerCase().startsWith(lowerPrefix)) {
        continue;
      }
      if (match) {
        return null;
      }
      match = { id, expiredAtMs: atMs, restarted: true };
    }
    return match;
  }

  private rememberExpired(record: ExecApprovalRecord, expiredAtMs: number): void {
    this.pruneExpired(expiredAtMs);
    this.expiredAt.set(record.id, {
      id: record.id,
      // The publishable copy, taken here rather than at read time: the raw
      // request goes when the pending entry does.
      request: renderExecApprovalRequestForClients(structuredClone(record.request)),
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
      expiredAtMs,
    });
  }

  private pruneExpired(now = Date.now()): void {
    const cutoff = now - EXPIRED_ENTRY_RETENTION_MS;
    for (const [id, atMs] of this.droppedOnRestart.entries()) {
      if (atMs <= cutoff) {
        this.droppedOnRestart.delete(id);
      }
    }
    for (const [id, entry] of this.expiredAt.entries()) {
      if (entry.expiredAtMs > cutoff) {
        break;
      }
      this.expiredAt.delete(id);
    }
  }
}
