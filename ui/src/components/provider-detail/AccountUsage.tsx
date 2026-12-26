import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { useProviderUsage } from "@/gateway/jobsApi";
import { describeExtraUsage, formatProviderUsageBalance, type ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import { formatTimeSince } from "@/lib/duration";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";
import { usageReadingState } from "./usage-reading";

/** A snapshot worth drawing: one with a quota window or a balance. Anything else is no usage at all. */
function shown(snapshot: ProviderUsageSnapshot | undefined): ProviderUsageSnapshot | undefined {
  if (!snapshot || (snapshot.windows.length === 0 && !snapshot.balance)) return undefined;
  return snapshot;
}

/** The usage refresh the header's provider panel uses (`useProviderUsage().refetch`, a forced `usage.status`), and its state. */
export type UsageRefresh = {
  refresh: () => void;
  /** A read is in flight, ours or the runtime's own for this account. */
  refreshing: boolean;
  /** Why the latest read failed, when it did. */
  error: string | null;
};

/**
 * Live usage for ONE account, from the snapshot the runtime already publishes
 * per profile, handed to `children` (undefined when there is none to draw)
 * with the shared usage refresh.
 *
 * Its own component rather than a hook call in the modal: the usage hook then
 * runs only when a caller actually passes a profile id, so surfaces that open
 * the modal without one (and the tests that render it directly) neither
 * subscribe to usage polling nor need a runtime in scope. The modal reads the
 * answer to lay itself out, so a column of usage is planned for, not bolted on.
 */
export function WithAccountUsage({
  profileId,
  children,
}: {
  profileId: string;
  children: (usage: ProviderUsageSnapshot | undefined, refresh: UsageRefresh) => ReactNode;
}) {
  const { data, refreshing, error, refetch } = useProviderUsage();
  const snapshot = data?.providers?.find((p) => p.profileId === profileId);
  return <>{children(shown(snapshot), { refresh: refetch, refreshing: refreshing || Boolean(snapshot?.refreshing), error })}</>;
}

/**
 * The line under the Usage heading. Only a real failure (`refreshIssue` or a
 * failed list read `error`) says the latest refresh did not get through; a
 * normal stale snapshot with no issue says plainly that it is refreshing or
 * how long ago it was updated.
 */
function usageLine(snapshot: ProviderUsageSnapshot, refresh: UsageRefresh | undefined, now: number): string {
  const state = usageReadingState(snapshot, refresh);
  if (state === "failed") {
    const reason = (snapshot.refreshIssue?.message ?? refresh?.error ?? "").trim().replace(/\.+$/, "");
    return reason
      ? `Last known figures: the latest refresh did not get through (${reason}).`
      : "Last known figures: the latest refresh did not get through.";
  }
  if (state === "current") return "How much of each allowance is used.";
  if (state === "refreshing") return "Refreshing…";
  const updatedAt = snapshot.lastSuccessAt ?? snapshot.observedAt;
  if (updatedAt !== undefined && Number.isFinite(updatedAt)) {
    const age = formatTimeSince(updatedAt, now);
    return age ? `Updated ${age} ago.` : "Updated just now.";
  }
  return "Refreshing soon.";
}

/**
 * The account's meters, its extra usage and its balance, on one card, with a
 * refresh at the right of the heading. The caller draws it only for a snapshot
 * with something in it: an empty meter reads as "zero used", which is a claim
 * we would have no basis for. So an account with no usage (an API key, a local
 * endpoint) has no section and no refresh.
 */
export function AccountUsageSection({ snapshot, refresh }: { snapshot: ProviderUsageSnapshot; refresh?: UsageRefresh }) {
  const now = useMinuteNow();
  const { windows, balance } = snapshot;
  return (
    <DetailSection
      title="Usage"
      description={usageLine(snapshot, refresh, now)}
      action={
        refresh ? (
          <button
            type="button"
            onClick={refresh.refresh}
            disabled={refresh.refreshing}
            aria-busy={refresh.refreshing || undefined}
            aria-label="Refresh usage"
            title="Refresh usage"
            data-refresh-usage
            className={cn(PANEL_BAND_BUTTON, "relative disabled:opacity-100")}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("h-4 w-4", refresh.refreshing && "animate-spin motion-reduce:animate-none")}
            />
            <ShellTouchReach />
          </button>
        ) : undefined
      }
    >
      <div className={DETAIL_CARD} data-provider-usage>
        {windows.map((w, i) => (
          <div key={`${w.label}-${i}`} className="px-4 pb-2 pt-3">
            <UsageBar label={w.label} percent={w.usedPercent} resetAt={w.resetAt} blocked={w.blocked} retryAt={w.retryAt} />
          </div>
        ))}
        {describeExtraUsage(snapshot) ? (
          <div className="px-4 py-3">
            <ExtraUsageRow snapshot={snapshot} />
          </div>
        ) : null}
        {balance ? (
          <div className="flex items-baseline justify-between gap-4 px-4 py-2">
            <span className="text-sm text-muted-foreground">{balance.label}</span>
            <span className="text-sm font-semibold tabular-nums text-foreground">{formatProviderUsageBalance(balance)}</span>
          </div>
        ) : null}
      </div>
    </DetailSection>
  );
}
