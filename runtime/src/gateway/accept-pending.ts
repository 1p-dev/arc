/**
 * Accept-pending run markers.
 *
 * Closes the "looks ended" gap between a chat turn being ACCEPTED and its run
 * emitting `lifecycle:start`. On the `agent` RPC path the run's AbortController
 * is only registered after the accept ack is sent, and a fresh turn is not yet
 * in the lane queue, so during that spin-up window (observed at several seconds
 * on slow tenants) all three of the activity resolver's active inputs --
 * `findActiveChatRunId`, `resolveQueuedRunPending`, `autoContinuationPending` --
 * are falsy. `resolveSessionActivity` then falls back to the PREVIOUS turn's
 * persisted status (`done`) and reports `stopped`, which the webchat reconcile
 * paths honour by clearing the run indicator -- the indicator visibly drops
 * until `lifecycle:start` finally arrives.
 *
 * This module is the single source of truth for "a turn was accepted but its
 * run has not registered yet". It is set synchronously the moment a send is
 * accepted, read by `chat.activity`, `chat.history`, and the lifecycle push
 * snapshot (all three feed `resolveSessionActivity`), and cleared the instant
 * the real run registers (`lifecycle:start`) or ends. A short TTL bounds the
 * marker so a run that is accepted but NEVER starts (hung pre-start) cannot
 * wedge the indicator "active" forever -- after the TTL the session resolves to
 * its real persisted state again, preserving the anti-stuck-spinner contract.
 *
 * State lives on `globalThis` via `resolveGlobalSingleton` so every bundled
 * copy of this module shares one map (same pattern as the command queue and the
 * embedded-runner run registry). All operations are best-effort and never throw
 * into the run path.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export interface AcceptPendingEntry {
  runId: string;
  acceptedAt: number;
  expiresAt: number;
}

/**
 * Lifetime of an accept-pending marker. Generously covers the worst observed
 * accept->lifecycle:start spin-up; a healthy run clears the marker the instant
 * it starts, so the TTL only ever bounds a run that never starts.
 */
export const ACCEPT_PENDING_TTL_MS = 20_000;

const ACCEPT_PENDING_KEY = Symbol.for("g1.gateway.acceptPending");

function store(): Map<string, AcceptPendingEntry> {
  return resolveGlobalSingleton(
    ACCEPT_PENDING_KEY,
    () => new Map<string, AcceptPendingEntry>(),
  );
}

/**
 * Record that a turn has been accepted for `sessionKey` and its run (`runId`)
 * is spinning up. Last-writer-wins: a newer send on the same session supersedes
 * an older marker. The run-id-guarded `clearAcceptPending` below ensures the
 * older run's lifecycle clear cannot then wipe this newer marker.
 */
export function markAcceptPending(params: {
  sessionKey: string;
  runId: string;
  ttlMs?: number;
}): void {
  const sessionKey = params.sessionKey?.trim();
  const runId = params.runId?.trim();
  if (!sessionKey || !runId) {
    return;
  }
  const ttl =
    typeof params.ttlMs === "number" && params.ttlMs > 0
      ? params.ttlMs
      : ACCEPT_PENDING_TTL_MS;
  const now = Date.now();
  store().set(sessionKey, { runId, acceptedAt: now, expiresAt: now + ttl });
}

/**
 * Clear the marker for `sessionKey`. When `runId` is given the marker is only
 * removed if it matches the stored run, so a stale clear for a superseded run
 * cannot wipe a newer send's marker. Omit `runId` to clear unconditionally.
 */
export function clearAcceptPending(params: { sessionKey: string; runId?: string }): void {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }
  const map = store();
  const existing = map.get(sessionKey);
  if (!existing) {
    return;
  }
  const runId = params.runId?.trim();
  if (runId && existing.runId !== runId) {
    return;
  }
  map.delete(sessionKey);
}

/**
 * Return the live marker for `sessionKey`, or null if absent or expired. Expired
 * markers are swept lazily on read (no timers), so a never-started run's marker
 * self-clears and can never out-live its TTL.
 */
export function peekAcceptPending(sessionKey: string): AcceptPendingEntry | null {
  const key = sessionKey?.trim();
  if (!key) {
    return null;
  }
  const map = store();
  const entry = map.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() >= entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry;
}
