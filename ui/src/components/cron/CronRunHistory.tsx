import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { ChevronDown, ChevronRight, Clock, MessageSquare } from "lucide-react";

import type { RunOutcome } from "@/components/dashboard/run-rows";
import { Button } from "@/components/ui/button";
import { afterAnimations } from "@/components/ui-cards/components/motion";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatRelative, formatRuntime } from "@/lib/automations";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { cn } from "@/lib/utils";
import type { CronRunLogEntry } from "./cron-utils";
import { formatAbsolute } from "./cron-utils";
import { firstLine, formatWhen, OUTCOME_WORD, runOutcome } from "./scheduled-model";
import {
  SCHEDULED_CARD,
  SCHEDULED_FOOTER,
  SCHEDULED_GROUP_FILL,
  SCHEDULED_HEADER_ROW,
  SCHEDULED_ROW_HOVER,
  STATUS_ICON,
  STATUS_TEXT,
} from "./scheduled-styles";
import { ScheduledEmptyRow } from "./scheduled-ui";

type LoadRuns = (params: {
  id?: string;
  scope?: "job" | "all";
  limit?: number;
  offset?: number;
  status?: string;
  sortDir?: "asc" | "desc";
}) => Promise<{ entries: CronRunLogEntry[]; total: number; hasMore: boolean }>;

type Props = {
  /** One job's runs, or every job's in the scope when null. */
  jobId: string | null;
  loadRuns: LoadRuns;
  /** Run (by `ts`) to open, mark and scroll to: set when deep-linked. */
  highlightTs?: number;
  /** The section's heading. */
  title?: string;
  /** Runs per page. */
  pageSize?: number;
  /** Re-reads the first page when it changes: a run finished, or Run now. */
  refreshKey?: string | number;
  /** The page's clock, for "2h ago". */
  now?: number;
};

const STATUS_OPTIONS = [
  { value: "all", label: "All runs" },
  { value: "ok", label: "Done" },
  { value: "error", label: "Failed" },
  { value: "skipped", label: "Skipped" },
];

const RUN_GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 md:grid-cols-[2rem_minmax(0,1fr)_5rem_8.5rem_1rem] md:gap-x-4";

const OUTCOME_TILE: Record<RunOutcome, string> = {
  done: "bg-[hsl(var(--status-done)/0.12)]",
  failed: "bg-[hsl(var(--tone-danger)/0.12)]",
  stopped: "bg-muted",
  skipped: "bg-muted",
};

function OutcomeTile({ outcome }: { outcome: RunOutcome | null }) {
  const Icon = outcome ? STATUS_ICON[outcome] ?? Clock : Clock;
  return (
    <span
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-[10px]",
        outcome ? cn(OUTCOME_TILE[outcome], STATUS_TEXT[outcome]) : "bg-muted text-muted-foreground",
      )}
    >
      <Icon aria-hidden className="h-4 w-4" />
    </span>
  );
}

function tokenSummary(usage: CronRunLogEntry["usage"]): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (usage.input_tokens) parts.push(`${usage.input_tokens} in`);
  if (usage.output_tokens) parts.push(`${usage.output_tokens} out`);
  if (usage.cache_read_tokens) parts.push(`${usage.cache_read_tokens} cache`);
  return parts.length ? parts.join(" / ") : null;
}

const DELIVERY_WORDS: Record<string, string> = {
  delivered: "Delivered",
  "not-delivered": "Not delivered",
  unknown: "Unknown",
};

/** Everything a finished run recorded: its facts, its error, its result. */
function RunDetails({ entry, id }: { entry: CronRunLogEntry; id: string }) {
  const facts: Array<[string, ReactNode]> = [];
  if (entry.runAtMs) facts.push(["Scheduled for", formatAbsolute(entry.runAtMs)]);
  facts.push(["Finished", formatAbsolute(entry.ts)]);
  if (entry.durationMs != null) facts.push(["Took", formatRuntime(entry.durationMs)]);
  if (entry.model) facts.push(["Model", entry.provider ? `${entry.provider}/${entry.model}` : entry.model]);
  if (entry.deliveryStatus && entry.deliveryStatus !== "not-requested") {
    facts.push(["Delivery", DELIVERY_WORDS[entry.deliveryStatus] ?? entry.deliveryStatus]);
  }
  const tokens = tokenSummary(entry.usage);
  if (tokens) facts.push(["Tokens", tokens]);
  if (entry.sessionKey) {
    facts.push([
      "Transcript",
      <Link
        to={chatPathForSessionKey(entry.sessionKey)}
        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
        title={entry.sessionKey}
      >
        <MessageSquare aria-hidden className="h-3 w-3 shrink-0" />
        Open chat transcript
      </Link>,
    ]);
  }
  return (
    <div id={id} className="space-y-3 px-4 pb-4 pt-1 md:pl-16">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 truncate text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {entry.error ? (
        <Notice tone="danger" accent compact>
          <NoticeText className="whitespace-pre-wrap break-words font-mono text-xs">{entry.error}</NoticeText>
        </Notice>
      ) : null}
      {entry.summary ? (
        <div className="prose prose-sm prose-neutral max-h-96 max-w-none overflow-auto rounded-xl bg-sidebar p-3 text-sm dark:prose-invert prose-headings:mb-1 prose-headings:mt-0 prose-headings:text-sm prose-headings:font-semibold prose-p:my-1 prose-p:text-sm prose-p:leading-6 prose-blockquote:border-l-border prose-blockquote:text-muted-foreground prose-strong:text-foreground prose-code:text-xs prose-pre:my-1 prose-pre:p-2 prose-ol:my-1 prose-ul:my-1 prose-li:my-0.5 prose-li:text-sm prose-li:leading-6 prose-table:my-1 prose-hr:my-2">
          {/* remarkBreaks keeps single newlines as line breaks: summaries are
              often plain text, and markdown would run those lines together. */}
          <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={OUTSIDE_LINK_COMPONENTS}>{entry.summary}</ReactMarkdown>
        </div>
      ) : null}
      {entry.modelNotice ? (
        <Notice tone="warning" accent compact>
          <NoticeText>{entry.modelNotice}</NoticeText>
        </Notice>
      ) : null}
      {entry.deliveryError ? (
        <Notice tone="warning" accent compact>
          <NoticeText>Delivery: {entry.deliveryError}</NoticeText>
        </Notice>
      ) : null}
    </div>
  );
}

