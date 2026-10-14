/**
 * The Classic compaction bar: the operator-selected presentation of a
 * compaction episode (`.local/demos/compacting-bar`, 2026-09-16), ported from
 * the standalone prototype.
 *
 * Everything that is not React lives here: which of the bar's three states a
 * lifecycle state shows, the words, the sweep's geometry and colours (pure
 * functions, unit-tested), and the canvas engine that paints them. The React
 * component (`components/chat/CompactionEpisodeCard.tsx`) owns the DOM and
 * hands the engine ONE canvas for the life of the episode: the engine's clock
 * survives every state change and every resize, which is what keeps the sweep
 * from restarting when the bar grows from the requested badge into the working
 * bar and contracts again into the result.
 */

import { formatTokenCount } from "@/components/assistant-ui/thread/utils";
import type { CompactionEpisode, CompactionStatusState } from "./compaction-episode";

/** The three presentation states of the bar. Names from the design, not from the runtime. */
export type CompactionBarState = "requested" | "working" | "result";

/**
 * `requested` is the centred badge with the sweep at 72%; `running` is the
 * full-width sweep; every final state contracts into the plain badge.
 */
export function compactionBarState(state: CompactionStatusState): CompactionBarState {
  if (state === "requested") return "requested";
  if (state === "running") return "working";
  return "result";
}

export function compactionBarTitle(episode: Pick<CompactionEpisode, "state">): string {
  switch (episode.state) {
    case "requested":
      return "Compaction requested";
    case "running":
      return "Compacting. Please wait.";
    case "completed":
      return "Context compacted";
    case "cancelled":
      return "Compaction stopped";
    case "failed":
      return "Compaction failed";
    case "skipped":
      return "Compaction was not needed";
  }
}

/** The real figure off the completed entry, in the divider's own wording. */
export function compactionSavingsLabel(
  episode: Pick<CompactionEpisode, "state" | "completion">,
): string | undefined {
  const reduction = episode.completion?.reduction;
  if (episode.state !== "completed" || !reduction) return undefined;
  return `~${formatTokenCount(reduction.savingsTokens)} tokens saved`;
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });

export function compactionBarTooltip(
  episode: Pick<CompactionEpisode, "state" | "completion">,
): string | undefined {
  if (episode.state !== "completed") return undefined;
  const reduction = episode.completion?.reduction;
  return reduction
    ? `Older context was compacted here; approximately ${exactTokenFormatter.format(reduction.savingsTokens)} tokens saved`
    : "Conversation history was compacted here";
}

// ---------------------------------------------------------------------------
// Geometry and timing, from the handoff's "Animation details that matter".
// ---------------------------------------------------------------------------

/** The bar is 40 px tall in every state. */
export const COMPACTION_BAR_HEIGHT = 40;
/** Centre-to-centre distance of the vertical bars: 6 px bars with 4 px gaps. */
export const BAR_PITCH = 10;
export const BAR_WIDTH = 6;
export const BAR_RADIUS = 2;
/** Vertical inset, so the bars are 30 px tall inside the 40 px shell. */
export const BAR_INSET = 5;
/** Roughly six full-bright bars form the head. */
export const HEAD_BARS = 6;
/** One cosine crossing of the field. */
export const CROSSING_MS = 1600;
/** Afterglow length, in bars, at peak velocity. */
export const TRAIL_BARS = 25;
/** Reduced motion: a stationary pattern whose opacity pulses at this period. */
export const REDUCED_MOTION_PULSE_MS = 2000;
export const WIDTH_TRANSITION_MS = 240;
export const WIDTH_TRANSITION_EASING = "cubic-bezier(.22,1,.36,1)";

/** Sampling depth of the delayed heads that make up the tail. */
const TAIL_SAMPLES = 128;

export type Rgb = readonly [number, number, number];

/** The prototype's approved trail: gold through magenta to purple. The product's
 *  swoosh tokens override these at runtime when they are defined. */
export const SWEEP_GOLD: Rgb = [220, 163, 87];
export const SWEEP_MAGENTA: Rgb = [183, 36, 133];
export const SWEEP_PURPLE: Rgb = [97, 49, 119];

export type SweepPalette = readonly [Rgb, Rgb, Rgb];
export const DEFAULT_SWEEP_PALETTE: SweepPalette = [SWEEP_GOLD, SWEEP_MAGENTA, SWEEP_PURPLE];

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  (a[0] + (b[0] - a[0]) * t) / 255,
  (a[1] + (b[1] - a[1]) * t) / 255,
  (a[2] + (b[2] - a[2]) * t) / 255,
];

