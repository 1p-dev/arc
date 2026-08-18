import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import EmptyState from "@/components/EmptyState";
import { useGateway } from "@/gateway/hooks";
import { useUsageLog } from "@/gateway/jobsApi";
import { formatCost, formatTokens } from "@/lib/format-usage";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Loader2, ScrollText } from "lucide-react";

/**
 * Admin > Usage > API calls.
 *
 * The figures on Overview say what was spent. This says what was actually
 * sent: one row per call through the LLM endpoints, so a spike can be traced
 * to the calls behind it and a suspect key audited before it is revoked.
 *
 * Rows carry a short prompt excerpt and never a completion -- enough of the
 * request to recognise a call, nothing of the answer.
 *
 * It lives in its own component so its hooks only run on this tab: Overview's
 * data is expensive and the two must not fetch for each other.
 */

type OutcomeFilter = "all" | "ok" | "error" | "aborted";

const OUTCOME_LABELS: Record<Exclude<OutcomeFilter, "all">, string> = {
  ok: "Completed",
  error: "Failed",
  aborted: "Aborted",
};

type ApiKeyRecord = { id: string; name: string };

function relTime(ts: number): string {
  const minutes = Math.floor((Date.now() - ts) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export default function UsageCallsTab() {
  const gw = useGateway();
  const [searchParams, setSearchParams] = useSearchParams();

  // Filters live in the URL so a view can be linked to and survives Back.
  const keyFilter = searchParams.get("key") ?? "";
  const modelFilter = searchParams.get("model") ?? "";
  const outcomeFilter = (searchParams.get("outcome") ?? "all") as OutcomeFilter;

  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);

  useEffect(() => {
    let cancelled = false;
    gw.request("apikeys.list", {}).then(
      (res: { ok: boolean; payload?: unknown }) => {
        if (cancelled || !res.ok) return;
        const payload = (res.payload ?? {}) as { keys?: unknown };
        const list = Array.isArray(payload.keys) ? payload.keys : [];
        setKeys(
          list
            .filter((k): k is Record<string, unknown> => typeof k === "object" && k !== null)
            .map((k) => ({
              id: typeof k.id === "string" ? k.id : "",
              name: typeof k.name === "string" ? k.name : "",
            }))
            .filter((k) => k.id !== ""),
        );
      },
      () => {
        // The log still works without names; ids stay readable.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gw]);

  const filters = useMemo(
    () => ({
      subjectId: keyFilter || undefined,
      model: modelFilter || undefined,
      outcome: outcomeFilter === "all" ? undefined : outcomeFilter,
      source: "proxy-call",
    }),
    [keyFilter, modelFilter, outcomeFilter],
  );

  const { events, total, loading, loadingMore, error, hasMore, loadMore } = useUsageLog(filters);

  const setFilter = useCallback(
    (name: string, value: string) => {
      const next = new URLSearchParams(searchParams);
      if (value) {
        next.set(name, value);
      } else {
        next.delete(name);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const keyName = useCallback((id: string) => keys.find((k) => k.id === id)?.name ?? id, [keys]);

  // Only models that actually appear are offered, so a filter cannot select an
  // option that returns nothing.
  const models = useMemo(() => {
    const seen = new Set(events.map((event) => event.model));
    if (modelFilter) seen.add(modelFilter);
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [events, modelFilter]);

  const filtered = Boolean(keyFilter || modelFilter || outcomeFilter !== "all");

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
        <div className="text-sm font-semibold text-foreground">Couldn't load the call log</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{error}</div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* No card around any of this. The list is a homogeneous collection, so it
          is flat rows with thin separators; the filters share one line with the
          count rather than sitting in a band of their own. */}
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-xs text-muted-foreground">
          {total > 0
            ? `Showing ${events.length} of ${total} call${total === 1 ? "" : "s"}, newest first`
            : "Newest first"}
        </p>

        <Select
          value={keyFilter || "all"}
          onValueChange={(v) => setFilter("key", v === "all" ? "" : v)}
        >
          <SelectTrigger className="h-8 w-auto min-w-[8rem] text-xs">
            <SelectValue placeholder="All keys" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All keys</SelectItem>
            {keys.map((k) => (
              <SelectItem key={k.id} value={k.id}>
                {k.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={modelFilter || "all"}
          onValueChange={(v) => setFilter("model", v === "all" ? "" : v)}
        >
          <SelectTrigger className="h-8 w-auto min-w-[8rem] text-xs">
            <SelectValue placeholder="All models" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All models</SelectItem>
            {models.map((model) => (
              <SelectItem key={model} value={model}>
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={outcomeFilter}
          onValueChange={(v) => setFilter("outcome", v === "all" ? "" : v)}
        >
          <SelectTrigger className="h-8 w-auto min-w-[7rem] text-xs">
            <SelectValue placeholder="Any outcome" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any outcome</SelectItem>
            <SelectItem value="ok">Completed</SelectItem>
            <SelectItem value="error">Failed</SelectItem>
            <SelectItem value="aborted">Aborted</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {loading && events.length === 0 ? (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="animate-spin" size={16} /> Loading calls…
        </div>
      ) : events.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          title="No calls recorded"
          description={
            filtered
              ? "No calls match these filters. Try widening them."
              : "Calls appear here as soon as an external app uses one of the LLM endpoints."
          }
        />
      ) : (
        <>
          <div className="divide-y divide-border border-y border-border">
            {events.map((event) => {
              const failed = event.outcome !== "ok";
              return (
                <div
                  key={event.id}
                  // Two lines, always: what was asked, then who and how much.
                  // A failure takes the status edge rather than a fourth column.
                  className={`flex items-start gap-4 py-2.5 ${
                    failed ? "border-l-2 border-l-[hsl(var(--status-warn))] pl-3" : ""
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground" title={event.preview ?? ""}>
                      {event.preview ?? (
                        // Either this key stores no excerpt or the prompt had no
                        // text. The size on the next line is recorded either way.
                        <span className="text-muted-foreground">No excerpt stored</span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      <span title={new Date(event.ts).toLocaleString()}>{relTime(event.ts)}</span>
                      {" · "}
                      {keyName(event.subjectId)}
                      {" · "}
                      <code className="font-mono">{event.model}</code>
                      {event.streaming ? " streamed" : ""}
                      {event.promptChars !== null
                        ? ` · ${formatTokens(event.promptChars)} chars`
                        : ""}
                      {failed ? (
                        <>
                          {" · "}
                          <span
                            className="font-medium text-[hsl(var(--status-warn))]"
                            title={
                              event.outcome === "error"
                                ? "The provider failed. Nothing was billed for this call."
                                : "The caller disconnected before the answer finished. Nothing was billed."
                            }
                          >
                            {OUTCOME_LABELS[event.outcome]}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="shrink-0 text-right">
                    <div className="text-sm tabular-nums text-foreground">
                      {failed ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        formatCost(event.costUsd)
                      )}
                    </div>
                    <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                      {failed ? "" : `${formatTokens(event.totalTokens)} tokens · `}
                      {formatDuration(event.durationMs)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {hasMore && (
            <div className="flex justify-center pt-1">
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={loadMore}
                disabled={loadingMore}
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="mr-1 animate-spin" size={14} /> Loading…
                  </>
                ) : (
                  `Show more (${total - events.length} left)`
                )}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
