import { Pause, Play } from "lucide-react";

import { SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { FoldNotAnsweringHint, foldNotAnsweringHintShows, formatFoldTokens } from "@/components/fold/FoldRuntimeUi";
import { Button } from "@/components/ui/button";
import type { FoldRuntimeRange, FoldStatus } from "@/gateway/foldApi";
import { cn } from "@/lib/utils";
import { FOLD_ACTION_BUTTON_CLASS } from "./fold-page-classes";
import { indexCount } from "./fold-groups";
import { FOLD_RANGE_OPTIONS, foldRangeLabel } from "./fold-range";

/** The server's host and port, never more: a URL can carry a sign-in, and the path says nothing here. */
function serverHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** The server line: whether Fold Community answers, its version and where it runs. */
function ServerLine({ server, failed }: { server: FoldStatus | null; failed: boolean }) {
  if (!server) {
    return failed ? (
      <p className="text-sm text-muted-foreground">The server could not be checked just now.</p>
    ) : (
      <p className="text-sm text-muted-foreground" aria-hidden="true">&nbsp;</p>
    );
  }
  const healthy = server.healthy !== false;
  const host = serverHost(server.url);
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="inline-flex items-center gap-2 font-medium text-foreground">
        <span
          aria-hidden="true"
          className={cn(
            "h-2 w-2 rounded-full [corner-shape:round]",
            healthy ? "bg-[hsl(var(--tone-success))]" : "bg-destructive",
          )}
        />
        {healthy ? "Running" : "Not answering"}
      </span>
      {server.version ? <span className="text-muted-foreground">Version {server.version}</span> : null}
      {host ? <span className="min-w-0 break-all text-muted-foreground">Server {host}</span> : null}
    </p>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "attention" }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 text-2xl font-semibold tabular-nums",
          tone === "attention" ? "text-[hsl(var(--tone-danger-fg))]" : "text-foreground",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * The page's status: the server, what its indexes are doing, the tokens they
 * used over the chosen period, and the two controls that act on every index.
 * Resume all shows only while something is paused; Pause all counts only the
 * indexes it can pause, and neither shows while there is no index at all.
 */
export function FoldStatusSection({
  server,
  serverFailed,
  total,
  updating,
  paused,
  attention,
  usageTotal,
  range,
  onRangeChange,
  unavailable,
  pausableCount,
  resumableCount,
  bulkBusy,
  onPauseAll,
  onResumeAll,
}: {
  server: FoldStatus | null;
  serverFailed: boolean;
  total: number;
  updating: number;
  paused: number;
  attention: number;
  /** Every index's tokens over the chosen period. */
  usageTotal: number;
  range: FoldRuntimeRange;
  onRangeChange: (range: FoldRuntimeRange) => void;
  unavailable: number;
  pausableCount: number;
  resumableCount: number;
  bulkBusy: boolean;
  onPauseAll: () => void;
  onResumeAll: () => void;
}) {
  return (
    <section aria-labelledby="fold-status-heading" data-fold-status className="space-y-4">
      <SectionHeader
        headingId="fold-status-heading"
        title="Status"
        testId="fold-status-header"
        actions={total === 0 ? undefined : (
          // On a phone the two share the row in equal halves, or each takes the
          // whole row when they cannot fit side by side; never past the gutter.
          <div className="flex w-full flex-wrap justify-end gap-2 [&>*]:flex-1 sm:w-auto sm:[&>*]:flex-none">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={FOLD_ACTION_BUTTON_CLASS}
              disabled={bulkBusy || pausableCount === 0}
              onClick={onPauseAll}
            >
              <Pause className="h-4 w-4" aria-hidden="true" />
              {pausableCount > 0 ? `Pause all ${indexCount(pausableCount)}` : "Pause all"}
            </Button>
            {resumableCount > 0 ? (
              <Button
                type="button"
                size="sm"
                className={FOLD_ACTION_BUTTON_CLASS}
                disabled={bulkBusy}
                onClick={onResumeAll}
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                Resume all {indexCount(resumableCount)}
              </Button>
            ) : null}
          </div>
        )}
      />
      <div className="rounded-xl bg-card shadow-surface">
        <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <ServerLine server={server} failed={serverFailed} />
          <div className="flex items-center gap-2">
            <span id="fold-range-label" className="text-xs text-muted-foreground">
              Tokens over
            </span>
            <SegmentedFilter
              value={range}
              onChange={onRangeChange}
              options={FOLD_RANGE_OPTIONS}
              label="Token usage period"
              describedBy="fold-range-label"
              onCard
            />
          </div>
        </div>
        {/* A failed read keeps the last reading on screen; the hint waits for a fresh one. */}
        {!serverFailed && foldNotAnsweringHintShows(server) ? (
          <FoldNotAnsweringHint className="border-t border-border px-4 py-3 sm:px-5" />
        ) : null}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-5 border-t border-border px-4 py-4 sm:grid-cols-3 sm:px-5 lg:grid-cols-5">
          <Stat label="Indexes" value={total.toLocaleString()} />
          <Stat label="Updating" value={updating.toLocaleString()} />
          <Stat label="Paused" value={paused.toLocaleString()} />
          <Stat label="Need attention" value={attention.toLocaleString()} tone={attention > 0 ? "attention" : undefined} />
          <Stat label={`Tokens, ${foldRangeLabel(range)}`} value={formatFoldTokens(usageTotal)} />
        </dl>
        {unavailable > 0 ? (
          <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
            {indexCount(unavailable)} could not be reached, so these totals may be incomplete.
          </p>
        ) : null}
      </div>
    </section>
  );
}
