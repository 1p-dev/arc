import { describe, expect, it } from "vitest";
import { railScrolls } from "./useRailRoom";

/** Desktop (44px entry, 10px gap, 54px step): default bottom is Dashboard + Settings + Trash (152px). */
const DESKTOP = { top: 500, bottom: 152 };
const desktopAt = (room: number, over: Partial<typeof DESKTOP> = {}) => railScrolls({ ...DESKTOP, ...over, room }, "desktop");

/** Drawer (64px entry, 4px gap, 68px step): Dashboard + Trash (132px). */
const DRAWER = { top: 600, bottom: 132 };
const drawerAt = (room: number, over: Partial<typeof DRAWER> = {}) => railScrolls({ ...DRAWER, ...over, room }, "drawer");

describe("what scrolls on the two-zone rail", () => {
  it("covers the three room cases on desktop: plenty of room, top scrolls over whole bottom, and too low scrolls all", () => {
    // Case 1: plenty of room (both zones fit whole with empty room between them -> "top").
    expect(desktopAt(800, { top: 152 })).toBe("top");
    // Case 2: top overflows, at least two top entries (98px) fit over bottom + 10px gap -> bottom stays whole, top scrolls.
    expect(desktopAt(260)).toBe("top");
    // Case 3: too low for two top entries over bottom -> everything between project entry and card scrolls ("all").
    expect(desktopAt(259)).toBe("all");
    // Short top (one 44px entry, e.g. plus alone): stays "top" while the whole top fits, switches to "all" below that.
    expect(desktopAt(206, { top: 44 })).toBe("top");
    expect(desktopAt(205, { top: 44 })).toBe("all");
    // Empty top: stays "top" while bottom fits, switches to "all" when bottom overflows room.
    expect(desktopAt(152, { top: 0 })).toBe("top");
    expect(desktopAt(151, { top: 0 })).toBe("all");
  });

  it("uses the drawer's 68px step, 64px entry and 4px gap", () => {
    // Plenty of room and top-overflow thresholds: two entries = 132px, gap = 4px, bottom = 132px -> 268px.
    expect(drawerAt(900, { top: 200 })).toBe("top");
    expect(drawerAt(268)).toBe("top");
    expect(drawerAt(267)).toBe("all");
    // Short top (one 64px entry): 132 + 4 + 64 = 200px.
    expect(drawerAt(200, { top: 64 })).toBe("top");
    expect(drawerAt(199, { top: 64 })).toBe("all");
    // Empty bottom (Dashboard removed, no Trash): stays "top" at any positive room.
    expect(drawerAt(132, { bottom: 0 })).toBe("top");
    expect(drawerAt(131, { bottom: 0 })).toBe("all");
  });

  it("keeps top mode while not laid out (room === 0)", () => {
    expect(railScrolls({ room: 0, top: 0, bottom: 0 })).toBe("top");
  });
});
