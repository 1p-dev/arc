/**
 * The voice-note meter drawn as one lane of the LED sea (private-repo/1p/plans/animations/,
 * led-sea): a strip of square pixels three deep, seen from above and in front,
 * in which each bar of the level history rises as stacks of cubes (operator,
 * 2026-10-13). The data and the scroll are the level history's own
 * (audio-level-history.ts); this file only draws them.
 *
 * - The three depth rows are the voice's three bands: bass at the back, mid
 *   in the middle, treble at the front. Each row's stack rises to its band's
 *   level, so a vowel stands in the middle and an "s" lights the front. Bass
 *   is usually the tallest, so it sits at the back where it rises above the
 *   others instead of hiding them; treble comes in short bursts, so at the
 *   front it seldom covers what is behind.
 * - Colour: each band's cubes take the palette's colour of the moment they
 *   come out and keep it as they travel, so the colours flow along the lane;
 *   the three bands sit a third of the palette apart and move round it at the
 *   same pace; loudness never changes a colour (operator, 2026-10-13: "just
 *   make 3 colours, not amplitude colour changes", "cycle through the palette
 *   but equally for each band", "don't cycle the whole band at once, just the
 *   cubes coming out"). The cubes are shaded by face (front, darker side, lit
 *   top) only.
 * - Movement as in the sea: a new stack springs up past its height and
 *   settles, easing down a little like a packet's trail, but no more than a
 *   fifth, so the history never looks as if it decays; and all of it happens
 *   in the first 15% of the meter from its right edge, after which every
 *   stack stands still (operator, 2026-10-13).
 *   No glow: on the dark page it hazed the text above the meter.
 *
 * The projection is oblique, not perspective: every column is the same shape
 * wherever it is, so the lane moves by exactly the scroll and stays on whole
 * device pixels, which is what keeps the meter's slow scroll smooth.
 */

import { STREAM_PALETTES, hexChannels, type StreamGroup } from "./stream-palettes";

/** Depth rows in the lane, back to front. */
export const LED_LANE_ROWS = 3;
/** Which band each row shows, back to front: bass, mid, treble (bands are bass 0, mid 1, treble 2). */
export const LED_LANE_ROW_BAND: readonly number[] = [0, 1, 2];
/**
 * The palette as a colour wheel: the sixteen stream shades in hue order, amber
 * through red, pink, violet, blue, cyan and green back to amber.
 */
const WHEEL_ORDER: readonly [StreamGroup, number][] = [
  ["ember", 3], ["ember", 2], ["ember", 1], ["ember", 0],
  ["orchid", 3], ["orchid", 2], ["orchid", 1], ["orchid", 0],
  ["ocean", 3], ["ocean", 2], ["ocean", 1], ["ocean", 0],
  ["meadow", 0], ["meadow", 1], ["meadow", 2], ["meadow", 3],
];
/** Bars for the bands to go once round the wheel: 180, twelve seconds of recording at 15 bars a second. */
export const LED_LANE_COLOUR_CYCLE_BARS = 180;
/** Cube face width (and height) in CSS px; one cube per bar. With the gap, one bar every 8 px. */
export const LED_LANE_CUBE_CSS_PX = 6;
/** Gap between neighbouring cubes in CSS px, wide enough that each reads as its own LED. */
export const LED_LANE_GAP_CSS_PX = 2;
/**
 * How far each row further back sits, right and up, in CSS px: the oblique
 * view. Mostly from above and in front, as the sea's camera was, so the floor
 * reads as square pixels and a stack shows its front and its lit top, with
 * only a sliver of side.
 */
export const LED_LANE_DEPTH_DX_CSS_PX = 1;
export const LED_LANE_DEPTH_DY_CSS_PX = 5;
/** Clear space under the front row and above the tallest stack, in CSS px. */
export const LED_LANE_MARGIN_CSS_PX = 2;

/**
 * The trail: a bar stands at full height at the head (the right edge) and
 * eases down to SETTLE_FLOOR of it as it travels left, finishing by
 * SETTLE_ZONE of the meter's width; from there on it stands still. Half was
 * too much: the history looked as if it were degrading (operator, 2026-10-13).
 */
export const LED_LANE_SETTLE_FLOOR = 0.82;
export const LED_LANE_SETTLE_ZONE = 0.15;
/** Where the springs start handing over to the still height, as a share of the width, so nothing snaps at the zone's edge. */
const SPRING_HANDOVER_FROM = 0.1;
/**
 * The spring a stack rises and sinks on: 4.5 Hz, damped to overshoot by about
 * a sixth and settle within a third of a second, so the motion is over well
 * inside the settling zone even on a narrow phone meter.
 */
