import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CANVAS_HOST_PATH, CANVAS_WS_PATH, injectCanvasLiveReload } from "./surface.js";

// The injected script is served inside every canvas HTML page a node WebView
// loads, so its bytes are a contract with the shipped phone apps. sha256 of the
// snippet injected into a minimal page, recorded 2026-08-30 before the move and
// again on 2026-10-14 for the rename to Player One, where the bridge's handles
// and paths renamed with their family (private-repo/1p/plans/rename-player-one/sections/02-the-sweep.md#what-the-sweep-never-writes)
// and nothing else in the snippet changed.
const INJECTED_PAGE_SHA256 = "f5293fde06157755bac9da3aa083310c8d26ebb3c6bc319c4d539b4586f48111";

describe("canvas host surface", () => {
  it("mounts the canvas and its reload socket at the paths the node apps use", () => {
    expect(CANVAS_HOST_PATH).toBe("/__player_one__/canvas");
    expect(CANVAS_WS_PATH).toBe("/__player_one__/ws");
  });

  it("injects a byte-identical bridge script before </body>", () => {
    const out = injectCanvasLiveReload("<html><body>Hello</body></html>");
    expect(createHash("sha256").update(out, "utf8").digest("hex")).toBe(INJECTED_PAGE_SHA256);
  });

  it("keeps the action-bridge handles the shipped apps bind to", () => {
    const out = injectCanvasLiveReload("<html><body></body></html>");
    expect(out).toContain("playerOneCanvasA2UIAction");
    expect(out).toContain("globalThis.PlayerOne.sendUserAction");
    expect(out).toContain("globalThis.playerOnePostMessage");
    expect(out).toContain(CANVAS_WS_PATH);
    // A control that the assertions above can fail: the snippet is added, not
    // the whole page replaced, and it lands inside the body.
    expect(out.indexOf("<script>")).toBeGreaterThan(out.indexOf("<body>"));
    expect(out.endsWith("</body></html>")).toBe(true);
  });

  it("appends the script when there is no body to close", () => {
    const out = injectCanvasLiveReload("<p>bare</p>");
    expect(out.startsWith("<p>bare</p>")).toBe(true);
    expect(out).toContain("playerOneCanvasA2UIAction");
  });
});