/** How many bars fit a shell of this width, and where the first bar's centre sits. */
export function layoutBars(width: number): { count: number; start: number } {
  const count = Math.max(1, Math.floor((width - BAR_PITCH) / BAR_PITCH));
  return { count, start: (width - (count - 1) * BAR_PITCH) / 2 };
}

/** Where the head is across the field, 0 to 1, bouncing on a cosine. */
export function sweepTravel(elapsedMs: number): number {
  return (1 - Math.cos((elapsedMs / CROSSING_MS) * Math.PI)) / 2;
}

/**
 * The inverse of `sweepTravel` for scrubbing: the elapsed time that puts the
 * head at `travel`, on the same leg of the bounce the sweep is currently on so
 * a drag never flips its direction.
 */
export function elapsedForTravel(travel: number, currentElapsedMs: number): number {
  const phase = Math.acos(1 - clamp(travel) * 2);
  const returning = Math.sin((currentElapsedMs * Math.PI) / CROSSING_MS) < 0;
  return ((returning ? Math.PI * 2 - phase : phase) * CROSSING_MS) / Math.PI;
}

export type SweepColourParams = {
  elapsedMs: number;
  count: number;
  trail?: number;
  reducedMotion?: boolean;
  palette?: SweepPalette;
  /** Reused between frames when its size matches. */
  out?: Float32Array;
};

/**
 * The colour of every bar for one frame: four floats per bar, red, green and
 * blue in 0..1 and the lit strength in 0..1 (an unlit bar is drawn in 6% ink).
 *
 * The tail follows the bounce IN TIME: delayed heads travel the same cosine
 * path, each cell keeps the strongest of the exponentially faded contributions
 * and is coloured by that contribution's age. That is what makes the trail
 * gather and reverse smoothly at the ends instead of flipping. A
 * direction-signed distance was tried in the prototype and rejected.
 */
export function sweepColours(params: SweepColourParams): Float32Array {
  const { elapsedMs, count } = params;
  const trail = params.trail ?? TRAIL_BARS;
  const palette = params.palette ?? DEFAULT_SWEEP_PALETTE;
  const colours = params.out && params.out.length === count * 4 ? params.out : new Float32Array(count * 4);
  const afterglow = new Float32Array(count * 2);

  const phase = (elapsedMs / CROSSING_MS) * Math.PI;
  const halfHead = Math.min((HEAD_BARS - 1) / 2, (count - 1) / 2);
  const span = Math.max(0, count - 1 - 2 * halfHead);
  const tailPhase = Math.min(Math.PI, (2 * trail) / Math.max(1, span));

  for (let sample = 0; sample < TAIL_SAMPLES; sample++) {
    const age = sample / (TAIL_SAMPLES - 1);
    const head = halfHead + ((1 - Math.cos(phase - age * tailPhase)) * span) / 2;
    const fade = Math.exp(-3.5 * age) * clamp((1 - age) * 10);
    const from = Math.max(0, Math.floor(head - halfHead - 1));
    const to = Math.min(count, head + halfHead + 1);
    for (let i = from; i < to; i++) {
      const strength = clamp(halfHead + 1 - Math.abs(i - head)) * fade;
      if (strength > afterglow[i * 2 + 1]) {
        afterglow[i * 2] = age;
        afterglow[i * 2 + 1] = strength;
      }
    }
  }

  for (let i = 0; i < count; i++) {
    let strength = afterglow[i * 2 + 1];
    let t = afterglow[i * 2];
    if (params.reducedMotion) {
      // A stationary three-colour pattern whose opacity pulses; nothing moves.
      t = i / Math.max(1, count - 1);
      strength = 0.3 + (0.16 * (1 - Math.cos((elapsedMs * Math.PI * 2) / REDUCED_MOTION_PULSE_MS))) / 2;
    }
    const colour = t < 0.45 ? mix(palette[0], palette[1], t / 0.45) : mix(palette[1], palette[2], (t - 0.45) / 0.55);
    colours[i * 4] = colour[0];
    colours[i * 4 + 1] = colour[1];
    colours[i * 4 + 2] = colour[2];
    colours[i * 4 + 3] = strength;
  }
  return colours;
}

/** The subset of a 2D context the sweep draws with. Narrow so a test can hand in a recorder. */
export type SweepDrawingContext = Pick<
  CanvasRenderingContext2D,
  "clearRect" | "beginPath" | "fill" | "rect" | "setTransform"
> & {
  fillStyle: string | CanvasGradient | CanvasPattern;
  shadowColor: string;
  shadowBlur: number;
  roundRect?: CanvasRenderingContext2D["roundRect"];
};

