import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import {
  CheckCircle2, XCircle, AlertTriangle, ChevronDown, ChevronUp,
  Clock, Zap, ArrowLeft, MessageSquare,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { CronRunLogEntry } from "./cron-utils";
import { formatDuration } from "./cron-utils";
import TimeText from "./TimeText";

type Props = {
  jobId: string | null;
  jobName?: string;
  loadRuns: (params: {
    id?: string;
    scope?: "job" | "all";
    limit?: number;
    offset?: number;
    status?: string;
    sortDir?: "asc" | "desc";
  }) => Promise<{ entries: CronRunLogEntry[]; total: number; hasMore: boolean }>;
  onBack: () => void;
  /** Run (by `ts`) to auto-expand, highlight, and scroll to -- set when deep-linked. */
  highlightTs?: number;
};

function RunStatusIcon({ status }: { status?: string }) {
  switch (status) {
    case "ok":
      return <CheckCircle2 className="w-4 h-4 text-green-500" />;
    case "error":
      return <XCircle className="w-4 h-4 text-destructive" />;
    case "skipped":
      return <AlertTriangle className="w-4 h-4 text-yellow-500" />;
    default:
      return <Clock className="w-4 h-4 text-muted-foreground" />;
  }
}

function DeliveryBadge({ status }: { status?: string }) {
  if (!status || status === "not-requested") return null;
  const variants: Record<string, string> = {
    delivered: "text-green-600 border-green-300 bg-green-50 dark:bg-green-950",
    "not-delivered": "text-destructive border-red-300 bg-red-50 dark:bg-red-950",
    unknown: "text-muted-foreground",
  };
  return (
    <Badge variant="outline" className={`text-[10px] ${variants[status] ?? ""}`}>
      {status}
    </Badge>
  );
}

function TokenSummary({ usage }: { usage?: CronRunLogEntry["usage"] }) {
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.input_tokens) parts.push(`${usage.input_tokens} in`);
  if (usage.output_tokens) parts.push(`${usage.output_tokens} out`);
  if (usage.cache_read_tokens) parts.push(`${usage.cache_read_tokens} cache`);
  if (parts.length === 0) return null;
  return <span className="text-[10px] text-muted-foreground">{parts.join(" / ")}</span>;
}

