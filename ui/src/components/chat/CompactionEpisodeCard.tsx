import { useCallback, useState } from "react";
import { ChevronDown, FoldVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import { Notice, NoticeTitle, type NoticeTone } from "@/components/ui/notice";
import type { CompactionEpisode, CompactionStatusState } from "@/lib/compaction-episode";
import {
  compactionBarState,
  compactionBarTitle,
  compactionBarTooltip,
  compactionSavingsLabel,
} from "@/lib/compaction-bar";
import { Squiggle } from "./CompactionDivider";
import { useCompactionReport, useGatewayCompactionReportLoader } from "@/lib/compaction-report";
import { CompactionReportBody } from "./CompactionReportPanel";

/**
 * ONE component for a whole compaction episode.
 *
 * Every stage before the result is the chat's common notice card (`Notice`:
 * the surface tier's shadow on the page tone, no grey fill):
 *
 * - `requested`: "Compaction requested", with the ribbon dimmed;
 * - `running`: "Compacting. Please wait.", the ribbon at full brightness;
 * - `cancelled`, `failed`, `skipped`: the card with its title and no ribbon,
 *   a failed one with the danger bar and a stopped one with the warning bar.
 *
 * The result is the pill between two squiggly lines, drawn as the boundary
 * divider draws it, which opens the real result on a click.
 *
 * The ribbon is CSS alone (`.compaction-ribbon`, `index.css`): a transform on
 * the compositor with no timer and no state, so React renders the card once
 * per lifecycle state and the sweep keeps its phase across all of them.
 * The rendered node is keyed on the request entry's durable id (stable across
 * reloads, clients and phase transitions), and the converter's episode fold
 * keeps that FIRST entry and folds the later states onto it, so a request
 * becoming a running compaction updates one card in place and the ribbon is
 * never remounted.
 *
 * `data-compaction-episode` and `data-phase` on the root, and `data-state` and
 * `role="status"` on the one live region around the card and the pill, are the
 * seam the tests hold on to.
 */

/** The bar on the card's left edge, only for an outcome that needs a second look. */
const OUTCOME_TONE: Partial<Record<CompactionStatusState, NoticeTone>> = {
  failed: "danger",
  cancelled: "warning",
};

export function CompactionEpisodeCard({ episode }: { episode: CompactionEpisode }) {
  const barState = compactionBarState(episode.state);
  const completed = episode.state === "completed";
  const [expanded, setExpanded] = useState(false);
  // A card that was open when it mounted fades its squiggles in when the
  // compaction completes; one that mounts already complete (a reload) is at rest.
  const [wasLive] = useState(barState !== "result");

  const load = useGatewayCompactionReportLoader();
  const { loading, data, error, fetchSummary, turnLabel } = useCompactionReport(
    {
      entryId: episode.compactionEntryId,
      operationId: episode.operationId ?? episode.completion?.operationId,
    },
    load,
  );

  const toggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) void fetchSummary();
      return next;
    });
  }, [fetchSummary]);

  const title = compactionBarTitle(episode);
  const savings = compactionSavingsLabel(episode);
  const tooltip = compactionBarTooltip(episode);
  const tone = OUTCOME_TONE[episode.state];
  // The squiggles take the 240 ms fade the old shell's contraction ran under.
  const entrance = wasLive ? "animate-in fade-in-0 duration-[240ms] motion-reduce:animate-none" : undefined;

  return (
    <div
      data-compaction-episode={episode.id}
      data-phase={episode.phase}
      {...(episode.requestSource ? { "data-request-source": episode.requestSource } : {})}
      {...(completed && episode.compactionEntryId ? { "data-entry-id": episode.compactionEntryId } : {})}
      className="my-2 flex w-full flex-col items-center gap-1.5"
    >
      {/* One live region for every state, so the completion is announced as a change inside it rather than as a region that has just appeared. */}
      <div role="status" aria-live="polite" data-state={barState} className="w-full">
        {completed ? (
          <div className="flex w-full items-center gap-2 py-2">
            <Squiggle className={entrance} />
            <div
              // 344 px is the pill's floor rather than its cap: the label gains
              // "· Turns n-m" once the report loads, which a fixed width clipped.
              // It grows to fit and no further than the conversation, as the
              // boundary divider's pill, the same line on the surfaces no
              // episode claims, already does.
              className="compaction-bar relative isolate flex h-10 w-fit min-w-[min(344px,calc(100%-16px))] max-w-[calc(100%-16px)] shrink-0 items-center justify-center overflow-hidden rounded-[12px] bg-muted text-foreground"
            >
              <button
                type="button"
                onClick={toggle}
                aria-expanded={expanded}
                title={tooltip}
                className="relative z-[1] flex h-full w-full items-center justify-center gap-1.5 whitespace-nowrap px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span>{title}</span>
                {savings && <span className="text-muted-foreground">· {savings}</span>}
                {turnLabel && <span className="text-muted-foreground">· {turnLabel}</span>}
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "h-3 w-3 shrink-0 text-muted-foreground transition-transform",
                    expanded && "rotate-180",
                  )}
                />
              </button>
            </div>
            <Squiggle className={entrance} />
          </div>
        ) : (
          <Notice tone={tone} accent={tone !== undefined} className="compaction-card w-full">
            <FoldVertical aria-hidden="true" />
            <NoticeTitle>{title}</NoticeTitle>
            {barState !== "result" && (
              <div
                aria-hidden="true"
                className={cn(
                  "compaction-ribbon mt-2.5 transition-opacity duration-200 motion-reduce:transition-none",
                  barState === "requested" && "opacity-70",
                )}
              >
                <span className="compaction-ribbon-glow" />
              </div>
            )}
          </Notice>
        )}
      </div>
      {expanded && completed && (
        <CompactionReportBody
          completion={episode.completion}
          loading={loading}
          error={error}
          data={data}
        />
      )}
    </div>
  );
}
