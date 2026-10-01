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
  return resolveGlobalSingleton(ACCEPT_PENDING_KEY, () => new Map<string, AcceptPendingEntry>());
}

/**
 * Record that a turn has been accepted for `sessionKey` and its run (`runId`)
 * is spinning up. Last-writer-wins: a newer send on the same session supersedes
 * an older marker. The run-id-guarded `clearAcceptPending` below ensures the
 * older run's lifecycle clear cannot then wipe this newer marker.
 */
export function markAcceptPending(params: { sessionKey: string; runId: string; ttlMs?: number }): void {
  const sessionKey = params.sessionKey?.trim();
  const runId = params.runId?.trim();
  if (!sessionKey || !runId) {
    return;
  }
  const ttl = typeof params.ttlMs === "number" && params.ttlMs > 0 ? params.ttlMs : ACCEPT_PENDING_TTL_MS;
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

/**
 * How the gateway tells its web clients that a session's accept marker came or
 * went outside a run's own lifecycle frames. Installed once by the gateway's
 * agent event handler (`server-chat.ts`), which owns the `sessions.changed`
 * push; absent elsewhere (a CLI, a unit test), where marking alone is right.
 */
export type AcceptPendingAnnouncer = (params: {
  sessionKey: string;
  runId: string;
  phase: "accepted" | "settled";
}) => void;

const ANNOUNCER_KEY = Symbol.for("g1.gateway.acceptPendingAnnouncer");

function announcerSlot(): { current: AcceptPendingAnnouncer | null } {
  return resolveGlobalSingleton(ANNOUNCER_KEY, () => ({ current: null as AcceptPendingAnnouncer | null }));
}

export function setAcceptPendingAnnouncer(announcer: AcceptPendingAnnouncer | null): void {
  announcerSlot().current = announcer;
}

function announce(params: Parameters<AcceptPendingAnnouncer>[0]): void {
  try {
    announcerSlot().current?.(params);
  } catch {
    // Best-effort, like the marker itself: a failed push never fails the message.
  }
}

/**
 * An inbound channel message was accepted for `sessionKey`, and its run (to be
 * `runId`) has work to do first: the media understanding pass, the workspace
 * copy of its files, a voice note's transcription. Marks the session the way
 * an accepted web send is marked, and tells the web chat now, so the chat
 * shows the session working from the moment the message arrived rather than
 * from the moment the run began. The run's own `lifecycle:start` clears the
 * marker and carries the indicator on (`server-chat.ts`).
 */
export function announceInboundAccepted(params: { sessionKey: string; runId: string }): void {
  const sessionKey = params.sessionKey?.trim();
  const runId = params.runId?.trim();
  if (!sessionKey || !runId) {
    return;
  }
  markAcceptPending({ sessionKey, runId });
  announce({ sessionKey, runId, phase: "accepted" });
}

/**
 * The accepted message is done with its part: its run started (and cleared
 * the marker already), it was queued behind another run, it was answered
 * without one, it was dropped, or its preparation failed. Clears the marker if
 * it is still this message's, and only then tells the web chat, so a session
 * is never left looking busy by a message that started no run.
 */
export function settleInboundAccepted(params: { sessionKey: string; runId: string }): void {
  const sessionKey = params.sessionKey?.trim();
  const runId = params.runId?.trim();
  if (!sessionKey || !runId) {
    return;
  }
  const existing = store().get(sessionKey);
  if (!existing || existing.runId !== runId) {
    return;
  }
  store().delete(sessionKey);
  announce({ sessionKey, runId, phase: "settled" });
}