export default function CronRunHistory({ jobId, jobName, loadRuns, onBack, highlightTs }: Props) {
  const [entries, setEntries] = useState<CronRunLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("all");
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);
  const [renderedQuery, setRenderedQuery] = useState({ jobId, loadRuns, statusFilter });
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const requestGenerationRef = useRef(0);
  const currentQueryRef = useRef({ jobId, loadRuns, statusFilter });
  currentQueryRef.current = { jobId, loadRuns, statusFilter };

  if (
    renderedQuery.jobId !== jobId
    || renderedQuery.loadRuns !== loadRuns
    || renderedQuery.statusFilter !== statusFilter
  ) {
    setRenderedQuery({ jobId, loadRuns, statusFilter });
    setEntries([]);
    setTotal(0);
    setHasMore(false);
    setLoading(true);
    setExpandedIdx(null);
  }

  const fetchRuns = useCallback(
    async (offset = 0, append = false) => {
      const requestGeneration = ++requestGenerationRef.current;
      const requestJobId = jobId;
      const requestLoadRuns = loadRuns;
      const requestStatusFilter = statusFilter;
      const isCurrentRequest = () => {
        const currentQuery = currentQueryRef.current;
        return requestGenerationRef.current === requestGeneration
          && currentQuery.jobId === requestJobId
          && currentQuery.loadRuns === requestLoadRuns
          && currentQuery.statusFilter === requestStatusFilter;
      };
      setLoading(true);
      try {
        const result = await loadRuns({
          id: jobId ?? undefined,
          scope: jobId ? "job" : "all",
          limit: 20,
          offset,
          status: statusFilter,
        });
        if (!isCurrentRequest()) return;
        setEntries((prev) => (append ? [...prev, ...result.entries] : result.entries));
        setTotal(result.total);
        setHasMore(result.hasMore);
      } catch {
        // silent
      } finally {
        if (isCurrentRequest()) setLoading(false);
      }
    },
    [jobId, loadRuns, statusFilter],
  );

  useEffect(() => {
    void fetchRuns();
    return () => {
      requestGenerationRef.current += 1;
    };
  }, [fetchRuns]);

  // Auto-expand + scroll to the deep-linked run. If it's past the loaded page,
  // keep loading more (this re-runs as entries grow) until it appears or the
  // history is exhausted, so a deep link to an older run still lands on it.
  useEffect(() => {
    if (highlightTs == null) return;
    const idx = entries.findIndex((e) => e.ts === highlightTs);
    if (idx < 0) {
      if (hasMore && !loading) void fetchRuns(entries.length, true);
      return;
    }
    setExpandedIdx(idx);
    requestAnimationFrame(() => highlightRef.current?.scrollIntoView({ block: "center", behavior: "smooth" }));
  }, [entries, highlightTs, hasMore, loading, fetchRuns]);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" />
        </Button>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-medium truncate">
            {jobName ? `Run history: ${jobName}` : "All run history"}
          </h3>
          <p className="text-xs text-muted-foreground">{total} runs</p>
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-[120px] h-8 text-xs">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All</SelectItem>
            <SelectItem value="ok">OK</SelectItem>
            <SelectItem value="error">Error</SelectItem>
            <SelectItem value="skipped">Skipped</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Entries */}
      {loading && entries.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">Loading runs...</div>
      ) : entries.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">No runs yet</div>
      ) : (
        <div className="space-y-1">
          {entries.map((entry, idx) => {
            const expanded = expandedIdx === idx;
            const isHighlight = highlightTs != null && entry.ts === highlightTs;
            return (
              <div
                key={`${entry.ts}-${idx}`}
                ref={isHighlight ? highlightRef : undefined}
                className={`border rounded-lg ${isHighlight ? "ring-2 ring-primary" : ""}`}
              >
                <button
                  onClick={() => setExpandedIdx(expanded ? null : idx)}
                  className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-muted/50 transition-colors rounded-lg"
                >
                  <RunStatusIcon status={entry.status} />
                  <TimeText
                    ms={entry.ts}
                    className="text-xs text-muted-foreground whitespace-nowrap"
                  />
                  {entry.jobName && !jobId && (
                    <Badge variant="secondary" className="text-[10px] truncate max-w-[120px]">
                      {entry.jobName}
                    </Badge>
                  )}
                  <span className="flex-1" />
                  {entry.durationMs != null && (
                    <span className="text-xs text-muted-foreground flex items-center gap-1">
                      <Zap className="w-3 h-3" />
                      {formatDuration(entry.durationMs)}
                    </span>
                  )}
                  <DeliveryBadge status={entry.deliveryStatus} />
                  {expanded ? (
                    <ChevronUp className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  )}
                </button>
                {expanded && (
                  <div className="px-3 pb-3 space-y-2 border-t">
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 pt-2 text-xs">
                      {entry.model && (
                        <>
                          <span className="text-muted-foreground">Model</span>
                          <span>{entry.provider ? `${entry.provider}/${entry.model}` : entry.model}</span>
                        </>
                      )}
                      {entry.sessionKey && (
                        <>
                          <span className="text-muted-foreground">Transcript</span>
                          <Link
                            to={`/chat/${entry.sessionKey.replaceAll(":", "/")}`}
                            className="inline-flex items-center gap-1 text-primary hover:underline truncate"
                            title={entry.sessionKey}
                          >
                            <MessageSquare className="w-3 h-3 shrink-0" />
                            Open chat transcript
                          </Link>
                        </>
                      )}
                      {entry.runAtMs && (
                        <>
                          <span className="text-muted-foreground">Scheduled for</span>
                          <TimeText ms={entry.runAtMs} />
                        </>
                      )}
                      {entry.nextRunAtMs && (
                        <>
                          <span className="text-muted-foreground">Next run</span>
                          <TimeText ms={entry.nextRunAtMs} />
                        </>
                      )}
                    </div>
                    <TokenSummary usage={entry.usage} />
                    {entry.error && (
                      <div className="text-xs text-destructive bg-red-50 dark:bg-red-950 rounded p-2 font-mono whitespace-pre-wrap">
                        {entry.error}
                      </div>
                    )}
                    {entry.summary && (
                      <div className="text-sm bg-muted rounded p-2.5 max-h-96 overflow-auto prose prose-sm prose-neutral dark:prose-invert max-w-none prose-headings:mt-0 prose-headings:mb-1 prose-headings:text-sm prose-headings:font-semibold prose-p:my-1 prose-p:text-sm prose-p:leading-6 prose-ul:my-1 prose-ol:my-1 prose-li:my-0.5 prose-li:text-sm prose-li:leading-6 prose-pre:my-1 prose-pre:p-2 prose-code:text-xs prose-blockquote:border-l-border prose-blockquote:text-muted-foreground prose-strong:text-foreground prose-table:my-1 prose-hr:my-2">
                        {/* remarkBreaks keeps single newlines as line breaks --
                            summaries are often plain text where the old
                            whitespace-pre-wrap preserved them; without it,
                            markdown would collapse those lines together. */}
                        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{entry.summary}</ReactMarkdown>
                      </div>
                    )}
                    {entry.deliveryError && (
                      <div className="text-xs text-destructive bg-red-50 dark:bg-red-950 rounded p-2">
                        Delivery: {entry.deliveryError}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Load more */}
      {hasMore && (
        <div className="text-center">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => fetchRuns(entries.length, true)}
            disabled={loading}
          >
            {loading ? "Loading..." : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}
