// How the progress line moves, in one place. A controller runs a strict
// sequence for each change of step: the words on show leave (rising and
// fading), only then do the words change, then the new words arrive (rising
// into place), then they rest for their hold. Nothing overlaps and nothing
// waits half-visible. The controller knows no DOM: it drives a `ProgressStage`
// the component implements with the Web Animations API, so the sequence can
// be tested with a recording stage and fake timers.

import { chatDebug } from "./chat-debug";
import { PROGRESS_THINKING_ID, type ProgressEntry } from "./progress-entries";
import { backlogToSkip, countQueued, pickNextEntry, progressHoldFor } from "./progress-queue";

/**
 * Debug trail for the live look: `__chatDebug.enable()` in the console, then
 * every decision the sequence takes prints as a `state` event labelled
 * `progress:*` with the step ids involved.
 */
function trace(label: string, summary: string, data?: unknown): void {
  chatDebug.log("state", `progress:${label}`, data === undefined ? undefined : { data }, summary);
}

const idOf = (entry: ProgressEntry | null | undefined) => entry?.id ?? "-";

/**
 * Every timing of the line's motion, at real speed. `speed` multiplies the
 * motions (never the holds between steps, which live in progress-queue.ts,
 * nor the ripple's wait).
 */
export const PROGRESS_MOTION = {
  /** The words arrive: a spinner's height of rise, decelerating into place. */
  enterMs: 230,
  /** The words leave: the same rise, accelerating away. */
  exitMs: 183,
  /** How far the words travel, in CSS pixels. */
  travelPx: 12,
  /** The whole line blurring in on first appearance. */
  appearMs: 280,
  /** The whole line blurring out when the reply lands. */
  dissolveMs: 360,
  /**
   * A step still on show this long after it landed starts the ripple: a
   * wave of opacity across its letters, left to right, to say the run is
   * alive while nothing new arrives (operator ruling, 2026-09-05). A wait,
   * not a motion: never scaled by `speed`.
   */
  rippleAfterMs: 2000,
  /** One letter's dip and recovery within the ripple. */
  rippleDipMs: 400,
  /** The delay from one letter's dip to the next: with the dip above, about
   *  eight letters are in the wave at once. */
  rippleStaggerMs: 55,
  /** The rest after the last letter recovers before the next wave. */
  ripplePauseMs: 2000,
  /** How far a letter dips. */
  rippleDipOpacity: 0.35,
  /**
   * A thinking line that has held this long sweeps to another phrasing in
   * place, letter by letter left to right: a little motion, not a new step
   * (operator, 2026-09-06: "just for thinking lines"; settled at 5 s after
   * testing at 2 s). The sweep is a fade only, no vertical
   * movement: each old letter fades out over sweepLetterMs as the new one
   * fades in behind it, the next letter starting sweepStaggerMs later.
   */
  thinkingRefreshMs: 5000,
  sweepLetterMs: 220,
  sweepStaggerMs: 28,
  /** 1 is the real speed; raise it (4 for a quarter speed) to watch the motion. */
  speed: 1,
} as const;

/**
 * The ways the line says it is thinking. The first time round it says
 * "Thinking"; each later time it picks one of the others at random, never
 * the one it said last (operator ruling, 2026-09-05).
 */
export const THINKING_PHRASES = [
  "Thinking",
  "Still thinking",
  "Working it out",
  "Considering the next step",
  "Mulling it over",
  // The ten the operator kept of the fifteen added with the sweep (2026-09-06).
  "Weighing it up",
  "Thinking it through",
  "Turning it over",
  "Piecing it together",
  "Working on it",
  "Lining things up",
  "Reasoning it out",
  "Checking the details",
  "Looking closer",
  "Sorting it out",
] as const;

/** Marks the words while the ripple runs (the stage animates the letters). */
export const RIPPLE_CLASS = "progress-line__words--ripple";
const LETTER_CLASS = "progress-line__letter";
/** A mark the host appends after the letters (the open-the-log chevron):
 *  not a letter, so the ripple leaves it alone, and hidden while a sweep
 *  changes the letters under it. */
