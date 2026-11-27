import { describe, expect, it } from "vitest";
import { ArcSchema, PRETEND_PROJECT_IDS_MAX } from "../config/zod-schema.arc.js";
import { isPretendProject, newPretendIdsNotHeld, pretendProjectIdsOf } from "./pretend.js";

describe("which projects the config names as pretend", () => {
  it("reads the listed project ids, trimmed", () => {
    expect([...pretendProjectIdsOf({ arc: { pretendProjectIds: [" p-1 ", "p-2"] } })]).toEqual(["p-1", "p-2"]);
  });

  it("names none when the section, the list or an entry is missing or is not a string", () => {
    expect(pretendProjectIdsOf(undefined).size).toBe(0);
    expect(pretendProjectIdsOf({}).size).toBe(0);
    expect(pretendProjectIdsOf({ arc: {} }).size).toBe(0);
    expect(pretendProjectIdsOf({ arc: { pretendProjectIds: "p-1" } }).size).toBe(0);
    expect([...pretendProjectIdsOf({ arc: { pretendProjectIds: [7, null, "", "  ", { id: "p-1" }, "p-2"] } })]).toEqual(
      ["p-2"],
    );
  });

  it("answers a project by its whole id, trimmed, and never by a part of one or another's", () => {
    const config = { arc: { pretendProjectIds: ["8d8dba04-3d86-4c85-82cd-c29f776b8f51"] } };
    expect(isPretendProject("8d8dba04-3d86-4c85-82cd-c29f776b8f51", config)).toBe(true);
    expect(isPretendProject("  8d8dba04-3d86-4c85-82cd-c29f776b8f51 ", config)).toBe(true);
    expect(isPretendProject("8d8dba04", config)).toBe(false);
    expect(isPretendProject("00000000-0000-4000-8000-000000000000", config)).toBe(false);
    expect(isPretendProject("", config)).toBe(false);
  });
});

describe("the arc section of the config", () => {
  it("takes a list of project ids and nothing else", () => {
    expect(ArcSchema.safeParse({ pretendProjectIds: ["p-1"] }).success).toBe(true);
    expect(ArcSchema.safeParse({}).success).toBe(true);
    expect(ArcSchema.safeParse(undefined).success).toBe(true);
    expect(ArcSchema.safeParse({ pretendProjectIds: "p-1" }).success).toBe(false);
    expect(ArcSchema.safeParse({ pretendProjectIds: [""] }).success).toBe(false);
    expect(ArcSchema.safeParse({ pretendProjectIds: [7] }).success).toBe(false);
    expect(ArcSchema.safeParse({ pretendProjectIds: ["p"], other: 1 }).success).toBe(false);
  });

  it("is bounded, so a list that grows is refused", () => {
    const many = Array.from({ length: PRETEND_PROJECT_IDS_MAX + 1 }, (_, i) => `p-${i}`);
    expect(ArcSchema.safeParse({ pretendProjectIds: many }).success).toBe(false);
  });
});

describe("the ids a change would make pretend that no project holds", () => {
  const held = (id: string) => id === "p-1";

  it("names a new id the store does not hold, sorted, and none for a held one", () => {
    expect(newPretendIdsNotHeld({}, { arc: { pretendProjectIds: ["p-1", "p-3", "p-2"] } }, held)).toEqual([
      "p-2",
      "p-3",
    ]);
    expect(newPretendIdsNotHeld({}, { arc: { pretendProjectIds: ["p-1"] } }, held)).toEqual([]);
  });

  it("leaves an id already on the list alone, held or not", () => {
    const before = { arc: { pretendProjectIds: ["p-gone"] } };
    expect(newPretendIdsNotHeld(before, { arc: { pretendProjectIds: ["p-gone", "p-1"] } }, held)).toEqual([]);
    expect(newPretendIdsNotHeld(before, { arc: { pretendProjectIds: [] } }, held)).toEqual([]);
  });
});
