import { describe, expect, it } from "vitest";
import { chartSize, DEFAULT_TRAY_COLUMNS, MAX_TRAY_COLUMNS, MIN_TRAY_COLUMNS, trayColumns, traySize } from "./org-chart-layout";
import type { OrgChartNode } from "./types";

/** A lead with `count` workers under it, as a division with many chats is drawn. */
function lead(id: string, count: number): OrgChartNode {
  return { id, label: id, children: Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}`, label: `Worker ${i}` })) };
}

/** This arc as Frank saw it on 25 Nov 2026: the arc's chat over two divisions, one with 25 boxes (24 and "more"), one with 13. */
const ARC: OrgChartNode[] = [{ id: "arc", label: "Arc", children: [lead("division:arc", 25), lead("division:ops", 13)] }];

describe("how wide an org chart's trays are drawn", () => {
  it("draws wide rows in a wide page, so the chart is not a tall thin strip", () => {
    const columns = trayColumns(ARC, { width: 1600, height: 800 });
    expect(columns).toBeGreaterThan(DEFAULT_TRAY_COLUMNS);
    const size = chartSize(ARC, columns);
    // Wider than tall, as the page is.
    expect(size.width).toBeGreaterThan(size.height);
  });

  it("draws fewer columns in a narrow side panel than in a wide page", () => {
    expect(trayColumns(ARC, { width: 420, height: 900 })).toBeLessThan(trayColumns(ARC, { width: 1600, height: 800 }));
  });

  it("fits the chart at a larger zoom than the old fixed four columns, in a wide page", () => {
    const frame = { width: 1600, height: 800 };
    const zoomAt = (columns: number) => {
      const size = chartSize(ARC, columns);
      return Math.min(frame.width / size.width, frame.height / size.height);
    };
    expect(zoomAt(trayColumns(ARC, frame))).toBeGreaterThan(zoomAt(DEFAULT_TRAY_COLUMNS));
  });

  it("stays within its bounds", () => {
    const one: OrgChartNode[] = [lead("division:big", 200)];
    expect(trayColumns(one, { width: 100000, height: 10 })).toBe(MAX_TRAY_COLUMNS);
    expect(trayColumns(one, { width: 10, height: 100000 })).toBe(MIN_TRAY_COLUMNS);
  });

  it("keeps the default with no box yet, or no tray to size", () => {
    expect(trayColumns(ARC, null)).toBe(DEFAULT_TRAY_COLUMNS);
    expect(trayColumns(ARC, { width: 0, height: 600 })).toBe(DEFAULT_TRAY_COLUMNS);
    expect(trayColumns([lead("small", 3)], { width: 1600, height: 800 })).toBe(DEFAULT_TRAY_COLUMNS);
  });

  it("sizes a tray by its rows", () => {
    expect(traySize(25, 5)).toEqual({ width: 5 * 112 + 4 * 8 + 24, height: 5 * 136 + 4 * 8 + 24 });
    // Fewer nodes than columns: as wide as the nodes, one row.
    expect(traySize(2, 8).width).toBe(2 * 112 + 8 + 24);
  });
});
