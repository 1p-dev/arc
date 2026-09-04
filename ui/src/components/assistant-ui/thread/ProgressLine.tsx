// The progress line: one line at the tail of a running reply. A ring spinner on
// the left and, beside it, the step the agent is on now. Each new step slides
// up from below and the old one slides up and out; a note the agent wrote
// itself ("[*] Checking your calendar") holds for at least a second, a tool or
// thinking step gives way at once. When the run ends the line blurs away and
// the reply's footer takes its place. The steps it showed are what the
// ProgressLog opens to afterwards.

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ProgressEntry } from "@/lib/progress-entries";
import {
  PROGRESS_DISSOLVE_MS,
  PROGRESS_EXIT_MS,
  pickNextEntry,
  progressHoldFor,
} from "@/lib/progress-queue";

type LineView = {
  current: ProgressEntry | null;
  leaving: ProgressEntry | null;
  /** When `current` first appeared, for the hold. */
  since: number;
};

export function ProgressLine({
  entries,
  active,
  className,
}: {
  entries: readonly ProgressEntry[];
  /** True while the reply is running. Falling edge plays the dissolve. */
  active: boolean;
  className?: string;
}) {
  const [view, setView] = useState<LineView>(() => ({
    current: active ? pickNextEntry(entries, null) : null,
    leaving: null,
    since: Date.now(),
  }));
  const [phase, setPhase] = useState<"live" | "dissolving" | "gone">(active ? "live" : "gone");
  const swapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  // A run that starts on a settled card (a continuation folded onto it) brings
  // the line back; the falling edge blurs it away and then removes it.
  useEffect(() => {
    if (active) {
      setPhase("live");
      return;
    }
    if (swapTimer.current) clearTimeout(swapTimer.current);
    swapTimer.current = null;
    setPhase((prev) => (prev === "live" ? "dissolving" : prev));
    const timer = setTimeout(() => setPhase("gone"), PROGRESS_DISSOLVE_MS);
    return () => clearTimeout(timer);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const swap = () => {
      const previous = viewRef.current;
      const next = pickNextEntry(entries, previous.current?.id ?? null);
      if (!next) return;
      if (previous.current && next.id === previous.current.id) {
        // Same step, newer words (a note still arriving, a thought moving on):
        // refresh in place, no animation.
        if (next !== previous.current) {
          setView({ ...previous, current: next });
        }
        return;
      }
      if (exitTimer.current) clearTimeout(exitTimer.current);
      setView({ current: next, leaving: previous.current, since: Date.now() });
      exitTimer.current = setTimeout(() => {
        setView((v) => (v.leaving ? { ...v, leaving: null } : v));
        exitTimer.current = null;
      }, PROGRESS_EXIT_MS);
    };

    const remaining = progressHoldFor(viewRef.current.current) - (Date.now() - viewRef.current.since);
    const next = pickNextEntry(entries, viewRef.current.current?.id ?? null);
    const isSwap = next && next.id !== viewRef.current.current?.id;
    if (isSwap && remaining > 0) {
      if (swapTimer.current) clearTimeout(swapTimer.current);
      swapTimer.current = setTimeout(() => {
        swapTimer.current = null;
        swap();
      }, remaining);
      return;
    }
    swap();
  }, [entries, active]);

  useEffect(
    () => () => {
      if (swapTimer.current) clearTimeout(swapTimer.current);
      if (exitTimer.current) clearTimeout(exitTimer.current);
    },
    [],
  );

  if (phase === "gone") return null;
  const dissolving = phase === "dissolving";
  const { current, leaving } = view;

  return (
    <div
      className={cn(
        // w-full: the line sits in a flex row and would otherwise shrink to
        // its spinner, leaving the stage 0px wide and the label clipped.
        // text-base: the same size as the reply's own text (operator ruling).
        "progress-line flex h-full w-full min-w-0 items-center gap-2 text-base text-muted-foreground",
        // Blur in on first appearance, blur out at the end; the steps in
        // between only slide and fade.
        dissolving ? "progress-line--dissolve" : "progress-line--appear",
        className,
      )}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="progress-line"
    >
      {/* The house spinner (lucide's arc), turned by its wrapper: Chrome cannot
          composite a transform animation on an SVG, so the span spins. */}
      <span
        className="progress-line__spinner inline-flex shrink-0 animate-spin motion-reduce:animate-none"
        aria-hidden="true"
      >
        <Loader2 className="h-4 w-4" />
      </span>
      <span className="progress-line__stage relative h-full min-w-0 flex-1 overflow-hidden">
        {leaving && (
          <span
            key={`leaving:${leaving.id}`}
            className={cn("progress-line__item progress-line__item--exit", itemTone(leaving))}
            aria-hidden="true"
          >
            <span className="truncate">{leaving.label}</span>
          </span>
        )}
        {current && (
          <span
            key={current.id}
            className={cn(
              "progress-line__item progress-line__item--enter",
              leaving && "progress-line__item--enter-after-exit",
              itemTone(current),
            )}
            data-kind={current.kind}
            data-entry-id={current.id}
          >
            <span className="truncate">{current.label}</span>
          </span>
        )}
      </span>
    </div>
  );
}

function itemTone(entry: ProgressEntry): string {
  if (entry.kind === "thinking" && !entry.transient) return "italic";
  if (entry.status === "failed") return "text-destructive";
  return "";
}
