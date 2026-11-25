import { useCallback, useEffect, useId, useState } from "react";
import { FoldVertical, ChevronDown } from "lucide-react";
import { formatTokenCount } from "@/components/assistant-ui/thread/utils";
import type { UiCompactionCompletion } from "@/lib/message-converter";
import { useCompactionReport, useGatewayCompactionReportLoader } from "@/lib/compaction-report";
import { compactionStarterText } from "@/lib/compaction-starter";
import { formatExactTokens } from "@/lib/exact-tokens";
import { CompactionReportBody } from "./CompactionReportPanel";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";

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

/** A thin repeating sine wave that fills its container width. Shared by the
 *  compaction and model-switch dividers and the compaction episode's result. */
export function Squiggle({ animate = false, className = "" }: { animate?: boolean; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      className={`h-2 flex-1 text-border ${animate ? "squiggle-zoom-in" : ""} ${className}`}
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
 * runtime emits a lightweight `__playerOne.kind:"compaction"` marker (entry id
 * only); the durable compaction history is fetched lazily through the compatibility
 * `chat.reports.list` RPC when the user expands the divider, so it never bloats chat.history.
 *
 * Since 2026-09-16 a boundary that belongs to a compaction EPISODE is folded
 * onto the episode's own component (`CompactionEpisodeCard`), whose result
 * state is this same badge and this same expanded report. This divider renders
 * the boundaries nothing claims: pi's own compactions, transcripts older than
 * the lifecycle entries, and the summarised-navigation notice.
 */
export function CompactionDivider({
  entryId,
  operationId,
  completion,
  initiallyExpanded = false,
  animateEntrance = false,
}: CompactionDividerProps) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const load = useGatewayCompactionReportLoader();
  const { loading, data, error, fetchSummary, turnLabel } = useCompactionReport(
    { entryId, operationId },
    load,
  );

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

  const reduction = completion?.reduction;
  const compactSaving = reduction
    ? `~${formatTokenCount(reduction.savingsTokens)} tokens saved`
    : null;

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
                     bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground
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

      {/* Opens and closes as a whole, kept drawn while it closes (the operator's principles of 25 Nov 2026, "expand and
          collapse never jump"). */}
      <Collapsible open={expanded}>
        <CollapsibleContent>
          <CompactionReportBody
            completion={completion}
            // No episode claims this boundary, so only the report list can say what started it.
            startedBy={data ? compactionStarterText(data) : null}
            loading={loading}
            error={error}
            data={data}
          />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
