/**
 * Admin > Chat Index > Recent runs.
 *
 * A homogeneous list, so a table rather than a card each: fifty bordered boxes
 * down the page made every run look like its own event to weigh up, when the
 * only thing being asked of them is to be scanned down a column.
 */
import { formatDateTime } from "@/components/settings/section-parts";
import type { SearchIndexerStatus } from "@/gateway/jobsApi";
import { formatAgo, runElapsedMs } from "./index-health";

type Run = NonNullable<NonNullable<SearchIndexerStatus["runs"]>["recent"]>[number];

const RUN_TYPE_LABELS: Record<string, string> = {
  full: "Full rebuild",
  scope: "Scope",
  replace: "Replace",
  patch: "Patch",
  incremental: "Incremental",
};

function runLabel(run: Run): string {
  const type = RUN_TYPE_LABELS[run.runType ?? ""] ?? run.runType ?? "Run";
  return run.source && run.source !== "all" ? `${type} · ${run.source}` : type;
}

function Outcome({ status }: { status?: string }) {
  const tone = status === "done"
    ? "text-[hsl(var(--tone-success-fg))]"
    : status === "failed"
      ? "text-destructive"
      : "text-muted-foreground";
  const label = status === "done" ? "Completed" : status === "failed" ? "Failed" : status ?? "Run";
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm ${tone}`}>
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${
        status === "done"
          ? "bg-[hsl(var(--status-done))]"
          : status === "failed"
            ? "bg-destructive"
            : "bg-muted-foreground"
      }`} />
      {label}
    </span>
  );
}

export function RecentRunsTable({ runs }: { runs: Run[] }) {
  if (runs.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing has been indexed yet.</p>;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <caption className="sr-only">Recent indexing runs</caption>
        <thead>
          <tr className="text-xs uppercase tracking-wider text-muted-foreground">
            <th className="pb-3 pr-4 text-left font-medium">Run</th>
            <th className="pb-3 pr-4 text-left font-medium">Outcome</th>
            <th className="pb-3 pr-4 text-left font-medium">Started</th>
            <th className="pb-3 pr-4 text-right font-medium">Took</th>
            <th className="pb-3 pr-4 text-right font-medium">Processed</th>
            <th className="pb-3 pr-4 text-right font-medium">Updated</th>
            <th className="pb-3 pr-4 text-right font-medium">Removed</th>
            <th className="pb-3 text-right font-medium">Errors</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run, index) => {
            const took = runElapsedMs(run, Date.now());
            const errors = run.errorCount ?? 0;
            return [
              <tr key={run.id ?? `${run.startedAt}-${index}`} className="border-t border-border">
                <td className="py-2 pr-4 text-sm text-foreground">{runLabel(run)}</td>
                <td className="py-2 pr-4"><Outcome status={run.status} /></td>
                <td className="py-2 pr-4 text-sm text-muted-foreground">
                  {formatDateTime(run.startedAt)}
                </td>
                <td className="py-2 pr-4 text-right text-sm tabular-nums text-muted-foreground">
                  {run.finishedAt && took !== null ? formatAgo(took) : "—"}
                </td>
                <td className="py-2 pr-4 text-right text-sm tabular-nums text-foreground">
                  {(run.processedCount ?? 0).toLocaleString()}
                </td>
                <td className="py-2 pr-4 text-right text-sm tabular-nums text-muted-foreground">
                  {(run.upsertedCount ?? 0).toLocaleString()}
                </td>
                <td className="py-2 pr-4 text-right text-sm tabular-nums text-muted-foreground">
                  {(run.deletedCount ?? 0).toLocaleString()}
                </td>
                <td className={`py-2 text-right text-sm tabular-nums ${
                  errors > 0 ? "text-destructive" : "text-muted-foreground"
                }`}>
                  {errors.toLocaleString()}
                </td>
              </tr>,
              /* The error keeps the row's width instead of a column of its
                 own: it is rare, long, and unreadable squeezed into a cell. */
              run.errorText ? (
                <tr key={`${run.id ?? index}-error`} className="border-t border-border/50">
                  <td colSpan={8} className="pb-2 pt-0 text-xs text-destructive">
                    {run.errorText}
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}

export default RecentRunsTable;
