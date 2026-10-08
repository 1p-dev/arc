// The progress line: one line at the tail of a running reply. The house
// spinner on the left and, beside it, the step the agent is on now. Each
// change of step is a strict sequence run by ProgressLineController: the
// words on show rise away and fade, then the words change, then the new
// words rise into place and rest for their hold. The sequence belongs to the
// chat, not to this component: the card under the line is replaced during a
// run (the streamed overlay giving way to the durable row), and the new line
// re-attaches to the running sequence and carries on. When the reply lands
// the whole line blurs away; when it first appears it blurs in. The steps it
// showed are what the ProgressLog opens to afterwards.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Loader2 } from "lucide-react";
import { chatDebug } from "@/lib/chat-debug";
import { cn } from "@/lib/utils";
import type { ProgressEntry } from "@/lib/progress-entries";
import { progressLineWording } from "@/lib/progress-line-wording";
import { PROGRESS_HINT_LINE_CLASS, PROGRESS_HINT_SEPARATOR, splitProgressLabel } from "@/lib/progress-hints";
import {
  MARK_CLASS,
  PROGRESS_DISSOLVE_MS,
  acquireSequence,
  createDomStage,
  progressMotionStyle,
  releaseSequence,
  restartSequence,
  writeLetters,
  type ProgressLineController,
} from "@/lib/progress-line-motion";

function toneFor(entry: ProgressEntry | null): string {
  if (!entry) return "";
  if (entry.kind === "thinking" && !entry.transient) return "italic";
  if (entry.status === "failed") return "text-destructive";
  return "";
}