export type SweepLayout = {
  width: number;
  height: number;
  barHeight: number;
  count: number;
  start: number;
  dpr: number;
  /** The shell's text colour, 0..1 per channel; unlit bars are 6% of it. */
  ink: Rgb;
};

/** Paint one frame from the computed colours, in CSS pixels (the transform maps to device pixels). */
export function drawSweep(ctx: SweepDrawingContext, colours: Float32Array, layout: SweepLayout): void {
  const { width, height, barHeight, count, start, dpr, ink } = layout;
  ctx.clearRect(0, 0, width, height);
  const top = (height - barHeight) / 2;
  for (let i = 0; i < count; i++) {
    const r = colours[i * 4];
    const g = colours[i * 4 + 1];
    const b = colours[i * 4 + 2];
    const strength = colours[i * 4 + 3];
    const alpha = 0.06 * (1 - strength) + strength;
    const red = ((r * strength + ink[0] * 0.06 * (1 - strength)) / alpha) * 255;
    const green = ((g * strength + ink[1] * 0.06 * (1 - strength)) / alpha) * 255;
    const blue = ((b * strength + ink[2] * 0.06 * (1 - strength)) / alpha) * 255;
    ctx.fillStyle = `rgba(${red},${green},${blue},${alpha})`;
    ctx.shadowColor = `rgba(${r * 255},${g * 255},${b * 255},${strength * 0.16})`;
    ctx.shadowBlur = 5 * dpr;
    ctx.beginPath();
    const x = start + i * BAR_PITCH - BAR_WIDTH / 2;
    if (typeof ctx.roundRect === "function") {
      ctx.roundRect(x, top, BAR_WIDTH, barHeight, BAR_RADIUS);
    } else {
      ctx.rect(x, top, BAR_WIDTH, barHeight);
    }
    ctx.fill();
  }
}

