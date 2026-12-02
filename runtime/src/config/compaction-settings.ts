// The one shape of a session's compaction settings
// (private-repo/1p/plans/session-compaction-strategies/sections/02-settings.md).
// The configuration's default (`agents.defaults.compaction`), the session's own
// value, `sessions.patch`, the agent's tool and a sub-agent's creation all carry
// these three fields. The ranges here are the only check a value gets: a
// combination that cannot work is clamped by the boundary resolver, never refused.

/** When a session compacts: only once a request no longer fits, or once the conversation passes a share of the room above the base prompt. */
export type CompactionTriggerSetting = "full" | { percent: number };

/** The size the summary is asked to be: a number of tokens, or a share of the whole window. */
export type CompactionSummarySetting = { tokens: number } | { percent: number };

/** Whether the session compacts while idle, and past what share of the room above the base prompt. */
export type CompactionIdleSetting = { enabled?: boolean; percent?: number };

export type CompactionSettings = {
  trigger?: CompactionTriggerSetting;
  summary?: CompactionSummarySetting;
  idle?: CompactionIdleSetting;
};

/** A change to a session's settings: a field it names is set, a field set to null goes back to the default, and null clears them all. */
export type CompactionSettingsPatch = {
  trigger?: CompactionTriggerSetting | null;
  summary?: CompactionSummarySetting | null;
  idle?: { enabled?: boolean | null; percent?: number | null } | null;
} | null;

type IntegerRange = { readonly min: number; readonly max: number };

export const COMPACTION_TRIGGER_PERCENT_RANGE: IntegerRange = { min: 1, max: 100 };
export const COMPACTION_SUMMARY_PERCENT_RANGE: IntegerRange = { min: 1, max: 50 };
export const COMPACTION_SUMMARY_TOKENS_RANGE: IntegerRange = { min: 1, max: 1_000_000 };
export const COMPACTION_IDLE_PERCENT_RANGE: IntegerRange = { min: 1, max: 100 };

/** Built-in defaults, for a field neither the session nor the configuration sets. */
export const DEFAULT_COMPACTION_TRIGGER: CompactionTriggerSetting = { percent: 95 };
export const DEFAULT_COMPACTION_SUMMARY_TOKENS = 10_000; // secret-scan-ok -- token count
export const DEFAULT_COMPACTION_SUMMARY: CompactionSummarySetting = { tokens: DEFAULT_COMPACTION_SUMMARY_TOKENS }; // secret-scan-ok -- token count
/**
 * Idle compacts (summarises) past 30% of the room above the base prompt: Frank,
 * 2026-11-27 00:40, "Yes, at 30%", with idle summarising the default mode for
 * a person's chats (A-1127-03). It was 60% from 2026-11-13 (raised from 40),
 * which left most chats under it, so they went cold instead.
 */
export const DEFAULT_COMPACTION_IDLE_PERCENT = 30;
/**
 * An arc's operator chat holds intent across every division and stays light by
 * design, so idle compaction waits until 60% of the room above the base prompt
 * rather than 30% (Frank, 2026-11-28: "no, arc main operator chats should
 * default to 60%").
 */
export const DEFAULT_ARC_OPERATOR_COMPACTION_IDLE_PERCENT = 60;
/**
 * Every lead, worker and helper an arc starts gets idle compaction on at 35%
 * of the room above the base prompt by default (Frank, 26 Nov 2026), stamped
 * when its parentage is first recorded unless the caller or the operator's
 * configuration sets idle compaction otherwise.
 */
export const DEFAULT_ARC_CHILD_COMPACTION_IDLE_PERCENT = 35;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isIntegerIn(value: unknown, range: IntegerRange): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

export function readCompactionTrigger(value: unknown): CompactionTriggerSetting | undefined {
  if (value === "full") {
    return "full";
  }
  return isRecord(value) && isIntegerIn(value.percent, COMPACTION_TRIGGER_PERCENT_RANGE)
    ? { percent: value.percent }
    : undefined;
}

export function readCompactionSummary(value: unknown): CompactionSummarySetting | undefined {
  if (!isRecord(value) || ("tokens" in value && "percent" in value)) {
    return undefined;
  }
  if (isIntegerIn(value.tokens, COMPACTION_SUMMARY_TOKENS_RANGE)) {
    return { tokens: value.tokens }; // secret-scan-ok -- token count
  }
  return isIntegerIn(value.percent, COMPACTION_SUMMARY_PERCENT_RANGE) ? { percent: value.percent } : undefined;
}

