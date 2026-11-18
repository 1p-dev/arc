import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { onUiPrefsUpdated } from "../ui-prefs/events.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import {
  DEFAULT_PANELS_SIDE,
  PANELS_SIDE_PREFS_KEY,
  PANELS_SIDES,
  readPanelsSide,
  readPanelsSideValue,
  setPanelsSide,
} from "./side.js";

let db: DatabaseSync;
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-panels-side-"));
  db = new (requireNodeSqlite().DatabaseSync)(join(directory, "1p.db"));
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("the side the tabs open on", () => {
  it("is right until the person chooses, as the tabs have always opened", () => {
    expect(DEFAULT_PANELS_SIDE).toBe("right");
    expect(readPanelsSide(db)).toBe("right");
  });

  it("keeps a choice on the instance and says what it was, so another browser follows", () => {
    expect(setPanelsSide("left", db)).toEqual({ side: "left", previous: "right" });
    expect(readPanelsSide(db)).toBe("left");
    expect(setPanelsSide("right", db)).toEqual({ side: "right", previous: "left" });
    expect(readPanelsSide(db)).toBe("right");
  });

  it("tells every open browser through ui.prefs.updated", () => {
    const seen: Array<Record<string, unknown>> = [];
    const off = onUiPrefsUpdated((event) => seen.push(event.prefs));
    setPanelsSide("left", db);
    off();
    expect(seen).toEqual([{ [PANELS_SIDE_PREFS_KEY]: "left" }]);
  });

  it("reads anything but left or right as the default, whatever the store holds", () => {
    expect(readPanelsSideValue("left")).toBe("left");
    for (const junk of [undefined, null, "", "centre", 1, { side: "left" }]) {
      expect(readPanelsSideValue(junk)).toBe("right");
    }
    patchUiPrefs({ [PANELS_SIDE_PREFS_KEY]: "top" }, db);
    expect(readPanelsSide(db)).toBe("right");
  });
});

describe("the web UI's copy of the setting", () => {
  // The UI cannot import this module (it is a different package), so the key and the two words are written twice and
  // pinned here: a drift would make the UI read a key the tool does not write.
  const ui = readFileSync(fileURLToPath(new URL("../../../ui/src/lib/panels-side.ts", import.meta.url)), "utf8");

  it("uses the same ui.prefs key", () => {
    expect(ui).toContain(`PANELS_SIDE_PREFS_KEY = "${PANELS_SIDE_PREFS_KEY}"`);
  });

  it("offers the same sides, with the same default", () => {
    expect(ui).toContain(`PANELS_SIDES = [${PANELS_SIDES.map((side) => `"${side}"`).join(", ")}] as const`);
    expect(ui).toContain(`DEFAULT_PANELS_SIDE: PanelsSide = "${DEFAULT_PANELS_SIDE}"`);
  });
});
