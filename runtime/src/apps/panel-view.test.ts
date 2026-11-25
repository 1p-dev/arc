import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { updateUiPref } from "../ui-prefs/store.js";
import { APP_PANEL_VIEW_PREFS_KEY, parseAppPanelViews, readAppPanelView, setAppPanelView } from "./panel-view.js";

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