function RunRow({
  entry,
  now,
  jobView,
  expanded,
  highlighted,
  onToggle,
  rowRef,
}: {
  entry: CronRunLogEntry;
  now: number;
  /** On a job's page: the run opens in place. Across jobs: it links to its job's page. */
  jobView: boolean;
  expanded: boolean;
  highlighted: boolean;
  onToggle: () => void;
  rowRef?: Ref<HTMLLIElement>;
}) {
  const detailsId = useId();
  const outcome = runOutcome(entry.status);
  const word = outcome ? OUTCOME_WORD[outcome] : "Finished";
  const result = firstLine(entry.error) ?? firstLine(entry.summary);
  const undelivered = entry.deliveryStatus === "not-delivered" ? "Not delivered" : null;
  const title = jobView ? word : entry.jobName || entry.jobId;
  const sub = [jobView ? null : word, undelivered, result].filter(Boolean).join(" · ");
  const href = `/cron/${encodeURIComponent(entry.jobId)}/${entry.ts}`;
  const target = "block truncate text-sm font-semibold text-foreground after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

  return (
    <li
      ref={rowRef}
      data-run-ts={entry.ts}
      className={cn(
        "border-t border-border transition-colors first:border-t-0",
        (expanded || highlighted) && SCHEDULED_GROUP_FILL,
        // The deep-linked run: the selection ring, inside the row so the
        // card's rounded clip never cuts it (ui-surfaces, "Selected").
        highlighted && "shadow-[inset_0_0_0_1.5px_hsl(var(--ring)/0.35)]",
      )}
    >
      <div className={cn(RUN_GRID, SCHEDULED_ROW_HOVER, "relative px-4 py-3 transition-colors")}>
        <OutcomeTile outcome={outcome} />
        <div className="min-w-0">
          {jobView ? (
            <button type="button" aria-expanded={expanded} aria-controls={detailsId} onClick={onToggle} className={cn(target, "text-left")}>
              {title}
            </button>
          ) : (
            <Link to={href} className={target}>{title}</Link>
          )}
          {sub ? <div className="mt-0.5 truncate text-xs text-muted-foreground" title={sub}>{sub}</div> : null}
        </div>
        <div className="hidden text-right text-sm tabular-nums text-foreground md:block">
          {entry.durationMs != null ? formatRuntime(entry.durationMs) : "–"}
        </div>
        <div className="whitespace-nowrap text-right" title={formatAbsolute(entry.ts)}>
          <div className="text-sm tabular-nums text-foreground">{formatRelative(entry.ts, now)}</div>
          <div className="hidden text-xs text-muted-foreground md:block">{formatWhen(entry.ts, now)}</div>
        </div>
        <div className="hidden justify-end md:flex">
          {jobView ? (
            <ChevronDown aria-hidden className={cn("h-4 w-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-180")} />
          ) : (
            <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />
          )}
        </div>
      </div>
      {jobView ? (
        <ExpandingBody open={expanded}>
          <RunDetails entry={entry} id={detailsId} />
        </ExpandingBody>
      ) : null}
    </li>
  );
}

const runKey = (entry: Pick<CronRunLogEntry, "jobId" | "ts">) => `${entry.jobId}:${entry.ts}`;

/**
 * A scheduled job's runs, newest first, on the Scheduled surface. On a job's
 * page each run opens in place to its result, error, model, delivery and
 * transcript, and a deep link (`/cron/<jobId>/<runTs>`) opens, marks and
 * scrolls to its run, loading older pages until it appears. With no job it
 * lists the scope's latest runs across jobs, each linking to its job's page.
 */