export const MARK_CLASS = "progress-line__mark";

/**
 * Write a label into the words element one letter per span, each carrying
 * its index for the ripple's stagger. Spaces stay plain text so the line
 * wraps and truncates as text does.
 */
/** A span of the label's characters that names a thing, and its colour classes. */
export type LetterHint = { start: number; end: number; kind: string; className: string };

/**
 * Write a label as one span per letter (the ripple and the sweep move them
 * one by one). The letters inside `hint` wear the hint's classes and carry
 * its kind, so the thing a step names reads in its colour.
 */
export function writeLetters(el: HTMLElement, label: string, hint?: LetterHint): void {
  el.replaceChildren();
  let index = 0;
  let position = 0;
  for (const char of label) {
    const inHint = Boolean(hint && position >= hint.start && position < hint.end);
    position += 1;
    if (char === " ") {
      el.append(" ");
      continue;
    }
    const letter = document.createElement("span");
    letter.className = inHint && hint ? `${LETTER_CLASS} ${hint.className}` : LETTER_CLASS;
    if (inHint && hint) letter.dataset.hint = hint.kind;
    letter.style.setProperty("--i", String(index));
    letter.textContent = char;
    el.append(letter);
    index += 1;
  }
}

/**
 * One wave of the ripple across the letters of `el`: each letter dips and
 * recovers once, each a little after the one before. Resolves when the last
 * letter has recovered. Letters without Web Animations, or a reader who
 * asked for no motion, get no wave and resolve at once.
 */
function rippleOnce(el: HTMLElement, live: () => boolean): Promise<void> {
  const letters = Array.from(el.querySelectorAll<Animatable>(`.${LETTER_CLASS}`));
  if (letters.length === 0 || typeof letters[0].animate !== "function" || motionOff()) {
    return Promise.resolve();
  }
  const { rippleDipMs, rippleStaggerMs, rippleDipOpacity } = PROGRESS_MOTION;
  // Each letter starts its dip on its turn, never queued with a `delay`: a
  // letter holding a pending opacity animation is already on a layer of its
  // own, so a queued wave turned every letter ahead of it greyscale until the
  // wave passed (ClearType on Windows, measured 2026-10-08). Started on its
  // turn, only the letters dipping at that moment leave the page's text.
  const waves = letters.map(
    (letter, index) =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          // A tab hidden mid-wave: its letters still waiting never start.
          if (!live() || documentHidden()) return resolve();
          letter
            .animate([{ opacity: 1 }, { opacity: rippleDipOpacity }, { opacity: 1 }], {
              duration: rippleDipMs,
              easing: "ease-in-out",
            })
            .finished.then(
              () => resolve(),
              () => resolve(),
            );
        }, index * rippleStaggerMs);
      }),
  );
  return Promise.all(waves).then(() => undefined);
}

/** The words arrive from, and leave to, fully invisible: the fade is meant
 *  to be seen (operator ruling, 2026-09-05: "more dramatic"). */
export const EDGE_OPACITY = 0;

/** A duration at the current speed. */
export function scaled(ms: number): number {
  return Math.round(ms * PROGRESS_MOTION.speed);
}

/** How long the line stays mounted after it closes, for the blur-out. */
export const PROGRESS_DISSOLVE_MS = scaled(PROGRESS_MOTION.dissolveMs);

/**
 * The CSS custom properties the line's own blur-in and blur-out read, so
 * index.css never carries a number of its own.
 */
export function progressMotionStyle(): Record<string, string> {
  return {
    "--progress-appear-ms": `${scaled(PROGRESS_MOTION.appearMs)}ms`,
    "--progress-dissolve-ms": `${scaled(PROGRESS_MOTION.dissolveMs)}ms`,
  };
}

