import { describe, expect, it } from "vitest";

import {
  EDGE_BAND_PX,
  EDGE_MAX_SPEED_PX_PER_S,
  edgeScrollSpeed,
} from "@/components/sidebar/recent-chats/useDragEdgeScroll";

// A list from y=100 to y=700 in the viewport.
const LIST = { top: 100, bottom: 700 };

describe("edgeScrollSpeed: where a dragged chat scrolls the sidebar list", () => {
  it("does not scroll while the pointer is outside both bands", () => {
    expect(edgeScrollSpeed(400, LIST)).toBe(0);
    // The band is a distance inside the edge, so its inner boundary is still outside it.
    expect(edgeScrollSpeed(LIST.top + EDGE_BAND_PX, LIST)).toBe(0);
    expect(edgeScrollSpeed(LIST.bottom - EDGE_BAND_PX, LIST)).toBe(0);
  });

  it("scrolls up in the top band and down in the bottom band", () => {
    expect(edgeScrollSpeed(LIST.top + 10, LIST)).toBeLessThan(0);
    expect(edgeScrollSpeed(LIST.bottom - 10, LIST)).toBeGreaterThan(0);
  });

  it("is the same speed at either edge, in opposite directions", () => {
    for (const inside of [0, 5, 20, 40]) {
      expect(edgeScrollSpeed(LIST.top + inside, LIST)).toBeCloseTo(-edgeScrollSpeed(LIST.bottom - inside, LIST), 9);
    }
  });

  it("grows towards the edge", () => {
    let last = 0;
    for (let inside = EDGE_BAND_PX - 1; inside >= 0; inside -= 1) {
      const speed = Math.abs(edgeScrollSpeed(LIST.top + inside, LIST));
      expect(speed).toBeGreaterThan(last);
      last = speed;
    }
  });

  it("is quiet in the outer half of the band, so a folder near the edge can be aimed at", () => {
    const halfway = Math.abs(edgeScrollSpeed(LIST.top + EDGE_BAND_PX / 2, LIST));
    expect(halfway).toBeCloseTo(EDGE_MAX_SPEED_PX_PER_S / 4, 9);
  });

  it("reaches the top speed at the edge and holds it up to one band past it", () => {
    expect(edgeScrollSpeed(LIST.top, LIST)).toBeCloseTo(-EDGE_MAX_SPEED_PX_PER_S, 9);
    // Over the title row above the list, or the account card below it.
    expect(edgeScrollSpeed(LIST.top - 20, LIST)).toBeCloseTo(-EDGE_MAX_SPEED_PX_PER_S, 9);
    expect(edgeScrollSpeed(LIST.bottom + 20, LIST)).toBeCloseTo(EDGE_MAX_SPEED_PX_PER_S, 9);
    expect(edgeScrollSpeed(LIST.top - EDGE_BAND_PX, LIST)).toBeCloseTo(-EDGE_MAX_SPEED_PX_PER_S, 9);
  });

  it("stops asking for scroll once the pointer is more than a band past the edge", () => {
    expect(edgeScrollSpeed(LIST.top - EDGE_BAND_PX - 1, LIST)).toBe(0);
    expect(edgeScrollSpeed(LIST.bottom + EDGE_BAND_PX + 1, LIST)).toBe(0);
  });

  it("takes the nearer edge when a short list's bands overlap", () => {
    const short = { top: 0, bottom: 60 };
    expect(edgeScrollSpeed(20, short)).toBeLessThan(0);
    expect(edgeScrollSpeed(40, short)).toBeGreaterThan(0);
  });

  it("takes the band and the top speed as arguments", () => {
    expect(edgeScrollSpeed(LIST.bottom - 10, LIST, 100, 1000)).toBeCloseTo(1000 * 0.9 * 0.9, 9);
    expect(edgeScrollSpeed(LIST.bottom - 150, LIST, 100, 1000)).toBe(0);
  });

  it("is 0 for a pointer position it cannot read", () => {
    expect(edgeScrollSpeed(Number.NaN, LIST)).toBe(0);
    expect(edgeScrollSpeed(Number.POSITIVE_INFINITY, LIST)).toBe(0);
  });
});
