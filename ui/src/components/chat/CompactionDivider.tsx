import { useCallback, useEffect, useId, useRef, useState } from "react";
import { FoldVertical, ChevronDown, Loader2, Sparkles, Copy, Check } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { formatTokenCount } from "@/components/assistant-ui/thread/utils";
import type { UiCompactionCompletion } from "@/lib/message-converter";

interface CompactionDividerProps {
  /** Compaction entry id from the runtime marker; used to match its report. */
  entryId?: string;
  /** Exact report identity returned by an entry-resolution miss. */
  operationId?: string;
  /** Durable outcome diagnostics carried by the completed lifecycle entry. */
  completion?: UiCompactionCompletion;
  /** Open and fetch immediately for an explicit summarised navigation state. */
  initiallyExpanded?: boolean;
  animateEntrance?: boolean;
}

interface CompactionData {
  summary: string;
  firstTurnNo?: number;
  lastTurnNo?: number;
}

interface CompactionReportPayload {
  operationId: string;
  compactionEntryId: string;
  report: string;
  coveredRange: {
    firstTurnNo?: number;
    lastTurnNo?: number;
  };
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB", {
  maximumFractionDigits: 0,
});

function formatExactTokens(value: number): string {
  return exactTokenFormatter.format(value);
}

function describeHistoryStatus(completion: UiCompactionCompletion): string | null {
  if (completion.reportStatus === "reportless") return "Not recorded";
  if (completion.reportStatus !== "persisted") return null;
  if (completion.reportIndexed === true) return "Saved and searchable";
  if (completion.reportIndexed === false) return "Saved; search indexing not confirmed";
  return "Saved";
}

function readCompactionReport(value: unknown): CompactionReportPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const operationId = typeof record.operationId === "string" ? record.operationId.trim() : "";
  const compactionEntryId = typeof record.compactionEntryId === "string"
    ? record.compactionEntryId.trim()
    : "";
  if (!operationId || !compactionEntryId || typeof record.report !== "string") return null;
  const rawRange = record.coveredRange;
  const range = rawRange && typeof rawRange === "object" && !Array.isArray(rawRange)
    ? rawRange as Record<string, unknown>
    : {};
  const firstTurnNo = typeof range.firstTurnNo === "number" &&
    Number.isSafeInteger(range.firstTurnNo) && range.firstTurnNo > 0
    ? range.firstTurnNo
    : undefined;
  const lastTurnNo = typeof range.lastTurnNo === "number" &&
    Number.isSafeInteger(range.lastTurnNo) && range.lastTurnNo > 0
    ? range.lastTurnNo
    : undefined;
  return {
    operationId,
    compactionEntryId,
    report: record.report,
    coveredRange: {
      ...(firstTurnNo === undefined ? {} : { firstTurnNo }),
      ...(lastTurnNo === undefined ? {} : { lastTurnNo }),
    },
  };
}

/** A thin repeating sine wave that fills its container width. Shared by the
 *  compaction and model-switch dividers. */
