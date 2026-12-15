import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { DEFAULT_APP_PLACEMENTS, placeApp, readAppPlacements, unplaceApp, updateAppPlacements } from "./placements.js";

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

/** Under D-1215 Dashboard opens Live arc directly, so fresh installs start with no duplicate menu entry. */
describe("the placements an installation starts with", () => {
  it("start empty while nothing was ever stored (Dashboard opens Live arc)", () => {
    expect(readAppPlacements(db).page).toEqual([]);
    expect(readAppPlacements(db)).toEqual(DEFAULT_APP_PLACEMENTS);
  });

  it("persist an app placed and then removed by the operator", () => {
    const ref = { source: "arc", name: "standup" } as const;
    updateAppPlacements((current) => placeApp(current, { ref, place: "page" }), db);
    expect(readAppPlacements(db).page).toEqual([ref]);
    updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, { ref }) }), db);
    expect(readAppPlacements(db).page).toEqual([]);
  });
});