/** `#rgb`, `#rrggbb`, `rgb()` and `rgba()`, which is everything the tokens and a computed `color` come as. */
export function parseCssColour(text: string): Rgb | undefined {
  const value = text.trim();
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (hex) {
    const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
  }
  const channels = value.match(/^rgba?\(([^)]+)\)$/i)?.[1]?.match(/[\d.]+/g);
  if (channels && channels.length >= 3) {
    return [Number(channels[0]), Number(channels[1]), Number(channels[2])];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The engine: one canvas, one clock, for the life of the episode.
// ---------------------------------------------------------------------------

export type SweepEngineOptions = {
  /** The shell. Its box is the canvas size and its `color` is the ink. */
  bar: HTMLElement;
  canvas: HTMLCanvasElement;
  /** The invisible range control over the working bar: dragging steers the head, arrow keys step it. */
  scrub?: HTMLInputElement | null;
};

export type SweepEngine = {
  /** Called after the DOM already wears the new state's classes, so the shell can be measured at its destination. */
  setState(state: CompactionBarState, options?: { animate?: boolean }): void;
  setReducedMotion(reduced: boolean): void;
  /** Re-read the ink and the trail from the stylesheet. */
  themeChanged(): void;
  resize(): void;
  /** Milliseconds of sweep shown so far. Untouched by resizes and state changes. */
  elapsed(): number;
  state(): CompactionBarState;
  destroy(): void;
};

/**
 * Drive the sweep on a canvas the caller keeps mounted.
 *
 * The engine never creates or removes DOM: the component owns the shell, the
 * canvas and the scrub control and hands them over once. It owns the clock,
 * the animation frame, the width transition, the observers and the listeners,
 * and `destroy()` releases all of them. `destroy()` is idempotent.
 */
export function createSweepEngine(options: SweepEngineOptions): SweepEngine {
  const { bar, canvas } = options;
  const scrub = options.scrub ?? null;
  const ctx = canvas.getContext("2d") as SweepDrawingContext | null;
  const events = new AbortController();
  const { signal } = events;

  let state: CompactionBarState = "result";
  let reducedMotion = false;
  let width = 0;
  let height = COMPACTION_BAR_HEIGHT;
  let barHeight = COMPACTION_BAR_HEIGHT - 2 * BAR_INSET;
  let dpr = 0;
  let count = 0;
  let start = 0;
  let colours: Float32Array = new Float32Array(0);
  let ink: Rgb = [0, 0, 0];
  let palette: SweepPalette = DEFAULT_SWEEP_PALETTE;
  let frame = 0;
  let last: number | null = null;
  let elapsed = 0;
  let dead = false;
  let dragging = false;
  let transition: Animation | undefined;

  function readTheme() {
    const inkColour = parseCssColour(getComputedStyle(bar).color);
    if (inkColour) ink = [inkColour[0] / 255, inkColour[1] / 255, inkColour[2] / 255];
    const rootStyle = getComputedStyle(document.documentElement);
    const token = (name: string, fallback: Rgb): Rgb =>
      parseCssColour(rootStyle.getPropertyValue(name)) ?? fallback;
    palette = [
      token("--player-one-swoosh-amber", SWEEP_GOLD),
      token("--player-one-swoosh-magenta", SWEEP_MAGENTA),
      token("--player-one-swoosh-purple", SWEEP_PURPLE),
    ];
  }

  function paint() {
    if (!width || state === "result") return;
    if (scrub && !dragging && document.activeElement !== scrub) {
      scrub.value = String(sweepTravel(elapsed) * 100);
    }
    colours = sweepColours({ elapsedMs: elapsed, count, reducedMotion, palette, out: colours });
    if (!ctx) return;
    drawSweep(ctx, colours, { width, height, barHeight, count, start, dpr, ink });
  }

  function resize() {
    const rect = bar.getBoundingClientRect();
    width = rect.width;
    height = rect.height || COMPACTION_BAR_HEIGHT;
    barHeight = Math.max(1, height - 2 * BAR_INSET);
    dpr = window.devicePixelRatio || 1;
    // Resizing the backing store clears the pixels, so the frame is repainted
    // at once from the same clock; the sweep phase is not touched here.
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ({ count, start } = layoutBars(width));
    if (ctx) ctx.setTransform(canvas.width / Math.max(width, 1), 0, 0, canvas.height / height, 0, 0);
    if (!document.hidden) paint();
  }

  function tick(now: number) {
    if (dead || document.hidden || state === "result") {
      frame = 0;
      last = null;
      return;
    }
    if (last !== null && !dragging) elapsed += now - last;
    last = now;
    if (dpr !== (window.devicePixelRatio || 1)) resize();
    paint();
    frame = requestAnimationFrame(tick);
  }

  /** (Re)start or stop the frame loop for the current state and visibility. A
   *  tab that was hidden resumes where it paused; it never jumps ahead. */
  function visibility() {
    cancelAnimationFrame(frame);
    frame = 0;
    last = null;
    if (!document.hidden && !dead && state !== "result") frame = requestAnimationFrame(tick);
  }

  if (scrub) {
    scrub.addEventListener("pointerdown", () => { dragging = true; }, { signal });
    for (const name of ["pointerup", "pointercancel", "blur"] as const) {
      scrub.addEventListener(name, () => { dragging = false; last = null; }, { signal });
    }
    scrub.addEventListener(
      "input",
      () => {
        elapsed = elapsedForTravel(Number(scrub.value) / 100, elapsed);
        last = null;
        paint();
      },
      { signal },
    );
  }

  const sizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => resize()) : undefined;
  sizeObserver?.observe(bar);
  window.addEventListener("resize", resize, { signal });
  // next-themes switches the theme by toggling `dark` on <html>; the ink and
  // the trail tokens are re-read when it does.
  const themeObserver = new MutationObserver(() => { readTheme(); if (!document.hidden) paint(); });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
  document.addEventListener("visibilitychange", visibility, { signal });
  canvas.addEventListener("contextrestored", resize, { signal });

  readTheme();

  return {
    setState(next, { animate = true } = {}) {
      const previousWidth = width;
      transition?.cancel();
      transition = undefined;
      state = next;
      dragging = false;
      resize();
      if (
        animate &&
        !reducedMotion &&
        previousWidth > 0 &&
        Math.abs(previousWidth - width) > 0.5 &&
        typeof bar.animate === "function"
      ) {
        transition = bar.animate(
          [{ width: `${previousWidth}px` }, { width: `${width}px` }],
          { duration: WIDTH_TRANSITION_MS, easing: WIDTH_TRANSITION_EASING },
        );
      }
      visibility();
    },
    setReducedMotion(reduced) {
      reducedMotion = reduced;
      if (!document.hidden) paint();
    },
    themeChanged() {
      readTheme();
      if (!document.hidden) paint();
    },
    resize,
    elapsed: () => elapsed,
    state: () => state,
    destroy() {
      if (dead) return;
      dead = true;
      events.abort();
      transition?.cancel();
      cancelAnimationFrame(frame);
      frame = 0;
      sizeObserver?.disconnect();
      themeObserver.disconnect();
    },
  };
}