export function Squiggle({ animate = false }: { animate?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      className={`h-2 flex-1 text-border ${animate ? "squiggle-zoom-in" : ""}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <pattern id={id} width="12" height="8" patternUnits="userSpaceOnUse">
          <path
            d="M0 4 Q 3 0 6 4 T 12 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
          />
        </pattern>
      </defs>
      <rect width="100%" height="8" fill={`url(#${id})`} />
    </svg>
  );
}

/**
 * Visual divider drawn where the runtime compacted the conversation. The
 * runtime emits a lightweight `__openclaw.kind:"compaction"` marker (entry id
 * only); the durable compaction history is fetched lazily through the compatibility
 * `chat.reports.list` RPC when the user expands the divider, so it never bloats chat.history.
 */
export function CompactionDivider({
  entryId,
  operationId,
  completion,
  initiallyExpanded = false,
  animateEntrance = false,
}: CompactionDividerProps) {
  const gw = useGateway();
  const { sessionKey } = useChatComposer();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<CompactionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fetchingRef = useRef(false);

  const copySummary = useCallback(() => {
    if (!data?.summary) return;
    navigator.clipboard.writeText(data.summary);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [data]);

  const fetchSummary = useCallback(async () => {
    if (data || fetchingRef.current) return;
    fetchingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const res = await gw.request("chat.reports.list", { sessionKey });
      if (res.ok) {
        const reports = res.payload && typeof res.payload === "object" &&
          Array.isArray((res.payload as { reports?: unknown }).reports)
          ? (res.payload as { reports: unknown[] }).reports
              .map(readCompactionReport)
              .filter((report): report is CompactionReportPayload => report !== null)
          : [];
        // The completion marker's operationId only matches a row whose
        // compaction entry was stamped with it (the safeguard compactor).
        // Rows written for pi's own compaction entries are keyed by the entry
        // id instead, so the entry id is the second key, never a dead end.
        const report =
          (operationId ? reports.find((candidate) => candidate.operationId === operationId) : undefined) ??
          (entryId ? reports.find((candidate) => candidate.compactionEntryId === entryId) : undefined);
        if (!report) {
          setError("No compaction history is recorded for this compaction.");
          return;
        }
        setData({
          summary: report.report,
          firstTurnNo: report.coveredRange.firstTurnNo,
          lastTurnNo: report.coveredRange.lastTurnNo,
        });
      } else {
        setError(res.error?.message ?? "Could not load compaction history");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load compaction history");
    } finally {
      fetchingRef.current = false;
      setLoading(false);
    }
  }, [gw, sessionKey, entryId, operationId, data]);

  useEffect(() => {
    if (!initiallyExpanded) return;
    setExpanded(true);
    void fetchSummary();
  }, [fetchSummary, initiallyExpanded]);

  const toggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) void fetchSummary();
      return next;
    });
  }, [fetchSummary]);

  const turnLabel = data?.firstTurnNo && data.lastTurnNo
    ? data.firstTurnNo === data.lastTurnNo
      ? `Turn ${data.firstTurnNo}`
      : `Turns ${data.firstTurnNo}–${data.lastTurnNo}`
    : null;
  const reduction = completion?.reduction;
  const historyStatus = completion ? describeHistoryStatus(completion) : null;
  const compactSaving = reduction
    ? `~${formatTokenCount(reduction.savingsTokens)} tokens saved`
    : null;
  const hasResultDetails = Boolean(reduction || historyStatus);

  return (
    <div
      className="flex w-full flex-col items-center gap-1.5 py-1"
      data-entry-id={entryId}
    >
      <div className="flex w-full items-center gap-2 text-muted-foreground/50">
        <Squiggle animate={animateEntrance} />
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border
                     bg-card px-2.5 py-1 text-[11px] font-medium text-muted-foreground
                     transition-colors hover:bg-accent hover:text-foreground"
          title={reduction
            ? `Older context was compacted here; approximately ${formatExactTokens(reduction.savingsTokens)} tokens saved`
            : "Conversation history was compacted here"}
        >
          <FoldVertical className="h-3 w-3" />
          <span>Context compacted</span>
          {compactSaving && <span className="opacity-70">· {compactSaving}</span>}
          {turnLabel && <span className="opacity-70">· {turnLabel}</span>}
          <ChevronDown
            className={`h-3 w-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
        <Squiggle animate={animateEntrance} />
      </div>

      {expanded && (
        <div className="w-full max-w-[680px] rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
          {hasResultDetails && (
            <section
              aria-label="Compaction result"
              className="mb-2 border-b border-border/70 pb-2"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Compaction result
              </div>
              <dl className="mt-1.5 grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
                {reduction && (
                  <>
                    <div>
                      <dt className="text-muted-foreground">Older context</dt>
                      <dd className="font-medium tabular-nums text-foreground">
                        {`~${formatExactTokens(reduction.sourcePrefixTokens)} → ~${formatExactTokens(reduction.replacementTokens)} tokens`}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Saved</dt>
                      <dd className="font-medium tabular-nums text-foreground">
                        ~{formatExactTokens(reduction.savingsTokens)} tokens
                      </dd>
                    </div>
                  </>
                )}
                {historyStatus && (
                  <div>
                    <dt className="text-muted-foreground">History summary</dt>
                    <dd className="font-medium text-foreground">{historyStatus}</dd>
                  </div>
                )}
              </dl>
              {reduction && (
                <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                  Estimated figures compare only the older context replaced by the continuation
                  checkpoint. The retained recent conversation and base prompt are outside this
                  comparison.
                </p>
              )}
            </section>
          )}
          {loading && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading compaction history…
            </div>
          )}
          {error && !loading && (
            <div className="text-xs text-[hsl(var(--status-warn))]">{error}</div>
          )}
          {data && !loading && !error && (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="h-3 w-3" />
                  Compaction history
                </span>
                {data.summary && (
                  <button
                    type="button"
                    onClick={copySummary}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 normal-case tracking-normal
                               text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    title="Copy history summary"
                  >
                    {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                )}
              </div>
              {data.summary ? (
                <div className="max-h-[420px] overflow-y-auto pr-1">
                  <MarkdownText text={data.summary} />
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  No compaction history is recorded for this compaction.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