/** What the controller drives. The component implements it against the DOM. */
export interface ProgressStage {
  /** The words to show next (written before they enter; refreshed in place while on show). */
  setEntry(entry: ProgressEntry | null): void;
  /** The words at rest, as they are, without motion. */
  settle(): void;
  /** The words hidden, without motion. */
  hide(): void;
  /** The words rise into place. */
  enter(): Promise<void>;
  /** The words rise away. */
  exit(): Promise<void>;
  /**
   * The words on show change in place, letter by letter left to right: the
   * old letters rise away as the new ones rise in behind them. A thinking
   * line that has held a while moves this way to another phrasing.
   */
  sweep?(entry: ProgressEntry): Promise<void>;
}

/**
 * Where a sequence waits while no line hosts it: it shows nothing, every
 * motion lands at once, and it holds no element.
 */
const PARKED_STAGE: ProgressStage = {
  setEntry() {},
  settle() {},
  hide() {},
  enter: () => Promise.resolve(),
  exit: () => Promise.resolve(),
};

type State = "empty" | "entering" | "resting" | "exiting" | "sweeping";

export type ProgressLineControllerOptions = {
  /** The hold for a step, given how many steps wait behind it. */
  holdFor?: (entry: ProgressEntry, queued: number) => number;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** A number in [0, 1); tests pass their own. */
  random?: () => number;
};

/**
 * Chooses what the line shows next and sequences the motion. Feed it the
 * latest entries with `offer`; it shows every step in order, each for its
 * hold, and always finishes one motion before starting the next.
 */
export class ProgressLineController {
  private state: State = "empty";
  private current: ProgressEntry | null = null;
  /** Every step this sequence has shown, so a late arrival gets its turn once. */
  private readonly shownIds = new Set<string>();
  /** The thinking phrase in use; "Thinking" first, then a random other. */
  private thinkingPhrase: string | null = null;
  private readonly random: () => number;
  private restedAt = 0;
  private latest: readonly ProgressEntry[] = [];
  /** When each step first reached the line, so one that has waited too long goes first. */
  private readonly arrivedAt = new Map<string, number>();
  private holdTimer: unknown = null;
  /** The thinking line's sweep to another phrasing, due after its rest. */
  private refreshTimer: unknown = null;
  private stopped = false;
  /** No line hosts the sequence: it schedules nothing until one attaches. */
  private parked = false;
  private stage: ProgressStage;
  private readonly holdFor: (entry: ProgressEntry, queued: number) => number;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly unschedule: (handle: unknown) => void;