const SPRING_HZ = 4.5;
const SPRING_DAMPING = 0.5;

export interface LedLaneGeometry {
  cube: number;
  gap: number;
  pitch: number;
  dx: number;
  dy: number;
  /** The floor line of each row (its cubes' bottom edge), back to front, in device px. */
  floorY: number[];
  /** Full height a level of 1 reaches, in device px; the same for every row. */
  fullHeight: number;
}

/** The lane's geometry for a canvas `heightPx` device pixels tall; everything on whole device pixels. */
export function getLedLaneGeometry(heightPx: number, devicePixelRatio: number): LedLaneGeometry {
  const px = (css: number) => Math.max(1, Math.round(css * devicePixelRatio));
  const cube = px(LED_LANE_CUBE_CSS_PX);
  const gap = px(LED_LANE_GAP_CSS_PX);
  const dx = px(LED_LANE_DEPTH_DX_CSS_PX);
  const dy = px(LED_LANE_DEPTH_DY_CSS_PX);
  const margin = px(LED_LANE_MARGIN_CSS_PX);
  const floorY = Array.from({ length: LED_LANE_ROWS }, (_, row) => heightPx - margin - (LED_LANE_ROWS - 1 - row) * dy);
  // The back row sits highest, so its full stack and lit top set the limit.
  const fullHeight = Math.max(1, floorY[0] - dy - margin);
  return { cube, gap, pitch: cube + gap, dx, dy, floorY, fullHeight };
}

/** One cube of a stack, bottom first: its bottom above the row's floor and its painted height, in device px. */
export interface LedLaneCube {
  bottom: number;
  height: number;
}

/**
 * The cubes of a stack `height` (0 to 1 of full height) tall: whole cubes, the
 * top one cut at the height. Nothing for a stack shorter than a pixel.
 */
export function getLedLaneStack(height: number, geometry: LedLaneGeometry): LedLaneCube[] {
  const px = Math.round(Math.min(1.25, Math.max(0, height)) * geometry.fullHeight);
  const cubes: LedLaneCube[] = [];
  for (let bottom = 0; bottom < px; bottom += geometry.cube) {
    const h = Math.min(geometry.cube, px - bottom);
    if (h < 1) break;
    cubes.push({ bottom, height: h });
  }
  return cubes;
}

const smoothstep = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};

/**
 * How far a bar `distancePx` behind the head of a meter `widthPx` wide has
 * settled: 1 at the head, easing to the floor by the settling zone's edge and
 * staying there.
 */
export function ledLaneSettle(distancePx: number, widthPx: number): number {
  const zone = Math.max(1, widthPx * LED_LANE_SETTLE_ZONE);
  return 1 - (1 - LED_LANE_SETTLE_FLOOR) * smoothstep(distancePx / zone);
}

/**
 * How much of a bar's height comes from where it should stand rather than
 * from its spring: 0 near the head, rising to 1 by the settling zone's edge,
 * so past it nothing moves.
 */
export function ledLaneStill(distancePx: number, widthPx: number): number {
  const from = widthPx * SPRING_HANDOVER_FROM;
  const to = Math.max(from + 1, widthPx * LED_LANE_SETTLE_ZONE);
  return smoothstep((distancePx - from) / (to - from));
}

/**
 * The colour of bar number `bar` in a band, 0 to 255 per channel: where the
 * wheel had reached when that bar came out, so it stays with the bar. The
 * bands sit a third of the wheel apart (bass first, then mid, then treble)
 * and all move round it at the same pace, so the three always differ by the
 * same amount.
 */
