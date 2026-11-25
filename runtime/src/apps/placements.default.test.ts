import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { DEFAULT_APP_PLACEMENTS, readAppPlacements, unplaceApp, updateAppPlacements } from "./placements.js";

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

/** Live arc is on the menu until the operator changes the placements (Frank, 23 Nov 2026, 21:34: "on the menu as an app"). */
describe("the placements an installation starts with", () => {
  it("put Live arc on the menu while nothing was ever stored", () => {
    expect(readAppPlacements(db).page).toEqual([{ source: "arc", name: "arc-live" }]);
    expect(readAppPlacements(db)).toEqual(DEFAULT_APP_PLACEMENTS);
  });

  it("keep Live arc off the menu once the operator takes it off", () => {
    updateAppPlacements(
      (current) => ({ ok: true, placements: unplaceApp(current, { ref: { source: "arc", name: "arc-live" } }) }),
      db,
    );
    expect(readAppPlacements(db).page).toEqual([]);
  });
});
