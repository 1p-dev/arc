import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, History, RefreshCw } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { InboxListFilters } from "@/components/notifications/InboxListFilters";
import { useGateway } from "@/gateway/hooks";
import type { InboxFacetCounts, OperatorRequest, OperatorRequestCursor } from "@/gateway/jobsApi";
import {
  classifyClientInboxItem,
  emptyTextForInboxPreset,
  inboxKindLabel,
  type InboxListPresetId,
} from "@/lib/inbox-classification";
import { isUrgentNotificationLevel, notificationLevelLabel } from "@/lib/notification-level";
import { operatorAnswerSource } from "@/lib/operator-answer";
import { questionPlain } from "@/lib/question-text";
import { cn } from "@/lib/utils";

const PAGE_LIMIT = 50;

export type AlertsHistoryPanelProps = {
  /** Incremented by parent whenever a pending item is answered or dismissed, so History refreshes immediately. */
  refreshKey?: number;
};

type ListRequestsPayload = {
  requests?: OperatorRequest[];
  hasMore?: boolean;
  nextCursor?: OperatorRequestCursor | null;
  counts?: InboxFacetCounts;
};

/**
 * Admin > Alerts "Recent messages" History tab powered by the server's
 * `alerts-history` indexed view, with tag presets, facet counts, explicit
 * "Load more" cursor pagination, and Retry without clearing already-loaded rows.
 */
export function AlertsHistoryPanel({ refreshKey = 0 }: AlertsHistoryPanelProps) {
  const gw = useGateway();
  const [preset, setPreset] = useState<InboxListPresetId>("all");
  const [items, setItems] = useState<OperatorRequest[]>([]);
  const [counts, setCounts] = useState<InboxFacetCounts | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<OperatorRequestCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadPage = useCallback(
    async (opts: { preset: InboxListPresetId; before?: OperatorRequestCursor; append: boolean }) => {
      const seq = ++requestSeqRef.current;
      if (opts.append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await gw.request("operator.listRequests", {
          view: "alerts-history",
          preset: opts.preset,
          limit: PAGE_LIMIT,
          includeCounts: !opts.append,
          ...(opts.before ? { before: opts.before } : {}),
        });
        if (seq !== requestSeqRef.current) return;
        if (!res.ok) {
          const message =
            (res.payload as { message?: string } | undefined)?.message ??
            (res.error as { message?: string } | undefined)?.message ??
            "Could not load recent messages.";
          setError(message);
          return;
        }
        const payload = (res.payload ?? {}) as ListRequestsPayload;
        const pageRows = (payload.requests ?? []).filter((r) => r.status !== "pending");
        setItems((prev) => {
          if (!opts.append) return pageRows;
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...pageRows.filter((r) => !seen.has(r.id))];
        });
        setHasMore(payload.hasMore === true);
        setNextCursor(payload.nextCursor ?? null);
        if (payload.counts) {
          setCounts(payload.counts);
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : "Could not load recent messages.");
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [gw],
  );

  useEffect(() => {
    void loadPage({ preset, append: false });
  }, [loadPage, preset, refreshKey]);

  const handlePresetChange = (next: string) => {
    setPreset(next as InboxListPresetId);
  };

  const handleRefresh = () => {
    void loadPage({ preset, append: false });
  };

  const handleLoadMore = () => {
    if (!nextCursor || loadingMore) return;
    void loadPage({ preset, before: nextCursor, append: true });
  };

  return (
    <section className="!mt-6" data-testid="alerts-history-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <InboxListFilters
          value={preset}
          onChange={handlePresetChange}
          counts={counts}
          density="comfortable"
          testId="alerts-history-filters"
        />
        <button
          type="button"
          onClick={handleRefresh}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      {error ? (
        <div
          role="alert"
          data-testid="alerts-history-error"
          className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </span>
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/40 bg-card px-3 py-1 text-[11px] font-semibold text-foreground hover:bg-accent cursor-pointer"
          >
            <RefreshCw className="h-3 w-3" />
            Retry
          </button>
        </div>
      ) : null}

      {loading && items.length === 0 ? (
        <p className="text-sm text-muted-foreground py-6 text-center">Loading recent messages…</p>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card" data-testid="alerts-history-empty">
          <EmptyState
            icon={History}
            title={emptyTextForInboxPreset(preset, "history")}
            description={
              preset === "all"
                ? "Operator asks and notices will show up here once your agents or flows reach out."
                : "Try switching to All to see messages from other sources."
            }
          />
        </div>
      ) : (
        <>
          <div className="rounded-lg bg-card shadow-surface overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-[color-mix(in_srgb,hsl(var(--muted))_50%,hsl(var(--card)))]">
                <tr>
                  <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">When</th>
                  <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Message</th>
                  <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Level</th>
                  <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Result</th>
                  <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">Via</th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => {
                  const kind = classifyClientInboxItem(r);
                  const urgent = isUrgentNotificationLevel(r.urgency);
                  return (
                    <tr
                      key={r.id}
                      data-history-request={r.id}
                      className="border-t border-border hover:bg-muted/30 transition-colors"
                    >
                      <td className="px-4 py-3 text-muted-foreground whitespace-nowrap text-xs">
                        {new Date(r.createdAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-foreground max-w-[24rem] text-xs">
                        <div className="truncate" title={questionPlain(r.question)}>
                          {questionPlain(r.question)}
                        </div>
                        {urgent && r.reason?.trim() ? (
                          <div
                            data-testid="alert-history-reason"
                            className="truncate text-[11px] font-medium text-destructive mt-0.5"
                            title={r.reason.trim()}
                          >
                            Urgent: {r.reason.trim()}
                          </div>
                        ) : null}
                        <div className="mt-0.5 text-[11px] text-muted-foreground">
                          {inboxKindLabel(kind)} · {r.source.kind}
                          {r.status === "answered" && r.answer?.trim() ? ` · Answer: ${r.answer.trim()}` : ""}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span
                          className={cn(
                            "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold",
                            urgent
                              ? "bg-destructive/15 text-destructive"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {notificationLevelLabel(r.urgency)}
                        </span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                            r.status === "answered"
                              ? "bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]"
                              : r.status === "timed_out"
                                ? "bg-[hsl(var(--status-warn))/0.12] text-[hsl(var(--status-warn))]"
                                : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {r.status === "answered"
                            ? "replied"
                            : r.status === "timed_out"
                              ? "timed out"
                              : kind === "notice"
                                ? "notice"
                                : r.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">{operatorAnswerSource(r)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {hasMore ? (
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                data-testid="alerts-history-load-more"
                disabled={loadingMore}
                onClick={handleLoadMore}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-xs font-semibold text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer transition-colors"
              >
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
