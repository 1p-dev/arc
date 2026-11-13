import type { SummarySetting, TriggerSetting } from "./compaction-types";

/**
 * The quick picks of the two sizes a person chooses first (the plan's section 08): when
 * to compact, "When full" or 20, 50 or 80% or another percentage; and the summary's
 * size, 10, 20 or 30% of the window or a number of tokens. A pick is one press that
 * saves. "Other" opens the box for any value in the writer's range, and stays chosen
 * while the person works in it, even when what they typed is itself a pick.
 */
export const TRIGGER_PICKS = [20, 50, 80] as const;
export const SUMMARY_PICKS = [10, 20, 30] as const;

export type TriggerMode = "full" | "20" | "50" | "80" | "other";
export type SummaryMode = "tokens" | "10" | "20" | "30" | "other";

function pickOf<Pick extends number>(picks: readonly Pick[], percent: number): Pick | undefined {
  return picks.find((pick) => pick === percent);
}

/** Which choice of the trigger's row is chosen. A percentage that is not a pick, or one typed in "Other", is "other". */
export function triggerMode(value: TriggerSetting, otherOpen: boolean): TriggerMode {
  if (value === "full") return "full";
  const pick = pickOf(TRIGGER_PICKS, value.percent);
  return pick !== undefined && !otherOpen ? (String(pick) as TriggerMode) : "other";
}

/** Which choice of the summary's row is chosen. */
export function summaryMode(value: SummarySetting, otherOpen: boolean): SummaryMode {
  if ("tokens" in value) return "tokens";
  const pick = pickOf(SUMMARY_PICKS, value.percent);
  return pick !== undefined && !otherOpen ? (String(pick) as SummaryMode) : "other";
}
