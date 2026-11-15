import { useId, useState } from "react";

import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { EngramRunDailySummary, EngramRunTerminalStatus } from "@/gateway/engramCoordinatorApi";
import { formatEngramMilliseconds } from "@/lib/engram-format";
import { ENGRAM_ACTION_BUTTON_CLASS, ENGRAM_META_CLASS } from "./engram-classes";

const DAILY_PREVIEW_SIZE = 14;

const TERMINAL_STATUSES: readonly EngramRunTerminalStatus[] = [
  "completed",
  "partial",
  "faulted",
  "failed",
  "timed_out",
  "cancelled",
];

const TERMINAL_STATUS_LABELS: Record<EngramRunTerminalStatus, string> = {
  completed: "completed",
  partial: "partial",
  faulted: "faulted",
  failed: "failed",
  timed_out: "health reply missed",
  cancelled: "cancelled",
};

function terminalStatusSummary(summary: EngramRunDailySummary): string {
  const parts = TERMINAL_STATUSES.flatMap((status) => {
    const count = summary.terminalStatusCounts[status];
    return count > 0 ? [`${count} ${TERMINAL_STATUS_LABELS[status]}`] : [];
  });
  return parts.length > 0 ? parts.join(" · ") : "No finished runs";
}

/**
 * One Memory Space's days, newest first: how many runs, how much of its inbox
 * they cleared, how long they took and how they ended. Days are UTC.
 */
export function EngramDailyActivity({ items }: { items: EngramRunDailySummary[] }) {
  const headingId = useId();
  const [showAll, setShowAll] = useState(false);
  if (items.length === 0) return null;
  const visible = showAll ? items : items.slice(0, DAILY_PREVIEW_SIZE);

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title="Daily activity"
        note="by UTC day"
        description="Inbox progress, time taken and results for this Memory Space."
        action={
          items.length > DAILY_PREVIEW_SIZE ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ENGRAM_ACTION_BUTTON_CLASS}
              onClick={() => setShowAll((current) => !current)}
            >
              {showAll ? `Show latest ${DAILY_PREVIEW_SIZE}` : `Show all ${items.length} days`}
            </Button>
          ) : null
        }
      />
      <ul className={SECTION_LIST_CLASS}>
        {visible.map((summary) => (
          <li
            key={summary.date}
            className="grid gap-1 px-4 py-3 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-baseline sm:gap-4 sm:px-5"
          >
            <time dateTime={summary.date} className="text-sm font-medium tabular-nums text-foreground">
              {summary.date}
            </time>
            <p className={ENGRAM_META_CLASS}>
              <span className="tabular-nums">
                {summary.runs} {summary.runs === 1 ? "run" : "runs"}
              </span>
              <span className="tabular-nums">
                {summary.inboxItemsCleared} of {summary.inboxItemsAdmitted} inbox files cleared
              </span>
              <span className="tabular-nums">
                Average {formatEngramMilliseconds(summary.averageDurationMs)}, longest {formatEngramMilliseconds(summary.maxDurationMs)}
              </span>
              <span className="text-foreground">{terminalStatusSummary(summary)}</span>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
