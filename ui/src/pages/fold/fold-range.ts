import type { FoldRuntimeRange } from "@/gateway/foldApi";

/** The periods the page's token figures cover, in the words its control shows. */
export const FOLD_RANGE_OPTIONS: ReadonlyArray<{ value: FoldRuntimeRange; label: string }> = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
];

export function foldRangeLabel(range: FoldRuntimeRange): string {
  return FOLD_RANGE_OPTIONS.find((option) => option.value === range)?.label ?? range;
}
