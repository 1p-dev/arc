import type { SessionLastRequest } from "../config/sessions/types.js";
import { cacheCallMaxRequestAgeMs } from "./compaction-cache-cut.js";
import type { IdleLastCheck, IdleNextCheck, IdleNotApplicableReason } from "./compaction-idle.js";
import type { SessionCompactionOutcome, SessionCompactionRequest } from "./compaction-request.js";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";
import type { SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";

// The idle timer's decisions
// (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-timer).
// Every function here is pure, with the clock handed in: the timer service
// (gateway/idle-compaction.ts) gathers the facts from the session's row and
// the configuration, asks these, and performs what they answer.

const MINUTE_MS = 60_000;

/** The check fires this share of the route's cache lifetime before the cache's end. */
export const IDLE_CHECK_LEAD_SHARE = 0.1;
/** And never less than this before it. */
export const IDLE_CHECK_MINIMUM_LEAD_MS = 2 * MINUTE_MS;

/** Pure. How long before the cache's end the check fires: 6 minutes on a one-hour route, 3 on a thirty-minute one. */
export function idleCheckLeadMs(lifetimeMs: number): number {
  return Math.max(lifetimeMs * IDLE_CHECK_LEAD_SHARE, IDLE_CHECK_MINIMUM_LEAD_MS);
}

/** What one decision reads about a session, from its row and its settings read (compaction-settings-read.ts). */
export type IdleCheckFacts = {
  /** Whether idle applies, judged on the route of the last request, and the first reason it does not. */
  applies: boolean;
  reason?: IdleNotApplicableReason | "memory_session";
  /** That route's cache lifetime. */
  cacheLifetime: PromptCacheLifetime;
  /** The idle threshold on that route's window, counted above the base. */
  thresholdTokens?: number;
  /** The session's last measured request, as its row stores it. */
  lastRequest?: Pick<SessionLastRequest, "startedAt" | "promptTokens">;
};

export type IdleNotArmedReason =
  | IdleNotApplicableReason
  | "memory_session"
  /** No measured request on the row for its current transcript. */
  | "no_last_request"
  | "under_threshold"
  /** The request is older than the cut counts on: a compaction now would read nothing from the cache. */
  | "cache_cold";

export type IdleCheckPlan = ({ arm: true } & IdleNextCheck) | { arm: false; reason: IdleNotArmedReason };

/**
 * Pure. Whether to arm the session's check and when it fires. Armed only where
 * idle applies and the last measured request is at or over the threshold, as
 * the trigger counts it. It fires a lead before the cache's end, or at once
 * when that time has passed and the request is still young enough for the cut
 * (a gateway restart in between); past that the cache is cold, and nothing is
 * armed. The cut's own age (`cacheCallMaxRequestAgeMs`) decides cold, so a
 * check this arms is never declined by the call as cold when it fires on time.
 */
export function planIdleCheck(facts: IdleCheckFacts, now: number): IdleCheckPlan {
  if (!facts.applies) {
    return { arm: false, reason: facts.reason ?? "off" };
  }
  const request = facts.lastRequest;
  if (!request || facts.thresholdTokens === undefined) {
    return { arm: false, reason: "no_last_request" };
  }
  if (request.promptTokens < facts.thresholdTokens) {
    return { arm: false, reason: "under_threshold" };
  }
  const lifetime = facts.cacheLifetime;
  if (typeof lifetime !== "number") {
    return { arm: false, reason: lifetime === "none" ? "cache_none" : "cache_unknown" };
  }
  const coldAt = request.startedAt + (cacheCallMaxRequestAgeMs(lifetime) ?? lifetime);
  if (!Number.isFinite(now) || now >= coldAt) {
    return { arm: false, reason: "cache_cold" };
  }
  const dueAt = request.startedAt + lifetime - idleCheckLeadMs(lifetime);
  return { arm: true, at: Math.max(dueAt, now), lastRequestStartedAt: request.startedAt };
}

export type IdleSkipReason =
  | IdleNotArmedReason
  /** The row's last request is not the one the check was armed for. */
  | "request_changed"
  /** The transcript holds a compaction made since the request: compacting again would repeat it. */
  | "compacted_since"
  /** The transcript's end could not be read, so whether it was compacted since is not known. */
  | "transcript_unread"
  | "no_session";

/** What the transcript's end says about a compaction since the last request (compaction-idle-transcript.ts). */
export type CompactedSince = boolean | "unknown";

/**
 * Pure. Whether the check that fires now compacts. The row must still hold
 * the request it was armed for, idle must still apply over the threshold with
 * the cache warm, and the transcript must hold no compaction made since that
 * request: a compaction never moves the stored request, so without this a
 * session compacted at its trigger, or by "Compact now", would be compacted
 * again. Whether a turn or a compaction is under way is the compaction
 * service's to answer, when it is asked (compaction-request.ts).
 */
export function judgeIdleCheck(params: {
  now: number;
  armedFor: number;
  facts: IdleCheckFacts;
  compactedSince: CompactedSince;
}): { compact: true } | { compact: false; reason: IdleSkipReason } {
  const request = params.facts.lastRequest;
  if (!request) {
    return { compact: false, reason: "no_last_request" };
  }
  if (request.startedAt !== params.armedFor) {
    return { compact: false, reason: "request_changed" };
  }
  const plan = planIdleCheck(params.facts, params.now);
  if (!plan.arm) {
    return { compact: false, reason: plan.reason };
  }
  if (params.compactedSince === "unknown") {
    return { compact: false, reason: "transcript_unread" };
  }
  return params.compactedSince ? { compact: false, reason: "compacted_since" } : { compact: true };
}

/**
 * Pure. The compaction idle asks for: on the model and account of the last
 * reply, where the cache is, and no other; never joining a turn; repeating
 * the turn stored with that request. No fallback is given with it, so any
 * failure is a skip that writes nothing to the chat.
 */
export function idleCompactionRequest(params: {
  sessionKey: string;
  sessionId: string;
  turn: SessionLastTurn;
  request: Pick<SessionLastRequest, "provider" | "model" | "authProfileId">;
}): SessionCompactionRequest {
  const { request } = params;
  return {
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    source: "auto",
    autoCause: "idle",
    turn: params.turn,
    route: {
      provider: request.provider,
      model: request.model,
      ...(request.authProfileId ? { authProfileId: request.authProfileId } : {}),
    },
    onlyRoute: true,
    joinRunningTurn: false,
  };
}

/** Pure. The last check as the read shows it, from what the compaction service answered. */
export function idleCheckFromOutcome(outcome: SessionCompactionOutcome, at: number): IdleLastCheck {
  switch (outcome.status) {
    case "compacted":
      return { at, outcome: "compacted" };
    case "joined":
      return { at, outcome: "skipped", reason: "compaction_under_way" };
    case "joined_turn":
      return { at, outcome: "skipped", reason: "turn_under_way" };
    case "not_compacted":
      return { at, outcome: "skipped", reason: outcome.reason };
  }
}
