import { useCallback, useState } from "react";
import { ChevronDown, FoldVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import { noticeClassName, type NoticeTone } from "@/components/ui/notice";
import type { CompactionEpisode, CompactionStatusState } from "@/lib/compaction-episode";
import {
  COMPACTION_CARD_STAGES,
  compactionBarState,
  compactionBarTitle,
  compactionBarTooltip,
  compactionSavingsLabel,
} from "@/lib/compaction-bar";
import { Squiggle } from "./CompactionDivider";
import { useCompactionReport, useGatewayCompactionReportLoader } from "@/lib/compaction-report";
import { compactionStarterText } from "@/lib/compaction-starter";
import { CompactionReportBody } from "./CompactionReportPanel";

/**
 * ONE component for a whole compaction episode.
 *
 * Every stage before the result is one 40 px row on the chat's common notice
 * surface (the surface tier's shadow, no grey fill): the bar itself, with a
 * small blurred chip over its middle holding the stage's icon and short label,
 * 8 px of padding on every side. The edge is the notice accent, an inset shadow
 * that is clear until an ending needs one.
 * There is no heading above it, so the stages have one height and a change of
 * stage moves nothing:
 *
 * - `requested`: "Compaction requested", the light dimmed;
 * - `running`: "Compacting", the light at full brightness;
 * - `cancelled`, `failed`, `skipped`: the same row with the light off, a
 *   stopped one with the warning edge and a failed one with the danger edge.
 *
 * A stage change is a fade in CSS, about 200 ms: every stage's chip is in the
 * DOM and only the current one is shown (the old label fades out, then the new
 * one fades in), the edge fades in and out, and the light fades with its
 * dimming or its end. No script runs it.
 *
 * The result is the pill between two squiggly lines, drawn as the boundary
 * divider draws it, which opens the real result on a click. It sits in the same
 * cell as the row and is the same 40 px, so the hand-over changes no height: the
 * row fades out and the pill fades in just behind it. A compaction first seen already finished
 * (a reload) draws the pill alone.
 *
 * The light is CSS alone (`.compaction-ribbon`, `index.css`): a transform on the
 * compositor with no timer and no state, so React renders the card once per
 * lifecycle state and the sweep keeps its phase across all of them. The rendered
 * node is keyed on the request entry's durable id (stable across reloads,
 * clients and phase transitions), and the converter's episode fold keeps that
 * FIRST entry and folds the later states onto it, so a request becoming a
 * running compaction updates one card in place and the light is never remounted.
 *
 * `data-compaction-episode` and `data-phase` on the root, and `data-state` and
 * `role="status"` on the one live region around the row and the pill, are the
 * seam the tests hold on to. The chips are decoration for the eye; the live
 * region carries the current stage as text for assistive technology.
 */

/** The edge on the row's left, only for an ending that needs a second look. */
const OUTCOME_TONE: Partial<Record<CompactionStatusState, NoticeTone>> = {
  failed: "danger",
  cancelled: "warning",
};

/** The chip icon's colour, by stage. The rest take the muted text colour. */
const ICON_CLASS: Partial<Record<CompactionStatusState, string>> = {
  failed: "text-[hsl(var(--tone-danger-fg))]",
  cancelled: "text-[hsl(var(--tone-warning-fg))]",
};

export function CompactionEpisodeCard({ episode }: { episode: CompactionEpisode }) {
  const barState = compactionBarState(episode.state);
  const completed = episode.state === "completed";
  const [expanded, setExpanded] = useState(false);
  // An episode that was open when it mounted keeps its row under the result
  // pill, so the two cross-fade; one that mounts already finished (a reload)
  // is the pill alone, at rest.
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
  const showRow = !completed || wasLive;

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
        {!completed && <span className="sr-only">{title}</span>}
        {/* The row and the pill share one cell and one height, so handing over moves nothing. */}
        <div className="grid w-full grid-cols-1 py-2">
          {showRow && (
            <div
              data-compaction-row
              data-stage={episode.state}
              aria-hidden={completed || undefined}
              className={cn(
                noticeClassName({ tone }, false),
                "compaction-card relative col-start-1 row-start-1 h-10 p-1",
                completed && "pointer-events-none opacity-0",
              )}
            >
              <div aria-hidden="true" className="compaction-ribbon">
                <span className="compaction-ribbon-glow" />
              </div>
              <div aria-hidden="true" className="compaction-chips pointer-events-none absolute inset-0 grid place-items-center">
                {COMPACTION_CARD_STAGES.map((stage) => (
                  <span
                    key={stage}
                    data-active={stage === episode.state}
                    className="compaction-chip text-sm font-medium leading-4 text-foreground"
                  >
                    <FoldVertical
                      aria-hidden="true"
                      className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground", ICON_CLASS[stage])}
                    />
                    {/* The episode's own words for the stage it is in: a skip that was refused says so. */}
                    {compactionBarTitle(stage === episode.state ? episode : { state: stage })}
                  </span>
                ))}
              </div>
            </div>
          )}
          {completed && (
            <div
              className={cn(
                "col-start-1 row-start-1 flex w-full items-center gap-2",
                wasLive &&
                  "animate-in fade-in-0 duration-200 [animation-delay:60ms] [animation-fill-mode:backwards] motion-reduce:animate-none",
              )}
            >
              <Squiggle />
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
              <Squiggle />
            </div>
          )}
        </div>
      </div>
      {expanded && completed && (
        <CompactionReportBody
          completion={episode.completion}
          // What the request entry says, then what the report list adds (a compaction pi made has no request entry).
          startedBy={compactionStarterText({
            startedBy: data?.startedBy,
            requestSource: episode.requestSource ?? data?.requestSource,
            autoCause: episode.autoCause,
          })}
          loading={loading}
          error={error}
          data={data}
        />
      )}
    </div>
  );
}