export function ProgressLine({
  entries,
  active,
  sequenceKey,
  handoff = false,
  onOpenLog,
  hidden = false,
  className,
}: {
  entries: readonly ProgressEntry[];
  /** True while the reply is running. Falling edge plays the dissolve. */
  active: boolean;
  /** The chat this line belongs to; its running sequence survives a remount. */
  sequenceKey: string;
  /**
   * The card under this line is being replaced while the run goes on: the
   * line leaves without a dissolve and leaves the sequence for its successor.
   */
  handoff?: boolean;
  /** Clicking the line opens the log of what has happened so far. */
  onOpenLog?: () => void;
  /**
   * The log is open: it shows every step live, so the line (which runs
   * behind) is hidden while it stays in step, ready for when the log closes.
   */
  hidden?: boolean;
  className?: string;
}) {
  const [phase, setPhase] = useState<"live" | "dissolving" | "gone">(active ? "live" : "gone");
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // The blur-in plays for a new sequence: a line that took over a running
  // one continues without it; a line that comes back after blurring away
  // (more work after the answer) is a new phase and blurs in again.
  const [blurIn, setBlurIn] = useState(false);

  const wordsRef = useRef<HTMLSpanElement>(null);
  const controllerRef = useRef<ProgressLineController | null>(null);
  const stageRef = useRef<ReturnType<typeof createDomStage> | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const canOpenRef = useRef(Boolean(onOpenLog));
  canOpenRef.current = Boolean(onOpenLog);
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  // Whether this instance has been live at all: a rising edge on a line that
  // never was (mounted a frame before its card was marked running) is not a
  // return after the answer, and must neither restart nor blur.
  const wasLiveRef = useRef(active);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  // The words are written straight to the element by the stage, outside
  // React's render, so a re-render never disturbs a motion in flight.
  const [shown, setShown] = useState<ProgressEntry | null>(null);

  // The line's element exists only while it is not "gone"; the sequence is
  // acquired whenever it appears, so a line that mounts a frame before its
  // card is marked running still takes over the running sequence.
  const mounted = phase !== "gone";
  useLayoutEffect(() => {
    const el = wordsRef.current;
    if (!mounted || !el) return;
    const stage = createDomStage(el, (entry) => {
      // The line's wording for the step; the log keeps the real name. The
      // thing the step names wears its kind's colour.
      const parts = entry ? splitProgressLabel(entry.label, entry.verb, entry.hint) : null;
      if (parts) {
        const hintText = progressLineWording(parts.hint.text);
        const head = `${parts.verb}${PROGRESS_HINT_SEPARATOR}`;
        writeLetters(el, `${head}${hintText}${progressLineWording(parts.suffix)}`, {
          start: head.length,
          end: head.length + hintText.length,
          kind: parts.hint.kind,
          className: PROGRESS_HINT_LINE_CLASS[parts.hint.kind],
        });
      } else {
        writeLetters(el, progressLineWording(entry?.label ?? ""));
      }
      // A light chevron as the last character of the words, so it moves
      // with them (operator, 2026-09-06); not a letter, so the ripple leaves
      // it alone, and not for the reader.
      if (entry && canOpenRef.current) {
        // The house chevron drawn inline (the arrowhead glyph read as a
        // small v), in the text's own colour but lighter, a little way off
        // the last letter (operator, 2026-09-06).
        const mark = document.createElement("span");
        // A zero-height box on the baseline, the chevron hung above it: the
        // mark then adds nothing to the line box, which had lifted the words
        // a pixel off the spinner (operator, 2026-09-06).
        mark.className = `${MARK_CLASS} relative ml-2.5 inline-block h-0 align-baseline leading-none text-foreground/15`;
        mark.setAttribute("aria-hidden", "true");
        mark.innerHTML =
          '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;position:relative;top:-11px"><path d="m6 9 6 6 6-6"/></svg>';
        el.append(mark);
      }
      el.dataset.entryId = entry?.id ?? "";
      el.dataset.kind = entry?.kind ?? "";
      setShown(entry);
    });
    stageRef.current = stage;
    const { controller, continued } = acquireSequence(sequenceKey, stage);
    controllerRef.current = controller;
    setBlurIn(!continued);
    chatDebug.log("state", "progress:line-mount", undefined,
      `continued=${continued} active=${activeRef.current} handoff=${handoffRef.current} blurIn=${!continued}`);
    // The entries effect may already have run this commit, before the
    // element existed: feed the sequence what is current now.
    if (activeRef.current) controller.offer(entriesRef.current);
    return () => {
      // Leaving while live, or in a hand-off, keeps the sequence for the
      // next line; leaving after the line has closed ends it, unless a
      // successor has already taken it over.
      stage.cancel();
      const current = controllerRef.current;
      chatDebug.log("state", "progress:line-unmount", undefined,
        `active=${activeRef.current} handoff=${handoffRef.current} release=${Boolean(current && !activeRef.current && !handoffRef.current)}`);
      if (current && !activeRef.current && !handoffRef.current) {
        releaseSequence(sequenceKey, current, stage);
      }
      controllerRef.current = null;
      stageRef.current = null;
    };
  }, [sequenceKey, mounted]);

  // Feed the latest steps to the sequence.
  useEffect(() => {
    if (!active) return;
    controllerRef.current?.offer(entries);
  }, [entries, active]);

  // The falling edge blurs the line away and then removes it; the sequence
  // itself is left alone, because the same falling edge is what a card
  // hand-off looks like and the next line continues it. A rising edge on a
  // line that had been live and closed is a new phase of work: a fresh
  // sequence from the newest step (the old queue is dropped, not replayed)
  // and the blur-in again. A rising edge on a line that was never live only
  // starts it; whatever sequence it holds keeps queuing.
  useEffect(() => {
    if (active) {
      const returning = wasLiveRef.current && phaseRef.current !== "live";
      chatDebug.log("state", "progress:line-active", undefined,
        `phase=${phaseRef.current} wasLive=${wasLiveRef.current} returning=${returning}`);
      wasLiveRef.current = true;
      if (returning) {
        const stage = stageRef.current;
        if (stage) {
          stage.cancel();
          controllerRef.current = restartSequence(sequenceKey, stage);
          controllerRef.current.offer(entriesRef.current);
        }
        setBlurIn(true);
      }
      setPhase("live");
      return;
    }
    if (handoffRef.current) {
      // The card under this line is being replaced while the run goes on.
      // Nothing changes here: the line unmounts with its card and the next
      // line continues the sequence, or, when the card turns out to stay
      // (a one-frame blip in which it was not the last message), this line
      // simply carries on. Either way the sequence is never restarted.
      chatDebug.log("state", "progress:line-inactive", undefined, "hand-off: line left as it is");
      return;
    }
    chatDebug.log("state", "progress:line-inactive", undefined,
      `phase=${phaseRef.current} -> dissolving`);
    setPhase((prev) => (prev === "live" ? "dissolving" : prev));
    const timer = setTimeout(() => setPhase("gone"), PROGRESS_DISSOLVE_MS);
    return () => clearTimeout(timer);
  }, [active, sequenceKey]);

  if (phase === "gone") return null;
  const dissolving = phase === "dissolving";

  return (
    <div
      className={cn(
        // w-full: the line sits in a flex row and would otherwise shrink to
        // its spinner, leaving the stage 0px wide and the label clipped.
        // text-sm: a step smaller than the reply's own text (operator ruling,
        // 2026-09-05, after a round at the body size). font-mono: the face
        // of the console log, so the line reads as activity rather than as
        // prose (operator, 2026-09-06: "can we change its font?"). One class
        // to change either.
        "progress-line relative flex h-full w-full min-w-0 items-center gap-2 font-mono text-sm text-muted-foreground",
        onOpenLog && !hidden && "pointer-events-auto",
        hidden && "invisible",
        // Blur in on first appearance, blur out at the end; the steps in
        // between rise and fade under the controller.
        dissolving ? "progress-line--dissolve" : blurIn && "progress-line--appear",
        className,
      )}
      style={progressMotionStyle() as CSSProperties}
      role="status"
      aria-live={hidden ? "off" : "polite"}
      aria-atomic="true"
      aria-hidden={hidden}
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
      {/* The stage: taller than the words by the travel above and below,
          never clipping, so the words rise from just under their place and
          leave just over it. */}
      {/* No chevron beside the words: one was tried and, standing still while
          the words move, looked wrong (operator, 2026-09-06). */}
      <span className="progress-line__stage relative flex h-full min-w-0 flex-1 items-center">
        <span
          ref={wordsRef}
          // pr: truncation clips with overflow hidden, which would also cut
          // the last glyph's overhang (italic thoughts most of all).
          // top-px: the mono glyphs sit high in their line box; measured, the
          // boxes centre to the pixel and the words still read a pixel above
          // the spinner (operator, 2026-09-06). A position offset, not a
          // transform, which the stage's motion owns. No will-change: it pins
          // the words to a layer with nothing opaque behind them, which costs
          // them ClearType at rest (measured 2026-10-08); each motion promotes
          // them for as long as it runs.
          className={cn("progress-line__words relative top-px block min-w-0 max-w-full truncate pr-1", toneFor(shown))}
          style={{ opacity: 0 }}
        />
      </span>
      {onOpenLog && !dissolving && !hidden && (
        // A real button over the line, so the click has a keyboard path and
        // a name; the words and spinner stay as they are underneath.
        <button
          type="button"
          onClick={onOpenLog}
          aria-label="Show what's happening"
          title="Show what's happening"
          className="absolute inset-0 cursor-pointer rounded-md bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        />
      )}
    </div>
  );
}
