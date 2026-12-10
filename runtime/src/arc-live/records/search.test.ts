import { describe, expect, it } from "vitest";
import type { ParsedRecord } from "./parse.js";
import { recordHolds } from "./search.js";

const record: ParsedRecord = {
  id: "T-1210-platform",
  kind: "task",
  title: "Roll out example-division-0a1b2c3d4e5f routing",
  status: "open",
  owner: "example-division-0a1b2c3d4e5f manager",
  division: "example-division-0a1b2c3d4e5f",
  date: "2026-12-10",
  summary: "",
  file: "example-division-0a1b2c3d4e5f/tasks/T-1210-platform.md",
  replaces: [],
};

describe("recordHolds with stored division display names", () => {
  it("matches a stored division display name as well as the raw id", () => {
    const stored = new Map([["example-division-0a1b2c3d4e5f", "Platform"]]);
    expect(recordHolds(record, "platform", stored)).toBe(true);
    expect(recordHolds(record, "example-division-0a1b2c3d4e5f", stored)).toBe(true);
    // Without a stored name, only the id-derived prefix ("G1 local") matches.
    expect(recordHolds(record, "g1 local")).toBe(true);
    expect(recordHolds({ ...record, id: "T-1210-x" }, "platform")).toBe(false);
  });
});
