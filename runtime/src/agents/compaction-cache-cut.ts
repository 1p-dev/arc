import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "./usage.js";

// Where the history is cut for a compaction call that reuses the turn's request
// (private-repo/1p/plans/compaction-cache-reuse/sections/02-the-cut.md).
//
// The cut lands just before one of the model's replies, which is where an
// earlier request ended. Only there does the provider's cache hold the history,
// is its size the provider's own count, and is the sequence one the provider
// accepted, with every tool call followed by its result.

/** An estimated size is taken as up to 40% wrong, on the side that cuts more. */
export const CACHE_CALL_ESTIMATE_MARGIN = 1.4;
/** Where a route's cache lifetime is unknown, a request is counted on for five minutes, the shortest any known cache lasts. */
export const CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS = 5 * 60_000;
/**
 * The share of a known lifetime held back. It covers the seconds between
 * choosing the cut and the provider looking the request up, and an expiry that
 * is approximate. The age is already measured from before the request was sent:
 * pi-ai stamps a reply before it sends its request. A twentieth stays inside
 * idle's lead, a tenth of the lifetime and at least two minutes
 * (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md),
 * so a compaction idle starts at that lead is still counted on to read the cache.
 */
export const CACHE_CALL_LIFETIME_MARGIN = 0.05;
/** Slack added when a refusal's own figures move the cut. */
const REFUSAL_SLACK_TOKENS = 1_000; // secret-scan-ok -- token count

/** A cut that would keep more than this share of the conversation word for word is not worth a call. */
export const CACHE_CALL_MIN_SUMMARIZED_SHARE = 0.5;

export type CacheCallCutRefusal =
  | "no_measured_request"
  | "cache_cold"
  | "no_request_leaves_room"
  | "cut_keeps_too_much";

export type CacheCallCut =
  | {
      ok: true;
      /** Index of the first message kept word for word: the reply that followed the earlier request. */
      cutIndex: number;
      /** The provider's count of that earlier request, which is the size of everything before the cut. */
      prefixTokens: number;
      /** Whether the call is expected to read the cache: "none" where the route caches nothing. */
      expectedCache: "warm" | "none";
      /** How long ago that earlier request was sent, where its reply has a time. */
      requestAgeMs: number | undefined;
    }
  | { ok: false; reason: CacheCallCutRefusal };

/**
 * How old a measured request may be and still be counted on to be in the
 * route's cache. Undefined where the route caches nothing: nothing is read
 * either way, so no age is tested.
 */
export function cacheCallMaxRequestAgeMs(lifetime: PromptCacheLifetime): number | undefined {
  if (lifetime === "none") {
    return undefined;
  }
  if (lifetime === "unknown") {
    return CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS;
  }
  return lifetime * (1 - CACHE_CALL_LIFETIME_MARGIN);
}

/**
 * When a request sent at `startedAt` stops being counted on to be in the
 * route's cache: the one sum idle compaction arms by and the placer re-places a
 * quiet session by. `-Infinity` where the route caches nothing, which is cold
 * from the start: a move then costs nothing either way.
 */
export function requestCacheColdAt(startedAt: number, lifetime: PromptCacheLifetime): number {
  const age = cacheCallMaxRequestAgeMs(lifetime);
  return age === undefined ? Number.NEGATIVE_INFINITY : startedAt + age;
}

type MeasuredRequest = { index: number; promptTokens: number; timestamp: number | undefined };

function readRecord(message: AgentMessage): Record<string, unknown> {
  return message as unknown as Record<string, unknown>;
}

function readTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Where this generation starts: the index after the latest compaction summary,
 * and that summary's time. Sizes measured before it describe another conversation.
 */
function generationStart(messages: readonly AgentMessage[]): { index: number; since: number | undefined } {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const record = readRecord(messages[index]);
    if (record.role === "compactionSummary") {
      return { index: index + 1, since: readTimestamp(record.timestamp) };
    }
  }
  return { index: 0, since: undefined };
}

/**
 * The replies whose request size still describes the conversation as it is
 * sent now: measured on this model, in this generation, and not a failed call.
 */
