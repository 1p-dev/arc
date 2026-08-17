/**
 * Admin > Chat Index > Search.
 *
 * Ordered by what the operator came to find out: whether it is working right
 * now, then how much it holds, then the plumbing. The old layout put ten
 * metrics in one flat grid, so "is the search broken?" was answered somewhere
 * between the index name and the service URL.
 */
import { AlertTriangle, Database, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { StatusPill, formatDateTime } from "@/components/settings/section-parts";
import type { SearchIndexerReindexResult, SearchIndexerStatus } from "@/gateway/jobsApi";
import {
  documentGroups,
  formatAgo,
  indexHealth,
  isRunActive,
  progressHealth,
  runCounts,
  runElapsedMs,
} from "./index-health";

/** Ticks only while a run is live, so an idle page re-renders on nothing. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return active ? now : Date.now();
}

function Figure({ label, value, tone = "default" }: {
  label: string;
  value: string | number;
  tone?: "default" | "danger";
}) {
  return (
    <div className="min-w-0">
      <div className={`text-2xl font-semibold tabular-nums ${
        tone === "danger" ? "text-destructive" : "text-foreground"
      }`}>
        {typeof value === "number" ? value.toLocaleString() : value}
      </div>
      <div className="mt-0.5 text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

export function SearchIndexPanel({
  status,
  loading,
  reindexing,
  reindexResult,
  onRefresh,
  onFullReindex,
  describeReindexResult,
}: {
  status: SearchIndexerStatus | null;
  loading: boolean;
  reindexing: boolean;
  reindexResult: SearchIndexerReindexResult | null;
  onRefresh: () => void;
  onFullReindex: () => void;
  describeReindexResult: (result: SearchIndexerReindexResult) => string;
}) {
  const run = status?.runs?.latest ?? null;
  const active = isRunActive(run);
  const now = useNow(active);
  const health = indexHealth(status, now, loading);
  const counts = runCounts(run);
  const beat = progressHealth(run, now);
  const elapsed = runElapsedMs(run, now);
  // Throughput is the honest substitute for a percentage: it says whether the
  // run is moving well without pretending to know how much is left.
  const rate = active && elapsed !== null && elapsed > 5_000 && counts.processed > 0
    ? Math.max(1, Math.round(counts.processed / (elapsed / 1000)))
    : null;
  // Only an operator's own press spins this button. The background poll also
  // sets `loading`, several times a minute while a run works, and following it
  // made the control blink on its own.
  const [manualRefresh, setManualRefresh] = useState(false);
  useEffect(() => {
    if (!loading) setManualRefresh(false);
  }, [loading]);
  const groups = documentGroups(status);
  const totalDocuments = status?.documents?.total ?? 0;

  return (
    <div className="space-y-6">
      {/* 1. What is it doing right now. */}
      <section
        aria-label="Index state"
        className={`rounded-xl border p-4 ${
          health.tone === "bad"
            ? "border-destructive/30 bg-destructive/5"
            : health.tone === "warn"
              ? "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.06)]"
              : "border-border bg-muted/25"
        }`}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <StatusPill tone={health.tone} label={health.label} />
          {active ? (
            <span className="text-sm text-muted-foreground">
              {elapsed !== null ? `Running for ${formatAgo(elapsed)}` : "Running"}
              {beat.kind === "unreported" ? " · this run does not report progress" : null}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">
              {status?.documents?.lastIndexedAt
                ? `Last indexed ${formatDateTime(status.documents.lastIndexedAt)}`
                : "Nothing indexed yet"}
            </span>
          )}
          {/* The heartbeat sits out on the right: it is the one figure that
              says alive or wedged, so it reads as its own answer rather than
              as a clause on the end of the elapsed time. */}
          {active && beat.kind !== "unreported" ? (
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
              updated {formatAgo(beat.agoMs)} ago
            </span>
          ) : null}
        </div>

        {health.detail ? (
          <p className="mt-2 text-sm text-muted-foreground">{health.detail}</p>
        ) : null}

        {/* Indeterminate on purpose. The indexer reports how much it has done
            but never how much there is to do, so any percentage would be
            invented; this says "moving" and the counters say how much. */}
        {active ? (
          <div
            role="progressbar"
            aria-label="Indexing in progress"
            className={`mt-4 h-1.5 w-full rounded-full bg-muted ${
              beat.kind === "quiet" ? "" : "indeterminate-bar"
            }`}
          />
        ) : null}

        {/* Live counters. They climb while a run works, which is the whole
            point of showing them: a still number here used to be the only
            thing a stalled run and a healthy one had in common. */}
        {active ? (
          <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Figure label="Processed" value={counts.processed} />
            <Figure label="Updated" value={counts.upserted} />
            <Figure label="Removed" value={counts.deleted} />
            <Figure label="Errors" value={counts.errors} tone={counts.errors > 0 ? "danger" : "default"} />
          </div>
        ) : null}

        {active && rate !== null ? (
          <p className="mt-3 text-xs text-muted-foreground tabular-nums">
            About {rate.toLocaleString()} items a second.
          </p>
        ) : null}

        {run?.errorText && !active ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{run.errorText}</span>
          </div>
        ) : null}
      </section>

      {/* 2. How much it holds. */}
      <section aria-label="Indexed content" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">What is searchable</h2>
          <span className="text-xs text-muted-foreground tabular-nums">
            {totalDocuments.toLocaleString()} {totalDocuments === 1 ? "item" : "items"}
          </span>
        </div>

        {groups.length > 0 ? (
          <div className="space-y-2">
            {groups.map((group) => (
              <div key={group.type} className="flex items-center gap-3">
                <span className="w-36 shrink-0 truncate text-sm text-foreground">{group.label}</span>
                <span
                  aria-hidden="true"
                  className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full rounded-full bg-brand-icon/70"
                    style={{ width: `${Math.max(2, Math.round(group.share * 100))}%` }}
                  />
                </span>
                <span className="w-20 shrink-0 text-right text-sm tabular-nums text-muted-foreground">
                  {group.count.toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {status?.configured
              ? "Nothing has been indexed yet. A full resync will build the index from your chats and files."
              : "Set up a search service to make chats and files searchable."}
          </p>
        )}
      </section>

      {/* 3. Actions, before the plumbing: doing beats reading. */}
      <section aria-label="Index actions" className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => { setManualRefresh(true); onRefresh(); }}
          disabled={manualRefresh}
          className="inline-flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-accent disabled:opacity-50"
        >
          {manualRefresh
            ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
            : <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />}
          Refresh
        </button>
        <button
          type="button"
          onClick={onFullReindex}
          disabled={reindexing || active || !status?.configured}
          className="inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {reindexing ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : null}
          Rebuild everything
        </button>
        <span className="text-xs text-muted-foreground">
          {active
            ? "A run is already going; the page follows it live."
            : "Reads every chat and file again. It runs in the background and can take several minutes."}
        </span>
      </section>

      {reindexResult ? (
        <div className={`rounded-lg border px-3 py-2 text-sm ${
          reindexResult.ok ? "border-border text-foreground" : "border-destructive/40 text-destructive"
        }`}>
          {describeReindexResult(reindexResult)}
        </div>
      ) : null}

      {/* 4. Plumbing, last and quiet. Needed when something is wrong, noise
             the rest of the time, so it does not sit above the answer. */}
      <section aria-label="Service details" className="space-y-3 border-t border-border pt-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Database aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
          Service
        </h2>
        <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          {[
            { term: "Runs completed", value: `${status?.runs?.successful ?? 0}` },
            {
              term: "Runs failed",
              value: `${status?.runs?.failed ?? 0}`,
              danger: (status?.runs?.failed ?? 0) > 0,
            },
            { term: "Last finished", value: formatDateTime(status?.runs?.lastFinishedAt) },
            {
              term: "Watching",
              value: status?.watchers
                ? `${status.watchers.watcherCount} roots · ${status.watchers.workspaceCount} workspaces`
                : "Unknown",
            },
            { term: "Index name", value: status?.indexName || "Unknown", mono: true },
            { term: "Version", value: status?.version ? `v${status.version}` : "Unknown", mono: true },
            { term: "Address", value: status?.url || "Not configured", mono: true, wide: true },
          ].map((row) => (
            <div key={row.term} className={row.wide ? "sm:col-span-2" : undefined}>
              <dt className="text-xs text-muted-foreground">{row.term}</dt>
              <dd className={`text-sm ${
                row.danger ? "text-destructive" : "text-foreground"
              } ${row.mono ? "font-mono text-xs break-all" : ""}`}>
                {row.value}
              </dd>
            </div>
          ))}
        </dl>

        {status?.error ? (
          <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive break-all">
            <span className="font-semibold">Last error: </span>{status.error}
          </div>
        ) : null}
      </section>
    </div>
  );
}

export default SearchIndexPanel;