  constructor(stage: ProgressStage, options: ProgressLineControllerOptions = {}) {
    this.stage = stage;
    this.holdFor = options.holdFor ?? progressHoldFor;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.schedule = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.unschedule = options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** The step on show, if any. */
  get shown(): ProgressEntry | null {
    return this.current;
  }

  /** True once stopped; a stopped controller ignores everything. */
  get isStopped(): boolean {
    return this.stopped;
  }

  /** Whether this stage is the one the sequence is running on now. */
  isOn(stage: ProgressStage): boolean {
    return this.stage === stage;
  }

  /**
   * Continue on another stage: the card under the line was replaced (the
   * streamed overlay giving way to the durable row) and a new element hosts
   * the same sequence. The words on show settle on the new stage at once;
   * a motion cut short on the old one resolves and the sequence goes on.
   */
  attach(stage: ProgressStage): void {
    this.stage = stage;
    this.parked = false;
    trace("attach", `state=${this.state} current=${idOf(this.current)}`);
    if (!this.current) return;
    stage.setEntry(this.current);
    // Words that were leaving must not snap back to rest on the new stage:
    // the exit was cut short, so they stay hidden and the next words arrive
    // as they would have. Any other state is the words at rest.
    if (this.state === "exiting") {
      stage.hide();
    } else {
      stage.settle();
    }
  }

  /**
   * The line on this stage has gone while the run goes on. The sequence
   * keeps its place for the next line to continue, but lets go of the stage
   * (and with it the removed element) and schedules nothing until a line
   * attaches. A stage a successor has already replaced is left alone.
   */
  detach(stage: ProgressStage): void {
    if (this.stage !== stage) return;
    trace("detach", `state=${this.state} current=${idOf(this.current)}`);
    this.stage = PARKED_STAGE;
    this.parked = true;
    this.clearHold();
    this.clearRefresh();
  }

  /** The latest entries; the controller re-reads them after every motion. */
  offer(entries: readonly ProgressEntry[]): void {
    this.latest = entries;
    const at = this.now();
    for (const entry of entries) if (!this.arrivedAt.has(entry.id)) this.arrivedAt.set(entry.id, at);
    this.evaluate();
  }

  /** Stop everything; the stage is left as it is for the caller to dissolve. */
  stop(): void {
    if (!this.stopped) trace("stop", `state=${this.state} current=${idOf(this.current)}`);
    this.stopped = true;
    this.clearHold();
    this.clearRefresh();
  }

  /** The words a step shows: the thinking tail wears the phrase in use. */
  private present(entry: ProgressEntry): ProgressEntry {
    if (entry.id === PROGRESS_THINKING_ID && this.thinkingPhrase) {
      return entry.label === this.thinkingPhrase ? entry : { ...entry, label: this.thinkingPhrase };
    }
    return entry;
  }

  /** The thinking tail comes round again: choose its next phrase. */
  private nextThinkingPhrase(): void {
    if (this.thinkingPhrase === null) {
      this.thinkingPhrase = THINKING_PHRASES[0];
      return;
    }
    const others = THINKING_PHRASES.filter((phrase) => phrase !== this.thinkingPhrase);
    this.thinkingPhrase = others[Math.floor(this.random() * others.length)] ?? THINKING_PHRASES[0];
  }

  private clearHold(): void {
    if (this.holdTimer !== null) {
      this.unschedule(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private clearRefresh(): void {
    if (this.refreshTimer !== null) {
      this.unschedule(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * While the thinking line rests, every thinkingRefreshMs it sweeps to
   * another phrasing in place: motion for the eye, never a new step. Any
   * other line, and any exit, ends it.
   */
  private armThinkingRefresh(): void {
    this.clearRefresh();
    if (this.parked || !this.current || this.current.id !== PROGRESS_THINKING_ID) return;
    this.refreshTimer = this.schedule(() => {
      this.refreshTimer = null;
      void this.sweepThinking();
    }, scaled(PROGRESS_MOTION.thinkingRefreshMs));
  }

  private async sweepThinking(): Promise<void> {
    if (this.stopped || this.state !== "resting" || !this.current || this.current.id !== PROGRESS_THINKING_ID) return;
    this.nextThinkingPhrase();
    const shown = this.present({ ...this.current, label: "Thinking" });
    this.current = shown;
    trace("sweep", `${shown.id} -> "${shown.label}"`);
    // The sweep is a motion like any other: nothing else moves until it has
    // landed, and whatever queued meanwhile goes the moment it has.
    this.state = "sweeping";
    if (this.stage.sweep) await this.stage.sweep(shown);
    else this.stage.setEntry(shown);
    if (this.stopped) return;
    if (this.state === "sweeping") this.state = "resting";
    trace("sweep-done", `${shown.id} "${shown.label}"`);
    this.armThinkingRefresh();
    this.evaluate();
  }

  private evaluate(): void {
    if (this.stopped || this.parked) return;
    // A motion in flight re-evaluates when it lands; a thinking sweep is one
    // too: the next line waits for it (operator, 2026-09-06).
    if (this.state === "entering" || this.state === "exiting" || this.state === "sweeping") return;

    this.skipBacklog();
    const next = this.pickNext();
    if (!next) {
      trace("evaluate", `nothing to show; state=${this.state} current=${idOf(this.current)}`);
      return;
    }

    if (this.current && next.id === this.current.id) {
      // Same step, newer words (a note still arriving, a thought moving on):
      // refresh in place, no motion. A fresh copy with the same words is
      // nothing to do; the stage keeps its ripple.
      const shown = this.present(next);
      if (shown.label !== this.current.label || shown.status !== this.current.status) {
        this.current = shown;
        this.stage.setEntry(shown);
        trace("refresh", `${shown.id} "${shown.label}"`);
      }
      return;
    }

    if (this.state === "resting" && this.current) {
      // A backlog shortens the hold; re-read on every offer, so a queue that
      // forms while the words rest cuts the rest short.
      const queued = this.queued();
      const remaining = this.holdFor(this.current, queued) - (this.now() - this.restedAt);
      if (remaining > 0) {
        trace("hold", `${idOf(this.current)} for ${remaining}ms more (queued=${queued}), then ${next.id}`);
        this.clearHold();
        this.holdTimer = this.schedule(() => {
          this.holdTimer = null;
          this.evaluate();
        }, remaining);
        return;
      }
      trace("swap", `${idOf(this.current)} -> ${next.id}`);
      void this.swap();
      return;
    }

    trace("first", `${next.id} "${next.label}" (state=${this.state})`);
    void this.arrive(next);
  }

  private async swap(): Promise<void> {
    this.state = "exiting";
    this.clearHold();
    this.clearRefresh();
    await this.stage.exit();
    if (this.stopped) {
      trace("exit-done", "stopped meanwhile; nothing arrives");
      return;
    }
    // The world may have moved on while the words were leaving: pick again.
    this.skipBacklog();
    const next = this.pickNext();
    trace("exit-done", `next=${idOf(next)}`);
    if (!next || next.id === this.current?.id) {
      // Nothing newer after all: bring the same words back.
      await this.arrive(this.current ?? next);
      return;
    }
    await this.arrive(next);
  }

  /**
   * A queue over its limit loses its oldest steps: they count as shown and
   * never get a turn, so the line catches the run up (operator ruling).
   */
  private skipBacklog(): void {
    const skipped = backlogToSkip(this.latest, this.shownIds, this.current?.id ?? null);
    if (skipped.length === 0) return;
    for (const entry of skipped) this.shownIds.add(entry.id);
    trace("skip", `${skipped.length} step(s) never shown: ${skipped.map((entry) => entry.id).join(", ")}`);
  }

  private async arrive(entry: ProgressEntry | null): Promise<void> {
    if (!entry) {
      this.state = "empty";
      return;
    }
    this.state = "entering";
    if (!this.current) {
      // The first step on a line: everything before it is history, not queue.
      for (const earlier of this.latest) this.shownIds.add(earlier.id);
    }
    if (entry.id === PROGRESS_THINKING_ID) this.nextThinkingPhrase();
    entry = this.present(entry);
    this.current = entry;
    this.shownIds.add(entry.id);
    this.stage.setEntry(entry);
    trace("arrive", `${entry.id} "${entry.label}"`);
    await this.stage.enter();
    if (this.stopped) {
      trace("enter-done", `${entry.id} but stopped meanwhile`);
      return;
    }
    this.state = "resting";
    this.restedAt = this.now();
    trace("rest", `${entry.id} holds ${this.holdFor(entry, this.queued())}ms (queued=${this.queued()})`);
    this.armThinkingRefresh();
    this.evaluate();
  }

  private pickNext(): ProgressEntry | null {
    return pickNextEntry(this.latest, this.shownIds, this.current?.id ?? null, {
      at: this.arrivedAt,
      now: this.now(),
    });
  }

  /** How many steps wait behind the one on show. */
  private queued(): number {
    return countQueued(this.latest, this.shownIds, this.current?.id ?? null);
  }
}

// ---------------------------------------------------------------------------
// The DOM stage
// ---------------------------------------------------------------------------

type Animatable = HTMLElement & {
  animate?: (keyframes: Keyframe[], options: KeyframeAnimationOptions) => Animation;
};

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

/**
 * A hidden page's timeline does not tick, so a Web Animation started there
 * never finishes, and the browser keeps its element (and, once that element
 * is removed, the whole removed subtree) until the page is shown again.
 */
function documentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

/** No motion now: the words land where they are going at once. */
function motionOff(): boolean {
  return prefersReducedMotion() || documentHidden();
}

/** Write a keyframe's end state straight onto the element. */
function land(el: HTMLElement, keyframes: Keyframe[]): void {
  const last = keyframes[keyframes.length - 1] ?? {};
  for (const [key, value] of Object.entries(last)) {
    if (key === "offset" || key === "easing" || key === "composite") continue;
    el.style.setProperty(key, String(value));
  }
}

function play(el: Animatable, keyframes: Keyframe[], options: KeyframeAnimationOptions): Promise<void> {
  // No Web Animations (jsdom), the reader asked for none, or the page is
  // hidden: land at once.
  if (typeof el.animate !== "function" || motionOff()) {
    land(el, keyframes);
    return Promise.resolve();
  }
  const animation = el.animate(keyframes, { fill: "both", ...options });
  return animation.finished.then(
    () => {
      // Keep the end state on the element and release the animation.
      land(el, keyframes);
      animation.cancel();
    },
    () => undefined, // cancelled: whoever cancelled it owns the next state
  );
}

/** Cancel every Web Animation on an element (none in jsdom). */
function cancelAnimations(el: HTMLElement): void {
  if (typeof el.getAnimations !== "function") return;
  for (const animation of el.getAnimations()) animation.cancel();
}

/**
 * A stage over one element: it holds the words, and rises them in and out.
 * The element's own style carries the resting state between motions.
 */
export function createDomStage(
  el: Animatable,
  write: (entry: ProgressEntry | null) => void,
): ProgressStage & { cancel(): void; dispose(): void } {
  const travel = PROGRESS_MOTION.travelPx;
  /**
   * The line has unmounted: nothing starts on this element again. A motion
   * cut short resolves its promise, so without this its continuation (the
   * entrance's ripple, above all) would start motion on removed letters,
   * keeping them and the removed card under them alive for good.
   */
  let disposed = false;
  const animateOn = (target: Animatable, keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
    if (!disposed) return play(target, keyframes, options);
    land(target, keyframes);
    return Promise.resolve();
  };
  const run = (keyframes: Keyframe[], options: KeyframeAnimationOptions) => animateOn(el, keyframes, options);
  // The ripple starts a while after the words land, runs wave after wave
  // with a rest between, and stops the moment the words change or leave.
  let rippleTimer: ReturnType<typeof setTimeout> | null = null;
  let rippling = false;
  /** Bumped on every stop, so a wave's letters still waiting for their turn
   *  never start after the words changed or left. */
  let rippleRound = 0;
  /** The words are at rest (landed or settled): new words re-arm the ripple. */
  let atRest = false;
  let shownLabel: string | null = null;
  /** A sweep in flight: the copy of the old letters laid over the words, and
   *  every letter it animates, so any other motion can cut it off at once. */
  let sweeping: { old: HTMLElement; letters: HTMLElement[] } | null = null;
  const cancelSweep = () => {
    if (!sweeping) return;
    for (const letter of sweeping.letters) {
      cancelAnimations(letter);
      letter.style.removeProperty("opacity");
    }
    for (const mark of el.querySelectorAll<HTMLElement>(`.${MARK_CLASS}`)) mark.style.removeProperty("opacity");
    sweeping.old.remove();
    sweeping = null;
  };
  const stopRipple = () => {
    if (rippleTimer !== null) {
      clearTimeout(rippleTimer);
      rippleTimer = null;
    }
    rippling = false;
    rippleRound += 1;
    el.classList.remove(RIPPLE_CLASS);
    for (const letter of el.querySelectorAll<Animatable>(`.${LETTER_CLASS}`)) {
      if (typeof letter.getAnimations === "function") {
        for (const animation of letter.getAnimations()) animation.cancel();
      }
    }
  };
  const wave = () => {
    if (!rippling || disposed) return;
    const round = rippleRound;
    const live = () => rippling && round === rippleRound;
    void rippleOnce(el, live).then(() => {
      // A stopped wave can finish after a new one was armed; only the live one goes on.
      if (!live()) return;
      rippleTimer = setTimeout(() => {
        rippleTimer = null;
        wave();
      }, PROGRESS_MOTION.ripplePauseMs);
    });
  };
  const cancelAll = () => {
    cancelSweep();
    stopRipple();
    if (typeof el.getAnimations === "function") {
      for (const animation of el.getAnimations()) animation.cancel();
    }
  };
  const armRipple = () => {
    stopRipple();
    if (disposed) return;
    rippleTimer = setTimeout(() => {
      rippleTimer = null;
      rippling = true;
      el.classList.add(RIPPLE_CLASS);
      wave();
    }, PROGRESS_MOTION.rippleAfterMs);
  };
  return {
    setEntry(entry) {
      cancelSweep();
      const label = entry?.label ?? "";
      if (label === shownLabel) return;
      shownLabel = label;
      stopRipple();
      write(entry);
      if (atRest) armRipple();
    },
    settle() {
      atRest = true;
      el.style.opacity = "1";
      el.style.transform = "translateY(0)";
      armRipple();
    },
    hide() {
      cancelSweep();
      atRest = false;
      stopRipple();
      el.style.opacity = "0";
      el.style.transform = "translateY(0)";
    },
    enter() {
      cancelSweep();
      atRest = false;
      el.style.opacity = "0";
      el.style.transform = `translateY(${travel}px)`;
      // The words rise decelerating into place; the fade runs a step behind
      // the rise (a linear ramp against the eased motion), so they are seen
      // rising and still gain visibly as they settle, full the instant they
      // land, never still fading at rest. The middle ground between a fade
      // that hid the rise and one that finished in the first third
      // (operator rulings, 2026-09-05).
      const move = run(
        [{ transform: `translateY(${travel}px)` }, { transform: "translateY(0)" }],
        { duration: scaled(PROGRESS_MOTION.enterMs), easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
      const fade = run(
        [{ opacity: 0 }, { opacity: 0.55, offset: 0.4 }, { opacity: 1 }],
        { duration: scaled(PROGRESS_MOTION.enterMs), easing: "linear" },
      );
      return Promise.all([move, fade]).then(() => {
        if (disposed) return;
        atRest = true;
        armRipple();
      });
    },
    exit() {
      cancelSweep();
      atRest = false;
      stopRipple();
      const move = run(
        [{ transform: "translateY(0)" }, { transform: `translateY(${-travel}px)` }],
        { duration: scaled(PROGRESS_MOTION.exitMs), easing: "cubic-bezier(0.4, 0, 1, 1)" },
      );
      // Visible through the first part of the rise, then a full fade to
      // nothing well before the top: the words are gone as they leave.
      const fade = run(
        [{ opacity: 1 }, { opacity: 0.85, offset: 0.3 }, { opacity: EDGE_OPACITY }],
        { duration: scaled(PROGRESS_MOTION.exitMs), easing: "cubic-bezier(0.4, 0, 0.6, 1)" },
      );
      return Promise.all([move, fade]).then(() => {
        // Gone, until the next words arrive.
        el.style.opacity = "0";
      });
    },
    sweep(entry) {
      // The old letters stay in place, in a copy laid over the words, and
      // rise away one by one from the left while the new letters rise in
      // behind them a beat later. The copy is placed by the offsets the
      // words already have, so it lands exactly over them.
      cancelSweep();
      shownLabel = entry.label;
      stopRipple();
      const parent = el.parentElement;
      const old = el.cloneNode(true) as HTMLElement;
      old.setAttribute("aria-hidden", "true");
      old.style.position = "absolute";
      old.style.left = `${el.offsetLeft}px`;
      old.style.top = `${el.offsetTop}px`;
      // The exact width, not the rounded offsetWidth: a copy a fraction
      // narrower than its letters would truncate them to an ellipsis, the
      // stray "..." seen on the first sweep (operator, 2026-09-06). And the
      // copy never clips at all; it is the old words as they stood.
      old.style.width = `${el.getBoundingClientRect().width}px`;
      old.style.overflow = "visible";
      old.style.textOverflow = "clip";
      old.style.pointerEvents = "none";
      parent?.append(old);
      write(entry);
      const { sweepLetterMs, sweepStaggerMs } = PROGRESS_MOTION;
      // The marks after the letters vanish for the sweep: the copy's goes,
      // the new one waits hidden until the letters have all changed
      // (operator, 2026-09-06).
      for (const mark of old.querySelectorAll(`.${MARK_CLASS}`)) mark.remove();
      const marks = Array.from(el.querySelectorAll<HTMLElement>(`.${MARK_CLASS}`));
      for (const mark of marks) mark.style.opacity = "0";
      const leaving = Array.from(old.querySelectorAll<Animatable>(`.${LETTER_CLASS}`));
      const arriving = Array.from(el.querySelectorAll<Animatable>(`.${LETTER_CLASS}`));
      const run = { old, letters: [...leaving, ...arriving] };
      sweeping = run;
      // A wipe from the left: at each letter's turn the old one fades out
      // and the new one fades in over it, nothing moving up or down.
      const outs = leaving.map((letter, index) =>
        animateOn(letter, [{ opacity: 1 }, { opacity: 0 }], {
          duration: scaled(sweepLetterMs),
          delay: scaled(index * sweepStaggerMs),
          easing: "ease-in-out",
        }),
      );
      const ins = arriving.map((letter, index) =>
        animateOn(letter, [{ opacity: 0 }, { opacity: 1 }], {
          duration: scaled(sweepLetterMs),
          delay: scaled(index * sweepStaggerMs),
          easing: "ease-in-out",
        }),
      );
      return Promise.all([...outs, ...ins]).then(() => {
        // Cut off by another motion meanwhile: that motion owns the words now.
        if (disposed || sweeping !== run) return;
        sweeping = null;
        old.remove();
        // The letters keep nothing of the sweep: the ripple owns their opacity.
        for (const letter of arriving) letter.style.removeProperty("opacity");
        for (const mark of marks) mark.style.removeProperty("opacity");
        if (atRest) armRipple();
      });
    },
    cancel: cancelAll,
    dispose() {
      disposed = true;
      cancelAll();
    },
  };
}

// ---------------------------------------------------------------------------
// The running sequences, by chat
// ---------------------------------------------------------------------------

const sequences = new Map<string, ProgressLineController>();

/**
 * The sequence for a chat, continued on this stage if one is running,
 * otherwise started. A line that remounts (its card replaced under it) gets
 * the running sequence back rather than a new one starting over it.
 */
export function acquireSequence(
  key: string,
  stage: ProgressStage,
): { controller: ProgressLineController; continued: boolean } {
  const running = sequences.get(key);
  if (running && !running.isStopped) {
    trace("acquire", `continued (${key.slice(-8)})`);
    running.attach(stage);
    return { controller: running, continued: true };
  }
  trace("acquire", `new (${key.slice(-8)}); previous=${running ? "stopped" : "none"}`);
  const controller = new ProgressLineController(stage);
  sequences.set(key, controller);
  return { controller, continued: false };
}

/** A fresh sequence for the chat, replacing whatever was running. */
export function restartSequence(key: string, stage: ProgressStage): ProgressLineController {
  trace("restart", `fresh sequence (${key.slice(-8)})`);
  sequences.get(key)?.stop();
  const controller = new ProgressLineController(stage);
  sequences.set(key, controller);
  return controller;
}

/**
 * End the chat's sequence, if this controller is still it and, when a stage
 * is given, if the sequence is still on that stage: a line whose card was
 * replaced under it must not stop the sequence its successor took over.
 */
export function releaseSequence(
  key: string,
  controller: ProgressLineController,
  stage?: ProgressStage,
): void {
  if (stage && !controller.isOn(stage)) {
    trace("release", "skipped: a successor holds the sequence");
    return;
  }
  trace("release", `ended (${key.slice(-8)})`);
  controller.stop();
  if (sequences.get(key) === controller) sequences.delete(key);
}

/** Drop every running sequence. Tests only: a hand-off keeps them by design. */
export function resetSequencesForTest(): void {
  for (const controller of sequences.values()) controller.stop();
  sequences.clear();
}
