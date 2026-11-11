/**
 * The stop the operator just pressed, remembered by session.
 *
 * Why this exists: when a person stops a worker, the only witness the job
 * layer ever sees is `subagent_ended`, whose vocabulary is `subagent-complete`
 * / `error` / `killed` / `reset`. Nothing in it says a person pressed Stop, so
 * the terminal release read two operator stops as workers "ending without
 * reporting" and the coordinator saved a memory note about an early-exit
 * pattern that never happened (2026-09-07, items 31 and 34 of the
 * vault-and-approvals incident).
 *
 * The transcript cannot answer instead: one of those two sessions left a
 * zero-byte transcript file, and tailing JSONL on the ending path costs more
 * than the answer is worth. The stop and the ending happen seconds apart in
 * ONE process, so the structured reason is kept here -- written where the
 * gateway queues the stop (`chat-abort-persistence.ts`, the one writer) and
 * read by the job layer's terminal release.
 *
 * Two deliberate narrowings keep a stale record from libelling a later run:
 * the read consumes, and it only answers within a short window. The record is
 * about the ending that FOLLOWS the stop, not about whatever the session goes
 * on to do.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { AbortReason } from "./abort-reason.js";

export type SessionAbortRecord = {
  /** The structured cause the gateway aborted with. */
  reason: AbortReason;
  /** The run that was stopped, so a stop that never took can be withdrawn. */
  runId: string;
  atMs: number;
};

/**
 * How long a stop still explains an ending. The gap between `chat.abort` and
 * the `subagent_ended` that follows it is seconds; two minutes is generous
 * cover for a slow unwind and short enough that a session resumed after the
 * stop is judged on its own behaviour.
 */
export const SESSION_ABORT_RECORD_WINDOW_MS = 120_000;

// The plugin loader evaluates runtime modules a second time behind the seam,
// so a module-local map would let the writer mark one instance while the
// reader held the other -- the same trap the auto-bump tracker documents.
const RECORDS: Map<string, SessionAbortRecord> = resolveGlobalSingleton(
  Symbol.for("player-one.agents.session-abort-record"),
  () => new Map<string, SessionAbortRecord>(),
);

function prune(now: number): void {
  for (const [sessionKey, record] of RECORDS) {
    if (now - record.atMs > SESSION_ABORT_RECORD_WINDOW_MS) {
      RECORDS.delete(sessionKey);
    }
  }
}

/** Remember why this session's run was aborted. Latest stop wins. */
export function recordSessionAbort(params: { sessionKey: string; runId: string; reason: AbortReason }): void {
  const sessionKey = params.sessionKey.trim();
  const runId = params.runId.trim();
  if (!sessionKey || !runId) {
    return;
  }
  const now = Date.now();
  prune(now);
  RECORDS.set(sessionKey, { reason: params.reason, runId, atMs: now });
}

/**
 * Withdraw a stop that never took effect. Keyed by run because that is what
 * the gateway knows when its abort turns out to have raced a run that had
 * already gone; a record for a DIFFERENT run on the same session stands.
 */
export function forgetSessionAbortByRun(runId: string): void {
  const normalized = runId.trim();
  if (!normalized) {
    return;
  }
  for (const [sessionKey, record] of RECORDS) {
    if (record.runId === normalized) {
      RECORDS.delete(sessionKey);
    }
  }
}

/**
 * Take the recent stop for a session, if there is one. Consuming: the ending
 * that reads it is the ending the stop explains, and a second reader asking
 * later is asking about a different run.
 */
export function takeRecentSessionAbort(
  sessionKey: string | undefined,
  options: { now?: number; maxAgeMs?: number } = {},
): SessionAbortRecord | null {
  const record = peekRecentSessionAbort(sessionKey, options);
  const key = sessionKey?.trim();
  if (key) {
    RECORDS.delete(key);
  }
  return record;
}

/**
 * Read the recent stop for a session and leave it for the reader that takes
 * it. For a second reader of the same ending: the silent-exit reminder runs
 * on the `subagent_ended` the terminal release consumes the record on.
 */
export function peekRecentSessionAbort(
  sessionKey: string | undefined,
  options: { now?: number; maxAgeMs?: number } = {},
): SessionAbortRecord | null {
  const key = sessionKey?.trim();
  const record = key ? RECORDS.get(key) : undefined;
  if (!record) {
    return null;
  }
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? SESSION_ABORT_RECORD_WINDOW_MS;
  return now - record.atMs > maxAgeMs ? null : record;
}

export const __testing = {
  reset(): void {
    RECORDS.clear();
  },
  peek(sessionKey: string): SessionAbortRecord | undefined {
    return RECORDS.get(sessionKey);
  },
};
