// Pending-auto-bump tracker.
//
// Background: `tools_load` schedules an auto-bump continuation by calling
// `api.runtime.subagent.run` after the worker's current turn ends. The new
// run keeps the worker session alive with the freshly-loaded tools attached.
// But EasyClaw's subagent registry treats EVERY run-end as "subagent task
// completion" and posts an announce to the parent. The result: the parent
// sees a false "task completed" event whose Result block is the tools_load
// JSON. Coordinators correctly identify it as a continuation and ignore it,
// but the event still pollutes the activity log and can confuse less
// defensive consumers.
//
// This module is the signal channel between our `tools_load` (plugin side)
// and EasyClaw's `runSubagentAnnounceFlow` (G1 fork side). When tools_load
// schedules a follow-up, it marks the sessionKey here. When the follow-up
// actually starts, it clears the mark. The G1 patch reads the mark via
// `globalThis.__g1_hasAutoBumpPending` and skips the announce when a
// follow-up is in flight.
//
// Why globalThis: EasyClaw can't import from plugins (architectural
// boundary). The patch needs a runtime hook visible from both sides, and
// the gateway runs in a single process so a module-level marker works.

interface PendingEntry {
  followUpRunId?: string;
  scheduledAt: number;
}

export interface AutoContinuationPending {
  kind: "tools_load";
  continuationId: string;
  scheduledAt: number;
  expiresAt: number;
}

// EasyClaw evaluates the plugin bundle once per context (gateway methods vs
// hooks vs tools), and the globalThis function installs below are
// first-evaluation-wins closures over THESE maps. With module-local maps, a
// tools_load executing in a later evaluation marked its own instance's map
// while the installed global read the first instance's -- the fork-side
// readers (announce suppression, the voice stream continuation span) saw no
// marker at all. Anchor the maps on globalThis so every evaluation shares
// one state, same pattern as the worker-inflight tracker and the
// voice-session registry.
type AutoBumpSharedState = {
  pending: Map<string, PendingEntry>;
  autoContinuationPending: Map<string, AutoContinuationPending>;
};

const _g = globalThis as Record<string, unknown>;
const _autoBumpState: AutoBumpSharedState = (_g.__g1_autoBumpState as AutoBumpSharedState) ?? {
  pending: new Map<string, PendingEntry>(),
  autoContinuationPending: new Map<string, AutoContinuationPending>(),
};
_g.__g1_autoBumpState = _autoBumpState;

const PENDING: Map<string, PendingEntry> = _autoBumpState.pending;
const AUTO_CONTINUATION_PENDING: Map<string, AutoContinuationPending> = _autoBumpState.autoContinuationPending;
/**
 * Safety TTL so a leaked entry doesn't suppress real announces forever.
 * Sized to comfortably outlast a single LLM turn (LLM emits NO_REPLY, run
 * ends, announce check fires -- usually within seconds, but a thinking-heavy
 * turn can run a couple of minutes). The mark is normally consumed by the
 * announce check well before this; TTL only catches the case where the
 * follow-up never fires (gateway restart mid-bump, scheduling crash, etc.).
 */
const PENDING_TTL_MS = 300_000;
const AUTO_CONTINUATION_PENDING_TTL_MS = 120_000;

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
 * Explicit clear. Kept for parity; the consume-on-read in hasAutoBumpPending
 * is the normal cleanup path. Callers may invoke this on deliver failure to
 * release the mark immediately rather than waiting for TTL.
 */
export function clearAutoBumpPending(sessionKey: string): void {
  PENDING.delete(sessionKey);
}

export function markAutoContinuationPending(
  sessionKey: string,
  kind: "tools_load",
  continuationId: string,
): AutoContinuationPending {
  const scheduledAt = Date.now();
  const entry = {
    kind,
    continuationId,
    scheduledAt,
    expiresAt: scheduledAt + AUTO_CONTINUATION_PENDING_TTL_MS,
  };
  AUTO_CONTINUATION_PENDING.set(sessionKey, entry);
  return entry;
}

export function clearAutoContinuationPending(sessionKey: string, continuationId: string): void {
  const pending = AUTO_CONTINUATION_PENDING.get(sessionKey);
  if (pending?.continuationId !== continuationId) return;
  AUTO_CONTINUATION_PENDING.delete(sessionKey);
}

export function peekAutoContinuationPending(sessionKey: string): AutoContinuationPending | null {
  const entry = AUTO_CONTINUATION_PENDING.get(sessionKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    AUTO_CONTINUATION_PENDING.delete(sessionKey);
    return null;
  }
  return entry;
}

/**
 * Has the session got a pending auto-bump follow-up? Read by the G1 patch
 * via globalThis to decide whether to defer the announce.
 *
 * CONSUME-ON-READ: returning true also clears the marker. The very next
 * announce check on the same session (which will be the auto-bump follow-up's
 * own run-end) will see no marker and announce normally. This semantics
 * sidesteps a race we hit in the first version of this patch: deliver()
 * resolves microseconds after setImmediate fires (subagent.run just queues
 * and returns the runId), so a deliver().then(clear) eagerly wipes the
 * marker long before the LLM's NO_REPLY response is processed and the
 * announce check runs.
 */
export function hasAutoBumpPending(sessionKey: string): boolean {
  const entry = PENDING.get(sessionKey);
  if (!entry) return false;
  PENDING.delete(sessionKey);
  if (Date.now() - entry.scheduledAt > PENDING_TTL_MS) {
    return false;
  }
  return true;
}

/**
 * Non-consuming read. For callers that want to know "is an auto-bump
 * pending?" without affecting the announce-suppression lifecycle. Use
 * sparingly -- only consume-on-read participates in the race-free shape
 * documented above. Current consumer: silent-exit reminder, which fires
 * from `subagent_ended` BEFORE the announce check runs and must not steal
 * the marker that the announce check needs to suppress its own run.
 */
export function peekAutoBumpPending(sessionKey: string): boolean {
  const entry = PENDING.get(sessionKey);
  if (!entry) return false;
  return Date.now() - entry.scheduledAt <= PENDING_TTL_MS;
}

// Install on globalThis so the EasyClaw G1 patch can read without
// importing from plugins. Idempotent.
const g = globalThis as Record<string, unknown>;
if (typeof g.__g1_hasAutoBumpPending !== "function") {
  g.__g1_hasAutoBumpPending = hasAutoBumpPending;
}
if (typeof g.__g1_peekAutoContinuationPending !== "function") {
  g.__g1_peekAutoContinuationPending = peekAutoContinuationPending;
}
if (typeof g.__g1_clearAutoContinuationPending !== "function") {
  g.__g1_clearAutoContinuationPending = clearAutoContinuationPending;
}