export function readCompactionIdle(value: unknown): CompactionIdleSetting | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const idle: CompactionIdleSetting = {
    ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}),
    ...(isIntegerIn(value.percent, COMPACTION_IDLE_PERCENT_RANGE) ? { percent: value.percent } : {}),
  };
  return Object.keys(idle).length > 0 ? idle : undefined;
}

/**
 * The three settings out of a stored record: the configuration's compaction
 * block or a session's own. A field that does not hold a valid value is left
 * out, so a record written under other ranges takes the default rather than
 * breaking a turn. Undefined when no field is set.
 */
export function readCompactionSettings(value: unknown): CompactionSettings | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const trigger = readCompactionTrigger(value.trigger);
  const summary = readCompactionSummary(value.summary);
  const idle = readCompactionIdle(value.idle);
  const settings: CompactionSettings = {
    ...(trigger !== undefined ? { trigger } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(idle !== undefined ? { idle } : {}),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

const RANGE_TEXT = (range: IntegerRange) => `an integer from ${range.min} to ${range.max}`;

/**
 * Applies a patch to a session's settings. Checks each value's type and range
 * and nothing else. Undefined settings mean the session sets none of its own.
 */
export function applyCompactionSettingsPatch(
  current: CompactionSettings | undefined,
  patch: CompactionSettingsPatch,
): { ok: true; settings: CompactionSettings | undefined } | { ok: false; error: string } {
  if (patch === null) {
    return { ok: true, settings: undefined };
  }
  if (!isRecord(patch)) {
    return { ok: false, error: "invalid compaction (use an object or null)" };
  }
  const next: CompactionSettings = { ...readCompactionSettings(current) };
  if (patch.trigger === null) {
    delete next.trigger;
  } else if (patch.trigger !== undefined) {
    const trigger = readCompactionTrigger(patch.trigger);
    if (!trigger) {
      return {
        ok: false,
        error: `invalid compaction.trigger (use "full" or { percent: ${RANGE_TEXT(COMPACTION_TRIGGER_PERCENT_RANGE)} })`,
      };
    }
    next.trigger = trigger;
  }
  if (patch.summary === null) {
    delete next.summary;
  } else if (patch.summary !== undefined) {
    const summary = readCompactionSummary(patch.summary);
    if (!summary) {
      return {
        ok: false,
        error:
          `invalid compaction.summary (use { tokens: ${RANGE_TEXT(COMPACTION_SUMMARY_TOKENS_RANGE)} } ` + // secret-scan-ok -- token count
          `or { percent: ${RANGE_TEXT(COMPACTION_SUMMARY_PERCENT_RANGE)} })`,
      };
    }
    next.summary = summary;
  }
  if (patch.idle === null) {
    delete next.idle;
  } else if (patch.idle !== undefined) {
    const idle = applyIdlePatch(next.idle, patch.idle);
    if (!idle.ok) {
      return idle;
    }
    if (idle.settings) {
      next.idle = idle.settings;
    } else {
      delete next.idle;
    }
  }
  return { ok: true, settings: Object.keys(next).length > 0 ? next : undefined };
}

function applyIdlePatch(
  current: CompactionIdleSetting | undefined,
  patch: unknown,
): { ok: true; settings: CompactionIdleSetting | undefined } | { ok: false; error: string } {
  if (!isRecord(patch)) {
    return { ok: false, error: "invalid compaction.idle (use an object or null)" };
  }
  const next: CompactionIdleSetting = { ...current };
  if (patch.enabled === null) {
    delete next.enabled;
  } else if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") {
      return { ok: false, error: "invalid compaction.idle.enabled (use true, false or null)" };
    }
    next.enabled = patch.enabled;
  }
  if (patch.percent === null) {
    delete next.percent;
  } else if (patch.percent !== undefined) {
    if (!isIntegerIn(patch.percent, COMPACTION_IDLE_PERCENT_RANGE)) {
      return {
        ok: false,
        error: `invalid compaction.idle.percent (use ${RANGE_TEXT(COMPACTION_IDLE_PERCENT_RANGE)} or null)`,
      };
    }
    next.percent = patch.percent;
  }
  return { ok: true, settings: Object.keys(next).length > 0 ? next : undefined };
}
