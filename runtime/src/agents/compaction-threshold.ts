import type { CompactionTriggerSetting } from "../config/compaction-settings.js";

// The one threshold helper for a share of the conversation
// (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#a-percentage-of-what).
// The trigger and idle both read it. A percentage counts the room above the
// base prompt (the system prompt and the tools), which no compaction removes,
// so that a percentage means the same on every window size.

/** The base prompt assumed where none has been measured: about the average system prompt and tools. */
export const DEFAULT_COMPACTION_BASE_PROMPT_TOKENS = 20_000; // secret-scan-ok -- token count

/**
 * Pure. The token count at which the conversation reaches `percent` of the
 * room above the base: `base + percent of (window - base)`. The base is the
 * session's measured base prompt, or 20,000 where none is measured. A base at
 * or past the window leaves no room, and the threshold is the window.
 */
export function compactionThresholdTokens(params: {
  percent: number;
  contextWindowTokens: number;
  basePromptTokens?: number;
}): number {
  const window = Math.max(1, Math.floor(params.contextWindowTokens));
  const measured = params.basePromptTokens;
  const base =
    typeof measured === "number" && Number.isFinite(measured) && measured > 0
      ? Math.floor(measured)
      : DEFAULT_COMPACTION_BASE_PROMPT_TOKENS;
  if (base >= window) {
    return window;
  }
  const percent = Math.min(100, Math.max(0, params.percent));
  return base + Math.floor(((window - base) * percent) / 100);
}

/**
 * Pure. The token count the session's trigger setting comes to on this
 * window, before the boundary resolver clamps it. Undefined for "full": the
 * session compacts only once a request no longer fits.
 */
export function resolveCompactionTriggerTokens(params: {
  trigger: CompactionTriggerSetting;
  contextWindowTokens: number;
  basePromptTokens?: number;
}): number | undefined {
  if (params.trigger === "full") {
    return undefined;
  }
  return compactionThresholdTokens({
    percent: params.trigger.percent,
    contextWindowTokens: params.contextWindowTokens, // secret-scan-ok -- token count
    basePromptTokens: params.basePromptTokens, // secret-scan-ok -- token count
  });
}