function measuredRequests(
  messages: readonly AgentMessage[],
  model: { provider: string; id: string },
): MeasuredRequest[] {
  const start = generationStart(messages);
  const measured: MeasuredRequest[] = [];
  // A reply at the start would leave nothing before the cut to summarize.
  for (let index = start.index + 1; index < messages.length; index += 1) {
    const record = readRecord(messages[index]);
    if (record.role !== "assistant" || record.provider !== model.provider || record.model !== model.id) {
      continue;
    }
    if (record.stopReason === "error" || record.stopReason === "aborted") {
      continue;
    }
    const usage = record.usage && typeof record.usage === "object" ? (record.usage as UsageLike) : undefined;
    const promptTokens = derivePromptTokens(normalizeUsage(usage)); // secret-scan-ok -- token count
    if (promptTokens === undefined) {
      continue;
    }
    const timestamp = readTimestamp(record.timestamp);
    // A reply kept word for word from before the compaction still carries the
    // size of the conversation as it was then.
    if (start.since !== undefined && timestamp !== undefined && timestamp <= start.since) {
      continue;
    }
    measured.push({ index, promptTokens, timestamp });
  }
  return measured;
}

/**
 * The latest earlier request that leaves `roomTokens` of the window free, for
 * the instruction and the reply. `beforeIndex` restricts the choice to cuts
 * further back than a previous attempt's.
 */
export function selectCacheCallCut(params: {
  messages: readonly AgentMessage[];
  model: { provider: string; id: string };
  contextWindowTokens: number;
  roomTokens: number;
  now: number;
  /** How long the route's cache keeps a request (prompt-cache-lifetime.ts). */
  cacheLifetime: PromptCacheLifetime;
  beforeIndex?: number;
}): CacheCallCut {
  const measured = measuredRequests(params.messages, params.model);
  const newest = measured.at(-1);
  if (!newest) {
    return { ok: false, reason: "no_measured_request" };
  }
  const maxAgeMs = cacheCallMaxRequestAgeMs(params.cacheLifetime);
  const limit = params.contextWindowTokens - Math.max(0, Math.ceil(params.roomTokens)); // secret-scan-ok -- token count
  for (let position = measured.length - 1; position >= 0; position -= 1) {
    const candidate = measured[position];
    if (params.beforeIndex !== undefined && candidate.index >= params.beforeIndex) {
      continue;
    }
    if (candidate.promptTokens > limit) {
      continue;
    }
    const requestAgeMs = candidate.timestamp === undefined ? undefined : params.now - candidate.timestamp;
    // The cache holds this request only while it is younger than the route's
    // lifetime: an older cut would be read afresh, at more cost than the
    // separate compactor's request. A route with no cache is read afresh either way.
    if (maxAgeMs !== undefined && (requestAgeMs === undefined || requestAgeMs > maxAgeMs)) {
      return { ok: false, reason: "cache_cold" };
    }
    // A cut this far back summarizes little and keeps most of the conversation.
    if (candidate.promptTokens < newest.promptTokens * CACHE_CALL_MIN_SUMMARIZED_SHARE) {
      return { ok: false, reason: "cut_keeps_too_much" };
    }
    return {
      ok: true,
      cutIndex: candidate.index,
      prefixTokens: candidate.promptTokens, // secret-scan-ok -- token count
      expectedCache: maxAgeMs === undefined ? "none" : "warm",
      requestAgeMs,
    };
  }
  return { ok: false, reason: "no_request_leaves_room" };
}

/**
 * Room for the first attempt: the instruction, estimated and so given its
 * margin, and the reply room the session's summary size gives
 * (compaction-summary-size.ts): a ballpark for choosing the cut, never a limit.
 */
export function initialCacheCallRoom(estimatedInstructionTokens: number, replyRoomTokens: number): number {
  return (
    Math.ceil(Math.max(0, estimatedInstructionTokens) * CACHE_CALL_ESTIMATE_MARGIN) +
    Math.max(0, Math.ceil(replyRoomTokens))
  );
}

/**
 * Room for the next attempt after the provider refused the call for size, or
 * cut the reply off. A refusal that states its figures moves the room by what
 * was over; otherwise the room doubles.
 */
export function nextCacheCallRoom(params: {
  roomTokens: number;
  refusal?: { observedTokens?: number; limitTokens?: number };
}): number {
  const observed = params.refusal?.observedTokens;
  const limit = params.refusal?.limitTokens;
  if (typeof observed === "number" && typeof limit === "number" && observed > limit) {
    return params.roomTokens + (observed - limit) + REFUSAL_SLACK_TOKENS;
  }
  return params.roomTokens * 2;
}
