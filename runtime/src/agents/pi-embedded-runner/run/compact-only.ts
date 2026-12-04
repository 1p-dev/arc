import type { CompactionCallUsage } from "../../compaction-cache-call.js";
import type { CompactionAutoCause, CompactionRequestSource } from "../../compaction-status.js";

/**
 * A run that only compacts
 * (private-repo/1p/plans/session-compaction-strategies/sections/05-outside-a-live-turn.md).
 *
 * The run starts as the session's next turn would and goes through every step
 * of an attempt up to the model call: the system prompt, the tools, the tool
 * choice, the thinking level and the messages rebuilt from the transcript. In
 * place of the model call it makes the compaction call, which is the turn's own
 * request cut at the end of the latest request the provider measured, with the
 * compaction instruction last. Nothing before the instruction differs from
 * what the last turn sent, so the provider reads it from its cache.
 *
 * It writes no input entry, sends no reply and nothing to any channel: it takes
 * none of a turn's delivery callbacks. It is queued on the session's lane as a
 * turn is, and is closed to mid-turn messages, so a message that arrives while
 * it runs waits and takes a turn of its own after it. Once the summary is
 * stored it ends; it never resumes a turn.
 */
export type CompactOnlyRunRequest = {
  /** The episode the compaction service latched for this request (`latchCompactionRequest`). */
  operationId: string;
  /** Who asked, recorded on the episode's `requested` entry, which the store writes after the call. */
  requestSource: CompactionRequestSource;
  /** An opaque requester id where there is one. */
  requestedBy?: string;
  /** With `auto`: why the runtime asked (the trigger at a turn's end, idle), recorded on the same entry. */
  autoCause?: CompactionAutoCause;
  /** Pin ids confirmed at the `oc_subagents compact` gate for an agent-asked compaction. */
  confirmedPins?: readonly string[];
  /**
   * Compact on the run's own provider, model and account, or not at all: no
   * other model, and no other account of the provider. Idle compacts where the
   * cache is and nowhere else, since nothing would be read elsewhere.
   */
  onlyRoute?: boolean;
};

/** Why a run that only compacts made no compaction. */
export type CompactOnlySkipReason =
  /** `onlyRoute`, and the run would have used another model or account. */
  | "route_unavailable"
  /** The session's compaction is not Player One's to make here (its mode, its engine, an Engram session). */
  | "unavailable"
  /** The run is shown less than the whole history (a channel's history limit), so a summary would not cover it. */
  | "history_limited"
  /** The compaction call declined or failed; the seam logged why. */
  | "call_not_made"
  /** The summary was made, and storing it compacted nothing. */
  | "not_stored"
  /** The run threw before its outcome: no account for the route, a lane withdrawn. */
  | "run_failed"
  /**
   * The last turn names another place than the session's live row gives (its
   * transcript, workspace or agent directory), or the session has no row: no
   * run was started (run/session-turn-place.ts).
   */
  | "last_turn_refused";

export type CompactOnlyOutcome =
  | { compacted: true; tokensAfter?: number; usage?: CompactionCallUsage }
  | { compacted: false; reason: CompactOnlySkipReason; detail?: string };

/**
 * Pure. Whether the attempt may make the compaction call for a run that only
 * compacts, and the reason it may not. The same conditions hold the call back
 * inside a turn (attempt.ts), except that a run that only compacts has no
 * reply of its own to judge.
 */
export function decideCompactOnlyCall(params: {
  /** Player One's scheduler and boundaries exist for this session. */
  managed: boolean;
  historyLimited: boolean;
  sidekickEntriesHidden: boolean;
}): { call: true } | { call: false; reason: CompactOnlySkipReason } {
  if (!params.managed) {
    return { call: false, reason: "unavailable" };
  }
  if (params.historyLimited || params.sidekickEntriesHidden) {
    return { call: false, reason: "history_limited" };
  }
  return { call: true };
}

/**
 * Pure. Whether a run that only compacts may go on to its attempt once the run
 * has resolved its model and account. With `onlyRoute`, a hook that moved the
 * model, or an account the run chose in place of the one asked for (a pin
 * yields to a cooled account), refuses: the cache is on the route asked for.
 * An engine that owns compaction makes its own summary, which the call's
 * checkpoint cannot be handed to.
 */
export function decideCompactOnlyRoute(params: {
  onlyRoute: boolean;
  asked: { provider?: string; model?: string; authProfileId?: string };
  resolved: { provider: string; model: string; authProfileId?: string };
  engineOwnsCompaction: boolean;
}): CompactOnlyOutcome | undefined {
  if (params.engineOwnsCompaction) {
    return { compacted: false, reason: "unavailable", detail: "engine_owns_compaction" };
  }
  if (!params.onlyRoute) {
    return undefined;
  }
  const { asked, resolved } = params;
  const sameProvider = !asked.provider || asked.provider.trim().toLowerCase() === resolved.provider.toLowerCase();
  const sameModel = !asked.model || asked.model.trim() === resolved.model;
  if (!sameProvider || !sameModel) {
    return { compacted: false, reason: "route_unavailable", detail: "model_moved" };
  }
  const askedAccount = asked.authProfileId?.trim();
  // Asked for no account while the run chose one: the cache's account is not known, so any account could be spent on
  // (part 6, detail.md section 6 gap 2). A route with no accounts at all (an env key) has nothing to mismatch.
  if (!askedAccount && resolved.authProfileId) {
    return { compacted: false, reason: "route_unavailable", detail: "account_unknown" };
  }
  if (askedAccount && askedAccount !== resolved.authProfileId) {
    return { compacted: false, reason: "route_unavailable", detail: "account_unavailable" };
  }
  return undefined;
}

/** The compaction trigger a run that only compacts records: asked for, not forced by size. */
export const COMPACT_ONLY_TRIGGER = "manual";
