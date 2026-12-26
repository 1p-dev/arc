import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

/** The shared usage list's own state (`useProviderUsage`), beside one account's reading in it. */
export type UsageListState = {
  refreshing?: boolean;
  /** Why the latest read of the list failed, when it did. */
  error?: string | null;
};

/**
 * How far an account's usage reading can be trusted now. `failed`: the latest refresh didn't get through, so these are
 * the last known figures. `old`: due for a refresh that hasn't started. `refreshing` is every reading's normal state
 * for a moment, several times an hour, so it is neither.
 */
export function usageReadingState(
  snapshot: Pick<ProviderUsageSnapshot, "refreshIssue" | "stale" | "refreshing">,
  list: UsageListState | undefined,
): "current" | "refreshing" | "old" | "failed" {
  if (snapshot.refreshIssue || list?.error) return "failed";
  if (!snapshot.stale) return "current";
  return snapshot.refreshing || list?.refreshing ? "refreshing" : "old";
}
