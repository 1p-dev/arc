import {
  IDLE_PERCENT_RANGE,
  SUMMARY_PERCENT_RANGE,
  SUMMARY_TOKENS_RANGE,
  TRIGGER_PERCENT_RANGE,
  type WholeRange,
} from "./compaction-limits";
import type {
  CompactionPatch,
  IdleSetting,
  StoredCompaction,
  SummarySetting,
  TriggerSetting,
} from "./compaction-types";

/**
 * Pure: a session's own record as the writer keeps it, and what a patch does to
 * one. The tab shows a change at once from `applyCompactionPatch` and swaps in
 * the writer's own answer when it comes, so what stays on screen is what the
 * runtime holds.
 */

export function inRange(value: unknown, range: WholeRange): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function readTrigger(value: unknown): TriggerSetting | undefined {
  if (value === "full") return "full";
  const trigger = asRecord(value);
  return trigger && inRange(trigger.percent, TRIGGER_PERCENT_RANGE) ? { percent: trigger.percent } : undefined;
}

export function readSummary(value: unknown): SummarySetting | undefined {
  const summary = asRecord(value);
  if (!summary) return undefined;
  if (inRange(summary.tokens, SUMMARY_TOKENS_RANGE)) return { tokens: summary.tokens }; // secret-scan-ok -- token count
  return inRange(summary.percent, SUMMARY_PERCENT_RANGE) ? { percent: summary.percent } : undefined;
}

function readIdle(value: unknown): IdleSetting | undefined {
  const idle = asRecord(value);
  if (!idle) return undefined;
  const read: IdleSetting = {
    ...(typeof idle.enabled === "boolean" ? { enabled: idle.enabled } : {}),
    ...(inRange(idle.percent, IDLE_PERCENT_RANGE) ? { percent: idle.percent } : {}),
  };
  return Object.keys(read).length > 0 ? read : undefined;
}

/** A stored record out of an answer: a field that does not hold a valid value is left out. */
export function readStoredCompaction(value: unknown): StoredCompaction {
  const stored = asRecord(value);
  if (!stored) return {};
  const trigger = readTrigger(stored.trigger);
  const summary = readSummary(stored.summary);
  const idle = readIdle(stored.idle);
  return {
    ...(trigger !== undefined ? { trigger } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(idle !== undefined ? { idle } : {}),
  };
}

/** What the writer will hold after this patch: a named field is set, a null one is cleared, the rest stay. */
export function applyCompactionPatch(stored: StoredCompaction, patch: CompactionPatch): StoredCompaction {
  const next: StoredCompaction = { ...stored };
  if (patch.trigger === null) delete next.trigger;
  else if (patch.trigger !== undefined) next.trigger = patch.trigger;
  if (patch.summary === null) delete next.summary;
  else if (patch.summary !== undefined) next.summary = patch.summary;
  if (patch.idle === null) {
    delete next.idle;
  } else if (patch.idle !== undefined) {
    const idle: IdleSetting = { ...next.idle };
    if (patch.idle.enabled === null) delete idle.enabled;
    else if (patch.idle.enabled !== undefined) idle.enabled = patch.idle.enabled;
    if (patch.idle.percent === null) delete idle.percent;
    else if (patch.idle.percent !== undefined) idle.percent = patch.idle.percent;
    if (Object.keys(idle).length > 0) next.idle = idle;
    else delete next.idle;
  }
  return next;
}
