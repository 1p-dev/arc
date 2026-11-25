import { describe, expect, it } from "vitest";

import { clampZoom, fitZoom, floorFitZoom, MAX_ZOOM, MIN_ZOOM, OPEN_FIT_FLOOR, WHEEL_NOTCH_STEP, wheelZoomStep, zoomAtPoint } from "@/components/pan-zoom";

describe("the zoom the maps share", () => {
  it("keeps the point under the pointer still, whatever the zoom does", () => {
    const view = { panX: -120, panY: 40, zoom: 1 };
    for (const zoom of [0.5, 1.5, 2]) {
      const next = zoomAtPoint(view, 300, 200, zoom);
      // The picture point under (300, 200) before: ((300 - panX) / zoom, ...); the same one after.
      const before = { x: (300 - view.panX) / view.zoom, y: (200 - view.panY) / view.zoom };
      const after = { x: (300 - next.panX) / next.zoom, y: (200 - next.panY) / next.zoom };
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
      expect(next.zoom).toBe(zoom);
    }
  });

  it("is the flow canvas's: its bounds, and the same pan for the same wheel", () => {
    expect([MIN_ZOOM, MAX_ZOOM]).toEqual([0.2, 2]);
    // What FlowCanvas computed inline before it took this: pan' = m - (m - pan) * (new / old).
    const view = { panX: 25, panY: -10, zoom: 0.8 };
    const next = zoomAtPoint(view, 410, 220, 0.88);
    expect(next.panX).toBeCloseTo(410 - (410 - 25) * (0.88 / 0.8), 9);
    expect(next.panY).toBeCloseTo(220 - (220 + 10) * (0.88 / 0.8), 9);
  });

  it("clamps to the bounds", () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(9)).toBe(MAX_ZOOM);
    expect(clampZoom(1.2)).toBe(1.2);
  });

  it("moves a notch of a mouse wheel by one step, and a trackpad's small deltas by their share", () => {
    expect(wheelZoomStep(-100)).toBeCloseTo(WHEEL_NOTCH_STEP, 9);
    expect(wheelZoomStep(100)).toBeCloseTo(-WHEEL_NOTCH_STEP, 9);
    expect(Math.abs(wheelZoomStep(-4))).toBeLessThan(0.01);
    // A line-mode wheel (Firefox) is about a notch a line's worth of lines.
    expect(wheelZoomStep(-3, 1)).toBeCloseTo(WHEEL_NOTCH_STEP, 1);
    // A pinch gesture sends ctrl + wheel with small deltas, so it takes a larger share of each.
    expect(Math.abs(wheelZoomStep(-4, 0, true))).toBeGreaterThan(Math.abs(wheelZoomStep(-4)) * 5);
  });

  it("never leaps: one event moves the zoom by at most a fifth", () => {
    expect(wheelZoomStep(-5000)).toBe(0.2);
    expect(wheelZoomStep(5000)).toBe(-0.2);
  });

  it("fits a picture in a box with room to spare, and never enlarges a small one past life size", () => {
    expect(fitZoom({ width: 1000, height: 500 }, { width: 2000, height: 400 }, 0)).toBeCloseTo(0.5, 9);
    expect(fitZoom({ width: 1000, height: 500 }, { width: 400, height: 2000 }, 0)).toBeCloseTo(0.25, 9);
    expect(fitZoom({ width: 1000, height: 500 }, { width: 2000, height: 400 }, 25)).toBeCloseTo(0.475, 9);
    expect(fitZoom({ width: 1000, height: 500 }, { width: 100, height: 50 })).toBe(1);
    expect(fitZoom({ width: 1000, height: 500 }, { width: 100000, height: 50 })).toBe(MIN_ZOOM);
    expect(fitZoom({ width: 1000, height: 500 }, { width: 0, height: 0 })).toBe(1);
  });

  it("opens a map no smaller than the legible floor, and as fitted as before when that is larger", () => {
    expect(floorFitZoom({ width: 1000, height: 500 }, { width: 5000, height: 400 })).toBe(OPEN_FIT_FLOOR);
    expect(floorFitZoom({ width: 1000, height: 500 }, { width: 1100, height: 400 })).toBeCloseTo(1000 / 1100, 9);
    expect(floorFitZoom({ width: 1000, height: 500 }, { width: 100, height: 50 })).toBe(1);
    // A floor past life size is held at life size.
    expect(floorFitZoom({ width: 1000, height: 500 }, { width: 5000, height: 400 }, 0, 3)).toBe(1);
  });
});
