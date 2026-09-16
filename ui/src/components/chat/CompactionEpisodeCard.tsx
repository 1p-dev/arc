import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CompactionEpisode } from "@/lib/compaction-episode";
import {
  compactionBarState,
  compactionBarTitle,
  compactionBarTooltip,
  compactionSavingsLabel,
  createSweepEngine,
  type CompactionBarState,
  type SweepEngine,
} from "@/lib/compaction-bar";
import { Squiggle } from "./CompactionDivider";
import { useCompactionReport, useGatewayCompactionReportLoader } from "@/lib/compaction-report";
import { CompactionReportBody } from "./CompactionReportPanel";

/**
 * ONE component for a whole compaction episode, wearing the operator-selected
 * "Classic" bar (`.local/demos/compacting-bar`, 2026-09-16).
 *
 * It covers the request, the work in progress and the outcome in one 40 px
 * shell that never remounts between them:
 *
 * - `requested`: a centred badge, up to 264 px, "Compaction requested", with
 *   the sweep running underneath at 72%;
 * - `running`: the full conversation width, "Compacting. Please wait.", the
 *   sweep at full brightness; a pointer drags the light and the arrow keys step
 *   it through the native range control;
 * - every final state: the shell contracts into a plain badge, up to 344 px.
 *   A completed compaction shows the real saved-token figure off the completed
 *   entry, sits between the squiggly divider, and opens the real result on a
 *   click; a stopped, failed or skipped one is the plain badge with its title.
 *
 * The rendered node is keyed on the request entry's durable id (stable across
 * reloads, clients and phase transitions), and the converter's episode fold
 * keeps that FIRST entry and folds the later states onto it, so the identity
 * never moves and the canvas mounts once. The sweep's clock lives in the
 * engine (`lib/compaction-bar.ts`), which survives every state change and every
 * resize: the width transitions are animated on the same shell with the same
 * phase. Reduced motion swaps the movement for a stationary pulse and drops the
 * transitions; forced colours drop the canvas and keep the words.
 *
 * `data-compaction-episode` and `data-phase` on the root, and `data-state` and
 * `role="status"` on the bar, are the seam the tests hold on to.
 */
export function CompactionEpisodeCard({ episode }: { episode: CompactionEpisode }) {
  const barState = compactionBarState(episode.state);
  const completed = episode.state === "completed";
  const working = barState === "working";
  const reducedMotion = useReducedMotion();
  const [expanded, setExpanded] = useState(false);

  const barRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scrubRef = useRef<HTMLInputElement>(null);
  const engineRef = useRef<SweepEngine | null>(null);
  const appliedStateRef = useRef<CompactionBarState | null>(null);

  const load = useGatewayCompactionReportLoader();
  const { loading, data, error, fetchSummary, turnLabel } = useCompactionReport(
    {
      entryId: episode.compactionEntryId,
      operationId: episode.operationId ?? episode.completion?.operationId,
    },
    load,
  );

  // One engine, one canvas, for the life of the episode. The mount lands
  // straight in the current state with no transition, so a historical
  // completed compaction is the plain result from its first frame and never
  // replays the sweep.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const canvas = canvasRef.current;
    if (!bar || !canvas) return;
    const engine = createSweepEngine({ bar, canvas, scrub: scrubRef.current });
    engineRef.current = engine;
    engine.setReducedMotion(reducedMotion);
    engine.setState(barState, { animate: false });
    appliedStateRef.current = barState;
    return () => {
      engine.destroy();
      engineRef.current = null;
      appliedStateRef.current = null;
    };
    // Mount only: later states go through the effect below, on the same engine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A state change after mount: React has already committed the new classes,
  // so the engine measures the destination width and animates from the last
  // one it knew. The clock is untouched.
  useLayoutEffect(() => {
    const engine = engineRef.current;
    if (!engine || appliedStateRef.current === barState) return;
    appliedStateRef.current = barState;
    engine.setState(barState);
  }, [barState]);

  useEffect(() => {
    engineRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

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
  const squiggleClass = cn(
    "compaction-bar-squiggle transition-opacity [transition-duration:240ms] motion-reduce:transition-none",
    completed ? "opacity-100" : "opacity-0",
  );

  return (
    <div
      data-compaction-episode={episode.id}
      data-phase={episode.phase}
      {...(episode.requestSource ? { "data-request-source": episode.requestSource } : {})}
      {...(completed && episode.compactionEntryId ? { "data-entry-id": episode.compactionEntryId } : {})}
      className="my-2 flex w-full flex-col items-center gap-1.5"
    >
      <div className={cn("flex w-full items-center py-2", completed ? "gap-2" : "gap-0")}>
        <Squiggle className={squiggleClass} />
        <div
          ref={barRef}
          role="status"
          aria-live="polite"
          data-state={barState}
          className={cn(
            "compaction-bar relative isolate flex h-10 shrink-0 items-center justify-center overflow-hidden rounded-[12px] bg-muted text-foreground",
            barState === "requested" && "w-[min(264px,100%)]",
            barState === "working" && "w-full",
            // 344 px is the result badge's size, and its floor rather than its
            // cap: the label gains "· Turns n-m" once the report loads, which
            // the fixed width clipped -- 4.5 px off each end at the old size
            // and 32 px at this one, because the content is centred and the
            // shell hides its overflow. It grows to fit and no further than
            // the conversation, which is what the boundary divider's badge,
            // the same line on the surfaces no episode claims, already does.
            barState === "result" &&
              "w-fit min-w-[min(344px,calc(100%-16px))] max-w-[calc(100%-16px)]",
          )}
        >
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 block h-full w-full transition-opacity duration-200",
              barState === "requested" && "opacity-[0.72]",
              barState === "working" && "opacity-100",
              barState === "result" && "opacity-0",
            )}
          />
          {completed ? (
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
          ) : (
            <span
              className={cn(
                "compaction-bar-label relative z-[1] whitespace-nowrap font-medium text-foreground",
                working ? "px-6 py-1 text-sm" : "px-3.5 py-2 text-xs",
              )}
            >
              {title}
            </span>
          )}
          <input
            ref={scrubRef}
            type="range"
            className="compaction-bar-scrub"
            min={0}
            max={100}
            step={0.1}
            defaultValue={0}
            hidden={!working}
            disabled={!working || reducedMotion}
            aria-label="Play with the light"
            title="Drag the light, or use the arrow keys"
          />
        </div>
        <Squiggle className={squiggleClass} />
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

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** The OS preference, live. A motion decision, not a layout one. */
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.(REDUCED_MOTION_QUERY);
    if (!query) return;
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}