export default function CronRunHistory({
  jobId,
  loadRuns,
  highlightTs,
  title = "Runs",
  pageSize = 20,
  refreshKey,
  now: nowProp,
}: Props) {
  const [entries, setEntries] = useState<CronRunLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("all");
  // The deep-linked run is there open from its first paint, so the scroll to it below measures its whole height.
  const [expandedKey, setExpandedKey] = useState<string | null>(
    jobId !== null && highlightTs != null ? runKey({ jobId, ts: highlightTs }) : null,
  );
  const [renderedQuery, setRenderedQuery] = useState({ jobId, loadRuns, statusFilter });
  const highlightRef = useRef<HTMLLIElement | null>(null);
  // The deep-linked run (its `ts`) that has been opened, to scroll to once.
  const [openedTs, setOpenedTs] = useState<number | null>(null);
  const requestGenerationRef = useRef(0);
  const currentQueryRef = useRef({ jobId, loadRuns, statusFilter });
  currentQueryRef.current = { jobId, loadRuns, statusFilter };
  const now = nowProp ?? Date.now();
  const jobView = jobId !== null;

  // A new job, scope or filter clears the list at once, so a slow answer for
  // the old one can never paint under the new heading.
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
    setExpandedKey(null);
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
          limit: pageSize,
          offset,
          status: statusFilter,
        });
        if (!isCurrentRequest()) return;
        setEntries((prev) => (append ? [...prev, ...result.entries] : result.entries));
        setTotal(result.total);
        setHasMore(result.hasMore);
      } catch {
        // A failed read leaves what is shown; the next refresh tries again.
      } finally {
        if (isCurrentRequest()) setLoading(false);
      }
    },
    [jobId, loadRuns, statusFilter, pageSize],
  );

  useEffect(() => {
    void fetchRuns();
    return () => {
      requestGenerationRef.current += 1;
    };
  }, [fetchRuns, refreshKey]);

  // Open and scroll to the deep-linked run. If it is past the loaded page,
  // keep loading (this re-runs as entries grow) until it appears or the
  // history runs out, so a link to an older run still lands on it.
  useEffect(() => {
    if (highlightTs == null || !jobView) return;
    const entry = entries.find((item) => item.ts === highlightTs);
    if (!entry) {
      if (hasMore && !loading) void fetchRuns(entries.length, true);
      return;
    }
    if (openedTs === highlightTs) return;
    setExpandedKey(runKey(entry));
    setOpenedTs(highlightTs);
  }, [entries, highlightTs, openedTs, hasMore, loading, fetchRuns, jobView]);

  // A link followed on this page opens the run with a slide, and at its start there is no height to centre: scroll once
  // its details stand open. With no slide (open from its first paint, or motion off) that is in the next frame. The
  // wait starts a frame late because Radix measures the details as they open, which starts their slide over.
  useEffect(() => {
    const row = highlightRef.current;
    if (openedTs === null || !row) return;
    let current = true;
    const frame = requestAnimationFrame(() =>
      afterAnimations(
        row.querySelector("[data-state]"),
        () => {
          if (current) row.scrollIntoView({ block: "center" });
        },
        { subtree: true },
      ),
    );
    return () => {
      current = false;
      cancelAnimationFrame(frame);
    };
  }, [openedTs]);

  const footer = hasMore ? (
    <div className={SCHEDULED_FOOTER}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="my-1 h-8 text-xs text-muted-foreground"
        onClick={() => void fetchRuns(entries.length, true)}
        disabled={loading}
      >
        {loading ? "Loading..." : "Show more"}
      </Button>
    </div>
  ) : null;

  return (
    <section aria-label={title} className="w-full">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-1">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        {!loading || entries.length > 0 ? (
          <span className="text-sm tabular-nums text-muted-foreground">{total}</span>
        ) : null}
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger aria-label="Run status" className="ml-auto h-8 w-[8.5rem] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} className="text-xs">
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className={SCHEDULED_CARD}>
        {entries.length > 0 ? (
          <div aria-hidden className={cn(RUN_GRID, SCHEDULED_HEADER_ROW)}>
            <span />
            <span>{jobView ? "Run" : "Job"}</span>
            <span className="text-right">Took</span>
            <span className="text-right">Finished</span>
            <span />
          </div>
        ) : null}
        <ul aria-label={title}>
          {loading && entries.length === 0 ? (
            <ScheduledEmptyRow loading>Loading runs...</ScheduledEmptyRow>
          ) : entries.length === 0 ? (
            <ScheduledEmptyRow>{statusFilter === "all" ? "No runs yet" : "No runs match this status"}</ScheduledEmptyRow>
          ) : (
            entries.map((entry) => {
              const key = runKey(entry);
              const isHighlight = jobView && highlightTs != null && entry.ts === highlightTs;
              return (
                <RunRow
                  key={key}
                  entry={entry}
                  now={now}
                  jobView={jobView}
                  expanded={expandedKey === key}
                  highlighted={isHighlight}
                  onToggle={() => setExpandedKey((current) => (current === key ? null : key))}
                  rowRef={isHighlight ? highlightRef : undefined}
                />
              );
            })
          )}
        </ul>
        {footer}
      </div>
    </section>
  );
}
