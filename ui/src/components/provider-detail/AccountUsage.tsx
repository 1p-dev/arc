import type { ReactNode } from "react";
import { useProviderUsage } from "@/gateway/jobsApi";
import { describeExtraUsage, formatProviderUsageBalance, type ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

/** A snapshot worth drawing: one with a quota window or a balance. Anything else is no usage at all. */
function shown(snapshot: ProviderUsageSnapshot | undefined): ProviderUsageSnapshot | undefined {
  if (!snapshot || (snapshot.windows.length === 0 && !snapshot.balance)) return undefined;
  return snapshot;
}

/**
 * Live usage for ONE account, from the snapshot the runtime already publishes
 * per profile, handed to `children` (undefined when there is none to draw).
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
  children: (usage: ProviderUsageSnapshot | undefined) => ReactNode;
}) {
  const { data } = useProviderUsage();
  return <>{children(shown(data?.providers?.find((p) => p.profileId === profileId)))}</>;
}

/**
 * The account's meters, its extra usage and its balance, on one card. The
 * caller draws it only for a snapshot with something in it: an empty meter
 * reads as "zero used", which is a claim we would have no basis for.
 */
export function AccountUsageSection({ snapshot }: { snapshot: ProviderUsageSnapshot }) {
  const { windows, balance } = snapshot;
  return (
    <DetailSection
      title="Usage"
      // Retained figures from the last good read. Saying so beats showing them
      // as current, and beats hiding them: they are still the best answer to
      // "how much have I used".
      description={snapshot.stale ? "Last known figures: the latest refresh did not get through." : undefined}
    >
      <div className={DETAIL_CARD} data-provider-usage>
        {windows.map((w, i) => (
          <div key={`${w.label}-${i}`} className="px-4 pb-2 pt-3">
            <UsageBar label={w.label} percent={w.usedPercent} resetAt={w.resetAt} />
          </div>
        ))}
        {describeExtraUsage(snapshot) ? (
          <div className="px-4 py-3">
            <ExtraUsageRow snapshot={snapshot} />
          </div>
        ) : null}
        {balance ? (
          <div className="flex items-baseline justify-between gap-4 px-4 py-2.5">
            <span className="text-sm text-muted-foreground">{balance.label}</span>
            <span className="text-sm font-semibold tabular-nums text-foreground">{formatProviderUsageBalance(balance)}</span>
          </div>
        ) : null}
      </div>
    </DetailSection>
  );
}
