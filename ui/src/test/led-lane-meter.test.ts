import { describe, expect, it } from "vitest";

import {
  LED_LANE_COLOUR_CYCLE_BARS,
  LED_LANE_ROW_BAND,
  LED_LANE_ROWS,
  LED_LANE_SETTLE_FLOOR,
  LED_LANE_SETTLE_ZONE,
  createLedLaneMotion,
  getLedLaneGeometry,
  getLedLaneStack,
  ledLaneColour,
  ledLaneSettle,
  ledLaneStill,
} from "@/lib/led-lane-meter";

describe("LED lane geometry", () => {
  it("puts every row's floor and the full height on whole device pixels at any density", () => {
    for (const [height, dpr] of [[44, 1], [88, 2], [55, 1.25], [66, 1.5]] as const) {
      const g = getLedLaneGeometry(height, dpr);
      for (const n of [g.cube, g.gap, g.pitch, g.dx, g.dy, g.fullHeight, ...g.floorY]) expect(Number.isInteger(n)).toBe(true);
      expect(g.floorY).toHaveLength(LED_LANE_ROWS);
      // Rows further back sit higher.
      expect(g.floorY[0]).toBeLessThan(g.floorY[1]);
      expect(g.floorY[1]).toBeLessThan(g.floorY[2]);
      // The back row's full stack and its lit top stay inside the canvas.
      expect(g.floorY[0] - g.fullHeight - g.dy).toBeGreaterThanOrEqual(0);
    }
  });

  it("shows bass at the back, mid in the middle and treble at the front, so the tall bass never hides the others", () => {
    expect(LED_LANE_ROW_BAND).toEqual([0, 1, 2]);
  });
});

describe("LED lane stacks", () => {
  const g = getLedLaneGeometry(44, 1);

  it("shows silence as no stack at all: the unlit floor pixel is the mark", () => {
    expect(getLedLaneStack(0, g)).toEqual([]);
  });

  it("stacks whole cubes and cuts the top one at the height", () => {
    const stack = getLedLaneStack(0.5, g);
    expect(stack.reduce((sum, c) => sum + c.height, 0)).toBe(Math.round(0.5 * g.fullHeight));
    expect(stack.slice(0, -1).every((c) => c.height === g.cube)).toBe(true);
    stack.forEach((c, i) => expect(c.bottom).toBe(i * g.cube));
  });

  it("lets a spring carry a stack a little past full height, never without limit", () => {
    const full = getLedLaneStack(1, g).reduce((s, c) => s + c.height, 0);
    const over = getLedLaneStack(2, g).reduce((s, c) => s + c.height, 0);
    expect(over).toBeGreaterThan(full);
    expect(over).toBe(Math.round(1.25 * g.fullHeight));
  });
});

describe("LED lane settling", () => {
  const W = 540;

  it("eases a bar down a little from the head, never so far it looks degraded", () => {
    expect(ledLaneSettle(0, W)).toBe(1);
    expect(LED_LANE_SETTLE_FLOOR).toBeGreaterThanOrEqual(0.8);
    expect(ledLaneSettle(W * 0.05, W)).toBeLessThan(1);
    expect(ledLaneSettle(W * 0.05, W)).toBeGreaterThan(ledLaneSettle(W * 0.1, W));
  });

  it("is over within the first 15% of the meter: past it every bar stands still at the floor", () => {
    expect(LED_LANE_SETTLE_ZONE).toBe(0.15);
    for (const d of [W * 0.15, W * 0.4, W]) {
      expect(ledLaneSettle(d, W)).toBe(LED_LANE_SETTLE_FLOOR);
      expect(ledLaneStill(d, W)).toBe(1);
    }
    // The springs hand over gradually just before the edge, so nothing snaps.
    expect(ledLaneStill(W * 0.05, W)).toBe(0);
    expect(ledLaneStill(W * 0.125, W)).toBeGreaterThan(0);
    expect(ledLaneStill(W * 0.125, W)).toBeLessThan(1);
  });

  it("scales the zone with the meter, so a narrow phone meter settles over its own first 15%", () => {
    expect(ledLaneSettle(250 * 0.15, 250)).toBe(LED_LANE_SETTLE_FLOOR);
    expect(ledLaneSettle(250 * 0.15, 540)).toBeGreaterThan(LED_LANE_SETTLE_FLOOR);
  });
});

describe("LED lane colours", () => {
  const key = (c: number[]) => c.map(Math.round).join(",");

  it("gives each band its own colour for any bar, on both pages", () => {
    for (const dark of [false, true]) {
      for (const bar of [0, 47, 133]) {
        expect(new Set([0, 1, 2].map((band) => key(ledLaneColour(band, dark, bar)))).size).toBe(3);
      }
    }
  });

  it("keeps a bar's colour with the bar, and moves the bands round the palette together, a third apart", () => {
    expect(key(ledLaneColour(1, false, 40))).toBe(key(ledLaneColour(1, false, 40)));
    const third = LED_LANE_COLOUR_CYCLE_BARS / 3;
    for (const bar of [0, 25, 100]) {
      expect(key(ledLaneColour(1, false, bar))).toBe(key(ledLaneColour(0, false, bar + third)));
      expect(key(ledLaneColour(2, false, bar))).toBe(key(ledLaneColour(1, false, bar + third)));
    }
    expect(key(ledLaneColour(0, true, LED_LANE_COLOUR_CYCLE_BARS))).toBe(key(ledLaneColour(0, true, 0)));
  });

  it("changes colour gently from one bar to the next, so the lane flows rather than flickers", () => {
    const at = (bar: number) => ledLaneColour(0, true, bar);
    for (let bar = 0; bar < LED_LANE_COLOUR_CYCLE_BARS; bar++) {
      const [a, b] = [at(bar), at(bar + 1)];
      expect(Math.max(...a.map((v, i) => Math.abs(v - b[i])))).toBeLessThan(30);
    }
  });
});

describe("LED lane springs", () => {
  it("springs a new bar up past its height and settles it there within a third of a second", () => {
    const motion = createLedLaneMotion(16);
    let peak = 0;
    let h = 0;
    let atThird = 0;
    for (let t = 0; t < 120; t++) {
      h = motion.step(5, 1, 0.6, 16);
      peak = Math.max(peak, h);
      if (t === 20) atThird = h;
    }
    expect(peak).toBeGreaterThan(0.6);
    expect(peak).toBeLessThan(0.6 * 1.25);
    // Within a few per cent of its height by a third of a second.
    expect(Math.abs(atThird - 0.6)).toBeLessThan(0.6 * 0.05);
    expect(h).toBeCloseTo(0.6, 2);
  });

  it("keeps a bar's motion by its number, and shows a bar first seen in a still paint where it belongs", () => {
    const motion = createLedLaneMotion(16);
    motion.step(7, 0, 0.5, 16);
    const mid = motion.step(7, 0, 0.5, 16);
    expect(motion.step(7, 0, 0.5, 0)).toBe(mid);
    expect(motion.step(9, 2, 0.4, 0)).toBeCloseTo(0.4, 6);
    // A different row of the same bar is its own spring.
    expect(motion.step(7, 1, 0.5, 0)).toBeCloseTo(0.5, 6);
  });

  it("cannot blow up on a long frame", () => {
    const motion = createLedLaneMotion(4);
    motion.step(1, 0, 1, 16);
    const h = motion.step(1, 0, 1, 10_000);
    expect(Number.isFinite(h)).toBe(true);
    expect(h).toBeLessThan(1.5);
  });
});
