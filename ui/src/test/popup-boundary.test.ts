import { afterEach, describe, expect, it } from "vitest";
import { popupCollisionBoundary, submenuOverlap } from "@/lib/popup-boundary";

/**
 * Where a portalled popup must stay (lib/popup-boundary.ts): inside the Easy
 * Rider side panel's column when the document is the panel, and wherever
 * Radix would keep it otherwise.
 */
afterEach(() => {
  document.documentElement.removeAttribute("data-presentation");
  document.body.innerHTML = "";
});

describe("popupCollisionBoundary", () => {
  it("is nothing on the site, so Radix keeps its own default", () => {
    document.body.innerHTML = '<div data-presentation="sidebar"></div>';
    expect(popupCollisionBoundary()).toBeNull();
  });

  it("is the panel's column when the document is the panel", () => {
    document.documentElement.setAttribute("data-presentation", "sidebar");
    document.body.innerHTML = '<div id="panel" data-presentation="sidebar"></div>';
    expect(popupCollisionBoundary()?.id).toBe("panel");
  });
});

/**
 * Where a submenu goes (lib/popup-boundary.ts, `submenuOverlap`): beside its
 * parent when either side has room, over it when neither has. The numbers are
 * the ones measured on 2026-09-13: a 288 px picker off a 208 px row menu.
 */
describe("submenuOverlap", () => {
  const menu = { left: 208, right: 416, width: 208 };

  it("sits beside the parent when a side has room, even the far side", () => {
    // 1300 px wide: 884 px to the right of the menu is plenty.
    expect(submenuOverlap(288, { left: 1048, right: 1256, width: 208 }, { left: 0, right: 1300 })).toBe(0);
    // Room only on the left (200 px of it): still beside, Radix flips it there.
    expect(submenuOverlap(180, menu, { left: 0, right: 420 })).toBe(0);
  });

  it("keeps 8 px from the edge before calling a side roomy", () => {
    expect(submenuOverlap(200, menu, { left: 0, right: 420 })).toBe(0);
    expect(submenuOverlap(201, menu, { left: 0, right: 420 })).toBe(-(208 - 32));
  });

  it("draws over the parent, leaving a strip of it, when neither side has room", () => {
    // The panel's 460 px column: 44 px to the right, 208 to the left, a 288 px picker.
    expect(submenuOverlap(288, menu, { left: 0, right: 460 })).toBe(-176);
  });

  it("never pulls a submenu further than its parent is wide", () => {
    expect(submenuOverlap(288, { left: 0, right: 24, width: 24 }, { left: 0, right: 100 })).toBe(0);
  });
});
