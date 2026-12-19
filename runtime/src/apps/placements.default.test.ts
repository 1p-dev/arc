import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import {
  APP_PLACEMENTS_PREFS_KEY,
  DEFAULT_APP_PLACEMENTS,
  placeApp,
  readAppPlacements,
  singleAppPageRef,
  unplaceApp,
  updateAppPlacements,
  type AppPlacements,
} from "./placements.js";

let db: DatabaseSync;
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-placements-"));
  db = new (requireNodeSqlite().DatabaseSync)(join(directory, "1p.db"));
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

/** Live arc is on the menu as its own one-item page, its way in from the sidebar beside the Dashboard. */
describe("the placements an installation starts with", () => {
  it("put Live arc on the menu as a one-item page while nothing was ever stored", () => {
    expect(readAppPlacements(db)).toEqual(DEFAULT_APP_PLACEMENTS);
    expect(readAppPlacements(db).page).toEqual([
      {
        id: "arc-live",
        title: "Live arc",
        onMenu: true,
        items: [
          {
            id: "arc-live",
            title: "Live arc",
            scope: "project",
            what: { kind: "app", ref: { source: "arc", name: "arc-live" } },
          },
        ],
      },
    ]);
  });

  it("keep Live arc off the menu once the operator takes it off", () => {
    updateAppPlacements(
      (current) => ({ ok: true, placements: unplaceApp(current, { ref: { source: "arc", name: "arc-live" } }) }),
      db,
    );
    expect(readAppPlacements(db).page).toEqual([]);
  });

  it("persist an app placed and then removed by the operator, after Live arc", () => {
    const ref = { source: "arc", name: "standup" } as const;
    const live = { source: "arc", name: "arc-live" } as const;
    updateAppPlacements((current) => placeApp(current, { ref, place: "page" }), db);
    expect(readAppPlacements(db).page.map(singleAppPageRef)).toEqual([live, ref]);
    updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, { ref }) }), db);
    expect(readAppPlacements(db).page.map(singleAppPageRef)).toEqual([live]);
  });

  it("never writes empty titles back when an upgraded v1 value is written once", () => {
    updateUiPref(
      APP_PLACEMENTS_PREFS_KEY,
      () => ({
        v: 1,
        page: [
          { source: "arc", name: "arc-live" },
          { source: "arc", name: "long-title-app" },
          { source: "arc", name: "gone-app" },
        ],
        panel: [],
        tile: [],
        window: [],
      }),
      db,
    );

    // Before writing, parsing the v1 value leaves upgraded titles empty for the service/writer to fill.
    expect(readAppPlacements(db).page.map((p) => p.title)).toEqual(["", "", ""]);

    // Writing once upgrades to v2 and fills every empty title from manifests (cut to 24 chars) or the page id.
    updateAppPlacements((current) => ({ ok: true, placements: current }), db, {
      resolveTitle: (ref) => {
        if (ref.name === "arc-live") {
          return "Live arc";
        }
        if (ref.name === "long-title-app") {
          return "Extremely Long Manifest Title Over 24";
        }
        return undefined;
      },
    });

    const rawStored = readUiPrefs(db)[APP_PLACEMENTS_PREFS_KEY] as AppPlacements;
    expect(rawStored.v).toBe(2);
    expect(rawStored.page.map((p) => p.title)).toEqual(["Live arc", "Extremely Long Manifest", "gone-app"]);
    expect(rawStored.page.every((p) => p.title.length > 0 && p.title.length <= 24)).toBe(true);
    expect(rawStored.page.every((p) => p.items.every((i) => i.title.length > 0 && i.title.length <= 24))).toBe(true);

    // Reading the written v2 value back preserves every page cleanly.
    expect(readAppPlacements(db)).toEqual(rawStored);
  });
});
