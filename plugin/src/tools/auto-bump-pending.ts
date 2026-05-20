// Pending-auto-bump tracker.
//
// Background: `tools_load` schedules an auto-bump continuation by calling
// `api.runtime.subagent.run` after the worker's current turn ends. The new
// run keeps the worker session alive with the freshly-loaded tools attached.
// But OpenClaw's subagent registry treats EVERY run-end as "subagent task
// completion" and posts an announce to the parent. The result: the parent
// sees a false "task completed" event whose Result block is the tools_load
// JSON. Coordinators correctly identify it as a continuation and ignore it,
// but the event still pollutes the activity log and can confuse less
// defensive consumers.
//
// This module is the signal channel between our `tools_load` (plugin side)
// and OpenClaw's `runSubagentAnnounceFlow` (G1 fork side). When tools_load
// schedules a follow-up, it marks the sessionKey here. When the follow-up
// actually starts, it clears the mark. The G1 patch reads the mark via
// `globalThis.__g1_hasAutoBumpPending` and skips the announce when a
// follow-up is in flight.
//
// Why globalThis: OpenClaw can't import from plugins (architectural
// boundary). The patch needs a runtime hook visible from both sides, and
// the gateway runs in a single process so a module-level marker works.

interface PendingEntry {
  followUpRunId?: string;
  scheduledAt: number;
}

const PENDING: Map<string, PendingEntry> = new Map();
/** Safety TTL so a leaked entry doesn't suppress real announces forever. */
const PENDING_TTL_MS = 60_000;

/**
 * Mark a session as having an auto-bump follow-up scheduled. Called
 * synchronously when scheduleAutoBump fires, BEFORE the current turn's
 * run-end gets processed by the registry (which is what triggers the
 * announce check).
 */
export function markAutoBumpPending(sessionKey: string, followUpRunId?: string): void {
  PENDING.set(sessionKey, { followUpRunId, scheduledAt: Date.now() });
}

/**
 * Clear the mark. Called after the follow-up run actually starts (deliver
 * resolved) so subsequent run-ends on the session announce normally.
 */
export function clearAutoBumpPending(sessionKey: string): void {
  PENDING.delete(sessionKey);
}

/**
 * Has the session got a pending auto-bump follow-up? Read by the G1 patch
 * via globalThis to decide whether to defer the announce.
 */
export function hasAutoBumpPending(sessionKey: string): boolean {
  const entry = PENDING.get(sessionKey);
  if (!entry) return false;
  if (Date.now() - entry.scheduledAt > PENDING_TTL_MS) {
    PENDING.delete(sessionKey);
    return false;
  }
  return true;
}

// Install on globalThis so the OpenClaw G1 patch can read without
// importing from plugins. Idempotent.
const g = globalThis as Record<string, unknown>;
if (typeof g.__g1_hasAutoBumpPending !== "function") {
  g.__g1_hasAutoBumpPending = hasAutoBumpPending;
}
