import { useState } from "react";
import { Hourglass } from "lucide-react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { HarnessOnLimit, HarnessPoolView } from "@/gateway/harnessPool";
import { formatTimeUntil } from "@/lib/duration";
import { harnessLabel, ON_LIMIT_OPTIONS, onLimitHelp, plural, waitingCount } from "./model";

/**
 * The option at a limit: when an account reaches its limit, switch to the next account that is free, or wait for it to
 * come back. It is the harness's rule's `onLimit`, so it is saved with the rule and cannot be set before the rule has
 * a model (the Model section makes the rule). While sessions are waiting, a notice says so and when the first returns.
 */
export function HarnessLimitSection({
  view,
  now,
  onChange,
}: {
  view: HarnessPoolView;
  now: number;
  /** Writes the choice into the rule; resolves once the page has read it back, and throws when the write fails. */
  onChange: (onLimit: HarnessOnLimit) => Promise<void>;
}) {
  const [pending, setPending] = useState<HarnessOnLimit | null>(null);
  const name = harnessLabel(view.harness);
  const hasRule = view.rule !== null;
  const value = pending ?? view.onLimit;
  const waiting = waitingCount(view);
  const firstBack = view.sessions.reduce<number | null>((first, session) => {
    const until = session.waiting?.until;
    return until !== undefined && (first === null || until < first) ? until : first;
  }, null);

  const choose = async (next: HarnessOnLimit) => {
    if (next === value) return;
    setPending(next);
    try {
      await onChange(next);
    } catch {
      // The page has already said what went wrong; the control goes back to what the rule holds.
    } finally {
      setPending(null);
    }
  };

  return (
    <section aria-labelledby="harness-limit-heading" data-harness-limit className="space-y-4">
      <SectionHeader
        headingId="harness-limit-heading"
        title="At a limit"
        testId="harness-limit-header"
        description={`What ${name} does when the account it is on reaches its usage limit.`}
      />
      {waiting > 0 ? (
        <Notice role="status" tone="warning" accent>
          <Hourglass aria-hidden="true" />
          <NoticeText>
            {plural(waiting, "session is", "sessions are")} waiting for an account.
            {firstBack !== null
              ? ` The first one comes back ${formatTimeUntil(firstBack, now) ? `in ${formatTimeUntil(firstBack, now)}` : "any moment"}.`
              : ""}
          </NoticeText>
        </Notice>
      ) : null}
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="When an account reaches its limit"
          help={onLimitHelp(value, view.harness)}
          data-harness-limit-row
          control={() => (
            <SegmentedFilter<HarnessOnLimit>
              label="When an account reaches its limit"
              value={value}
              options={ON_LIMIT_OPTIONS}
              onChange={(next) => void choose(next)}
              disabled={!hasRule}
              onCard
            />
          )}
        >
          {!hasRule ? (
            <p className="text-xs text-muted-foreground">
              Choose a model for {name} below first. This choice is saved with its model, and until then {name} switches account.
            </p>
          ) : null}
        </AdminSettingRow>
      </div>
    </section>
  );
}
