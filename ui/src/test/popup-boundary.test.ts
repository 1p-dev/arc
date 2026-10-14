import { afterEach, describe, expect, it } from "vitest";
import { popupCollisionBoundary } from "@/lib/popup-boundary";

/**
 * Where a portalled popup must stay (lib/popup-boundary.ts): inside the Player One
 * Sidekick side panel's column when the document is the panel, and wherever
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

