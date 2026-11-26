import { IDLE_PERCENT_RANGE } from "./compaction-limits";
import { asRecord, inRange, readStoredCompaction, readSummary, readTrigger } from "./compaction-patch";
import type {
  CacheLifetime,
  CompactionDefaults,
  CompactionEffective,
  CompactionRead,
  DefaultSource,
  IdleInfo,
  IdleWhy,
  NotApplicableReason,
} from "./compaction-types";

/**
 * Maps the gateway's `sessions.compaction.get` answer to what the tab shows
 * (`CompactionRead`). The answer is the runtime's, so nothing is trusted: a
 * part that is not what it says is left out (the token figures, a check) or
 * refuses the whole answer (the defaults, the idle block), which the tab then
 * reports as a settings read that failed. The runtime's own diagnostics
 * (`trigger.reasons`) are never read: they are for logs, not for the person.
 */

const NOT_APPLICABLE: readonly NotApplicableReason[] = ["memory_session", "server_compaction", "native_mode"];
const IDLE_WHY: readonly IdleWhy[] = [
  "off",
  "chat_kind",
  "cache_none",
  "cache_unknown",
  "cache_too_short",
  "server_compaction",
  "memory_session",
  "native_mode",
  "history_limited",
];
const SOURCES: readonly DefaultSource[] = ["config", "default"];

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readDefaultSources(value: unknown): CompactionDefaults["sources"] {
  const source = asRecord(value);
  if (!source) return undefined;
  const read = (field: unknown) => SOURCES.find((candidate) => candidate === field);
  const trigger = read(source.trigger);
  const summary = read(source.summary);
  const idleEnabled = read(source.idleEnabled);
  const idlePercent = read(source.idlePercent);
  return trigger && summary && idleEnabled && idlePercent
    ? { trigger, summary, idleEnabled, idlePercent }
    : undefined;
}

function readDefaults(value: unknown): CompactionDefaults | null {
  const defaults = asRecord(value);
  if (!defaults) return null;
  const trigger = readTrigger(defaults.trigger);
  const summary = readSummary(defaults.summary);
  const idle = asRecord(defaults.idle);
  if (trigger === undefined || summary === undefined || !idle) return null;
  if (typeof idle.enabled !== "boolean" || !inRange(idle.percent, IDLE_PERCENT_RANGE)) return null;
  const sources = readDefaultSources(defaults.source);
  return {
    trigger,
    summary,
    idle: { enabled: idle.enabled, percent: idle.percent },
    ...(sources ? { sources } : {}),
  };
}

function readEffective(value: unknown): CompactionEffective | null {
  const onModel = asRecord(value);
  const trigger = asRecord(onModel?.trigger);
  const summary = asRecord(onModel?.summary);
  if (!onModel || !trigger || !summary || typeof onModel.model !== "string") return null;
  const windowSize = count(onModel.contextWindowTokens);
  const baseSize = count(onModel.basePromptTokens);
  const idleAt = count(onModel.idleThresholdTokens);
  const triggerAt = count(trigger.effectiveTokens);
  const summaryTarget = count(summary.targetTokens);
  if (
    windowSize === undefined ||
    baseSize === undefined ||
    idleAt === undefined ||
    triggerAt === undefined ||
    summaryTarget === undefined
  ) {
    return null;
  }
  const triggerAsked = count(trigger.requestedTokens);
  const triggerClamp =
    triggerAsked === undefined
      ? null
      : trigger.clamp === "raised_to_floor"
        ? ({ reason: "no_room_to_free", requestedTokens: triggerAsked } as const) // secret-scan-ok -- token count
        : trigger.clamp === "lowered_to_window"
          ? ({ reason: "past_window", requestedTokens: triggerAsked } as const) // secret-scan-ok -- token count
          : null;
  const summaryAsked = count(summary.requestedTokens) ?? summaryTarget;
  const outputLimit = count(onModel.maxOutputTokens);
  return {
    model: onModel.model,
    windowTokens: windowSize,
    baseTokens: baseSize,
    baseMeasured: onModel.basePromptMeasured === true,
    trigger: {
      tokens: triggerAt,
      clamp: triggerClamp,
      impossible: trigger.impossible === "base_prompt_exceeds_model_window",
    },
    summary: {
      tokens: summaryTarget, // secret-scan-ok -- token count
      clamp:
        summary.cappedByOutputLimit === true
          ? { reason: "model_output_limit", requestedTokens: summaryAsked, outputLimitTokens: outputLimit ?? null } // secret-scan-ok -- token count
          : null,
    },
    idleThresholdTokens: idleAt,
  };
}

function readCacheLifetime(value: unknown): CacheLifetime {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return { kind: "ms", ms: value };
  return value === "none" ? { kind: "none" } : { kind: "unknown" };
}

function readIdle(value: unknown): IdleInfo | null {
  const idle = asRecord(value);
  if (!idle || typeof idle.applies !== "boolean") return null;
  const why: IdleWhy | null = idle.applies ? null : (IDLE_WHY.find((candidate) => candidate === idle.reason) ?? "other");
  const next = asRecord(idle.nextCheck);
  const last = asRecord(idle.lastCheck);
  const lastRequest = asRecord(idle.lastRequest);
  const route = asRecord(idle.route);
  const nextAt = count(next?.at);
  const lastAt = count(last?.at);
  return {
    applies: idle.applies,
    why,
    cacheLifetime: readCacheLifetime(idle.cacheLifetime),
    route:
      typeof route?.provider === "string" && typeof route.model === "string" && route.model.trim()
        ? { provider: route.provider, model: route.model }
        : null,
    minimumCacheLifetimeMs: count(idle.minimumCacheLifetimeMs) ?? 0,
    hasLastRequest: count(lastRequest?.startedAt) !== undefined,
    lastRequestStartedAt: count(lastRequest?.startedAt) ?? null,
    lastRequestPromptTokens: count(lastRequest?.promptTokens) ?? null, // secret-scan-ok -- token count
    nextCheckAt: nextAt ?? null,
    lastCheck:
      last && lastAt !== undefined && (last.outcome === "compacted" || last.outcome === "skipped")
        ? { at: lastAt, outcome: last.outcome }
        : null,
  };
}

/** The answer as the tab shows it, or null when it is not the answer the tab can read. */
export function readCompactionAnswer(payload: unknown): CompactionRead | null {
  const answer = asRecord(payload);
  if (!answer || answer.ok === false || typeof answer.applies !== "boolean") return null;
  const defaults = readDefaults(answer.defaults);
  const idle = readIdle(answer.idle);
  if (!defaults || !idle) return null;
  return {
    stored: readStoredCompaction(answer.stored),
    defaults,
    applies: answer.applies,
    whyNotApplicable: answer.applies
      ? null
      : (NOT_APPLICABLE.find((candidate) => candidate === answer.notApplicableReason) ?? null),
    effective: readEffective(answer.onModel),
    idle,
  };
}
