import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../arc-live/events.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  MAX_DIVISION_DISPLAY_NAME_CHARS,
  normalizeDivisionDisplayName,
  readArcDivisionName,
  readArcDivisionNames,
  setArcDivisionName,
} from "./arc-division-names.js";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  return db;
}

describe("normalizeDivisionDisplayName", () => {
  it("trims and collapses whitespace, treats blank as clear (null), and enforces bounds", () => {
    expect(normalizeDivisionDisplayName("  Platform   Core  ")).toEqual({ ok: true, name: "Platform Core" });
    expect(normalizeDivisionDisplayName("")).toEqual({ ok: true, name: null });
    expect(normalizeDivisionDisplayName("   \t  ")).toEqual({ ok: true, name: null });
    expect(normalizeDivisionDisplayName("x".repeat(MAX_DIVISION_DISPLAY_NAME_CHARS))).toEqual({
      ok: true,
      name: "x".repeat(MAX_DIVISION_DISPLAY_NAME_CHARS),
    });
    expect(normalizeDivisionDisplayName("x".repeat(MAX_DIVISION_DISPLAY_NAME_CHARS + 1))).toMatchObject({
      ok: false,
      error: expect.stringContaining("64 characters"),
    });
    expect(normalizeDivisionDisplayName("bad\u0007bell")).toMatchObject({
      ok: false,
      error: expect.stringContaining("control characters"),
    });
    expect(normalizeDivisionDisplayName(42)).toMatchObject({ ok: false });
  });
});

describe("arc_divisions store", () => {
  it("sets, updates, clears and scopes division display names per arc rootKey", () => {
    const db = freshDb();
    const events: ArcChangedPayload[] = [];
    const off = onArcChanged((event) => events.push(event));
    try {
      const rootA = "agent:main:main";
      const rootB = "agent:other:main";
      const divisionId = "example-division-0a1b2c3d4e5f";

      expect(readArcDivisionName(rootA, divisionId, db)).toBeNull();
      expect(readArcDivisionNames(rootA, db).size).toBe(0);

      const first = setArcDivisionName({
        rootKey: rootA,
        divisionId,
        name: "Platform",
        updatedBy: rootA,
        now: 1_000,
        db,
      });
      expect(first).toEqual({ previous: null, current: "Platform", changed: true });
      expect(readArcDivisionName(rootA, divisionId, db)).toBe("Platform");
      expect(readArcDivisionName(rootB, divisionId, db)).toBeNull();
      expect(readArcDivisionNames(rootA, db)).toEqual(new Map([[divisionId, "Platform"]]));

      // Repeating the same name is a no-op and emits nothing.
      const noop = setArcDivisionName({
        rootKey: rootA,
        divisionId,
        name: "Platform",
        updatedBy: rootA,
        now: 2_000,
        db,
      });
      expect(noop).toEqual({ previous: "Platform", current: "Platform", changed: false });

      // Another arc can hold its own display name for the same division id.
      setArcDivisionName({
        rootKey: rootB,
        divisionId,
        name: "Local Ops",
        updatedBy: rootB,
        now: 3_000,
        db,
      });
      expect(readArcDivisionName(rootA, divisionId, db)).toBe("Platform");
      expect(readArcDivisionName(rootB, divisionId, db)).toBe("Local Ops");

      // Clearing removes the row for rootA without touching rootB.
      const cleared = setArcDivisionName({
        rootKey: rootA,
        divisionId,
        name: null,
        updatedBy: rootA,
        now: 4_000,
        db,
      });
      expect(cleared).toEqual({ previous: "Platform", current: null, changed: true });
      expect(readArcDivisionName(rootA, divisionId, db)).toBeNull();
      expect(readArcDivisionName(rootB, divisionId, db)).toBe("Local Ops");

      expect(events.map(({ ts: _ts, ...rest }) => rest)).toEqual([
        { what: "division", sessionKey: rootA, divisionIds: [divisionId], reason: "renamed" },
        { what: "division", sessionKey: rootB, divisionIds: [divisionId], reason: "renamed" },
        { what: "division", sessionKey: rootA, divisionIds: [divisionId], reason: "renamed" },
      ]);
    } finally {
      off();
      db.close();
    }
  });
});