export function ledLaneColour(band: number, dark: boolean, bar: number): [number, number, number] {
  const palette = STREAM_PALETTES[dark ? "dark" : "light"];
  const turn = band / 3 + bar / LED_LANE_COLOUR_CYCLE_BARS;
  const pos = (((turn % 1) + 1) % 1) * WHEEL_ORDER.length;
  const k = Math.floor(pos);
  const f = pos - k;
  const [ga, ia] = WHEEL_ORDER[k];
  const [gb, ib] = WHEEL_ORDER[(k + 1) % WHEEL_ORDER.length];
  const a = hexChannels(palette[ga][ia]);
  const b = hexChannels(palette[gb][ib]);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/**
 * The springs the stacks rise and sink on, one per bar and row, keyed by the
 * bar's number so a bar keeps its motion as it scrolls and through a commit.
 */
export interface LedLaneMotion {
  /** Move the stack for (`bar`, `row`) towards `target` over `dtMs` and answer where it is. */
  step(bar: number, row: number, target: number, dtMs: number): number;
}

export function createLedLaneMotion(slots: number): LedLaneMotion {
  const ring = Math.max(1, slots);
  const size = ring * LED_LANE_ROWS;
  const keys = new Float64Array(size).fill(-1);
  const pos = new Float32Array(size);
  const vel = new Float32Array(size);
  const omega = 2 * Math.PI * SPRING_HZ;
  return {
    step(bar, row, target, dtMs) {
      const i = (((bar % ring) + ring) % ring) * LED_LANE_ROWS + row;
      const key = bar * LED_LANE_ROWS + row;
      if (keys[i] !== key) {
        // A bar seen for the first time while time runs starts on the floor
        // and springs up; one first seen in a still paint (a paused or
        // recovered meter) is simply where it belongs.
        keys[i] = key;
        pos[i] = dtMs > 0 ? 0 : target;
        vel[i] = 0;
      }
      // Fixed small steps, so a long frame cannot make the spring blow up.
      let remaining = Math.min(100, Math.max(0, dtMs)) / 1000;
      while (remaining > 0) {
        const h = Math.min(remaining, 1 / 120);
        const acc = omega * omega * (target - pos[i]) - 2 * SPRING_DAMPING * omega * vel[i];
        vel[i] += acc * h;
        pos[i] += vel[i] * h;
        remaining -= h;
      }
      if (pos[i] < 0) {
        pos[i] = 0;
        vel[i] = 0;
      }
      return pos[i];
    },
  };
}

/** One lane cell to paint: a bar's stack in one row. */
export interface LedLaneCell {
  x: number;
  /** Stack height, 0 to 1 of full height (a spring may carry it a little past 1). */
  height: number;
  /** The row's band colour, 0 to 255 per channel. */
  colour: [number, number, number];
}

export interface LedLaneTheme {
  dark: boolean;
  /** The page's text colour, 0 to 255 per channel, for the unlit floor pixels. */
  ink: [number, number, number];
}

const rgb = (c: readonly number[], k = 1) =>
  `rgb(${Math.round(Math.min(255, c[0] * k))},${Math.round(Math.min(255, c[1] * k))},${Math.round(Math.min(255, c[2] * k))})`;
const towards = (c: readonly number[], to: number, t: number) => c.map((v) => v + (to - v) * t);

/**
 * Paint the lane: rows back to front, and within a row left to right, so
 * nearer faces cover the ones behind them. `rows[row]` lists that row's cells.
 * Nothing is drawn outside the cubes and their floor pixels.
 */
export function paintLedLane(
  ctx: CanvasRenderingContext2D,
  geometry: LedLaneGeometry,
  theme: LedLaneTheme,
  rows: ReadonlyArray<ReadonlyArray<LedLaneCell>>,
): void {
  const { cube, dx, dy } = geometry;
  const quad = (x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.lineTo(x3, y3);
    ctx.closePath();
    ctx.fill();
  };
  const floorAlpha = theme.dark ? 0.12 : 0.1;

  for (let row = 0; row < LED_LANE_ROWS; row++) {
    const ox = (LED_LANE_ROWS - 1 - row) * dx;
    const floor = geometry.floorY[row];
    const cells = rows[row] ?? [];

    for (const cell of cells) {
      const left = cell.x + ox;
      const right = left + cube;
      const stack = getLedLaneStack(cell.height, geometry);
      if (stack.length === 0) {
        // The unlit pixel: its top face on the floor, a pixel short of the row behind.
        ctx.fillStyle = `rgba(${theme.ink.join(",")},${floorAlpha})`;
        const back = Math.max(1, dy - 1);
        quad(left, floor, right, floor, right + dx, floor - back, left + dx, floor - back);
        continue;
      }
      // Every cube of a band the same colour, however tall the stack: only the faces differ.
      const lit = cell.colour;
      const k = theme.dark ? 0.95 : 1;
      const n = stack.length;
      stack.forEach((c, i) => {
        const bottom = floor - c.bottom;
        const top = bottom - c.height;
        ctx.fillStyle = rgb(lit, k);
        ctx.fillRect(left, top, cube, c.height);
        ctx.fillStyle = rgb(lit, k * (theme.dark ? 0.55 : 0.68));
        quad(right, bottom, right + dx, bottom - dy, right + dx, top - dy, right, top);
        if (i > 0) {
          // A one-pixel seam between stacked cubes.
          ctx.fillStyle = rgb(lit, k * 0.55);
          ctx.fillRect(left, bottom, cube, 1);
        }
      });
      const last = stack[n - 1];
      const topY = floor - last.bottom - last.height;
      ctx.fillStyle = rgb(towards(lit, 255, theme.dark ? 0.35 : 0.22), k);
      quad(left, topY, right, topY, right + dx, topY - dy, left + dx, topY - dy);
    }
  }
}
