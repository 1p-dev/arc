import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { updateUiPref } from "../ui-prefs/store.js";
import {
  APP_PANEL_VIEW_PREFS_KEY,
  FULL_MAP_CHATS_MAX,
  fullMapTargetFor,
  parseAppPanelViews,
  parseFullMapOpens,
  readAppPanelView,
  readFullMapOpens,
  setAppPanelView,
  setFullMapOpens,
} from "./panel-view.js";

let db: DatabaseSync;
let directory = "";
const LIVE = { source: "arc" as const, name: "arc-live" };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-panel-view-"));
  db = new (requireNodeSqlite().DatabaseSync)(join(directory, "1p.db"));
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

/** How an app opens in the side panel is the person's choice (Frank, 25 Nov 2026, 13:08), per app, in ui.prefs. */
describe("an app's side panel choice", () => {
  it("is the whole app until the person chooses, and then what they chose, per app", () => {
    expect(readAppPanelView(LIVE, db)).toEqual({ panel: "whole" });
    setAppPanelView(LIVE, { panel: "tab", tab: "decisions" }, db);
    setAppPanelView({ source: "arc", name: "pulse" }, { panel: "whole" }, db);
    expect(readAppPanelView(LIVE, db)).toEqual({ panel: "tab", tab: "decisions" });
    setAppPanelView(LIVE, { panel: "whole" }, db);
    expect(readAppPanelView(LIVE, db)).toEqual({ panel: "whole" });
  });

  it("reads a stored value that does not read as the whole app, entry by entry", () => {
    updateUiPref(APP_PANEL_VIEW_PREFS_KEY, () => ({ "arc/arc-live": { panel: "tab", tab: "../../x" } }), db);
    expect(readAppPanelView(LIVE, db)).toEqual({ panel: "whole" });
    expect(parseAppPanelViews({ a: { panel: "tab", tab: "now" }, b: { panel: "side" }, c: "whole", d: null })).toEqual({
      a: { panel: "tab", tab: "now" },
    });
    expect(parseAppPanelViews([{ panel: "whole" }])).toEqual({});
  });
});

/** Where Full map opens (Frank, 25 Nov 2026, 14:48): the preview pane by default, every chat's choice, a chat's own over it. */
describe("where Full map opens", () => {
  const CHAT = "agent:main:main";

  it("is the preview pane until chosen, then every chat's choice, then a chat's own over it", () => {
    expect(fullMapTargetFor(readFullMapOpens(db), CHAT)).toBe("panel");
    setFullMapOpens({ target: "window" }, db);
    expect(fullMapTargetFor(readFullMapOpens(db), CHAT)).toBe("window");
    setFullMapOpens({ target: "browser", chat: CHAT }, db);
    expect(fullMapTargetFor(readFullMapOpens(db), CHAT)).toBe("browser");
    expect(fullMapTargetFor(readFullMapOpens(db), "agent:main:other")).toBe("window");
    // A chat set back to null follows every chat's choice again.
    setFullMapOpens({ target: null, chat: CHAT }, db);
    expect(fullMapTargetFor(readFullMapOpens(db), CHAT)).toBe("window");
    setFullMapOpens({ target: null }, db);
    expect(fullMapTargetFor(readFullMapOpens(db), CHAT)).toBe("panel");
  });

  it("reads anything else as the preview pane, and keeps at most the last chats written", () => {
    expect(parseFullMapOpens({ all: "tab", chats: { a: "sideways", b: "window" } })).toEqual({
      chats: { b: "window" },
    });
    expect(parseFullMapOpens("panel")).toEqual({ chats: {} });
    for (let n = 0; n < FULL_MAP_CHATS_MAX + 5; n += 1) {
      setFullMapOpens({ target: "window", chat: `agent:main:c${n}` }, db);
    }
    const kept = Object.keys(readFullMapOpens(db).chats);
    expect(kept).toHaveLength(FULL_MAP_CHATS_MAX);
    expect(kept).not.toContain("agent:main:c0");
    expect(kept).toContain(`agent:main:c${FULL_MAP_CHATS_MAX + 4}`);
  });
});
