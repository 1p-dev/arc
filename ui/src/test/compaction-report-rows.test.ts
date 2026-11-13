// The one reader of `chat.reports.list` rows, shared by the chat's own compaction result and the chat
// settings modal's list of past compactions, so the two cannot disagree about what a row holds.

import { describe, expect, it } from "vitest";
import {
  compactionTurnLabel,
  readCompactionReport,
  readCompactionReports,
} from "@/lib/compaction-report-rows";

const BASE = {
  sessionKey: "agent:main:thread-1",
  operationId: " op-1 ",
  compactionEntryId: "entry-1",
  createdAt: "2026-11-12T10:00:00.000Z",
  report: "The summary.",
  coveredRange: { firstEntryId: "a", lastEntryId: "b", firstTurnNo: 3, lastTurnNo: 41, fromTs: 1, toTs: 2 },
};

describe("a compaction report row", () => {
  it("keeps the keys, the summary, the time and the turns it covers, trimmed", () => {
    expect(readCompactionReport(BASE)).toEqual({
      operationId: "op-1",
      compactionEntryId: "entry-1",
      report: "The summary.",
      createdAt: "2026-11-12T10:00:00.000Z",
      coveredRange: { firstTurnNo: 3, lastTurnNo: 41 },
    });
  });

  it("reads what started it, who asked and the sizes when the list carries them", () => {
    const sizes = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };
    expect(
      readCompactionReport({ ...BASE, startedBy: "idle", requestSource: "auto", requestedAt: "2026-11-12T09:59:00.000Z", sizes }),
    ).toMatchObject({ startedBy: "idle", requestSource: "auto", sizes });
  });

  it.each(["operator", "agent", "trigger", "idle", "overflow"])("knows %s as what started it", (startedBy) => {
    expect(readCompactionReport({ ...BASE, startedBy })?.startedBy).toBe(startedBy);
  });

  it("leaves out what started it, who asked and the sizes when they are not what they say", () => {
    const row = readCompactionReport({
      ...BASE,
      startedBy: "the-moon",
      requestSource: "robot",
      sizes: { sourcePrefixTokens: 10, replacementTokens: "5", savingsTokens: 5 },
    });
    expect(row).not.toHaveProperty("startedBy");
    expect(row).not.toHaveProperty("requestSource");
    expect(row).not.toHaveProperty("sizes");
    expect(readCompactionReport({ ...BASE, sizes: { sourcePrefixTokens: -1, replacementTokens: 0, savingsTokens: 0 } })).not.toHaveProperty("sizes");
  });

  it("has none of them for a compaction with no status entries", () => {
    const row = readCompactionReport(BASE);
    for (const field of ["startedBy", "requestSource", "sizes"]) expect(row).not.toHaveProperty(field);
  });

  it("drops a range that is not a turn number, and keeps the row", () => {
    expect(
      readCompactionReport({ ...BASE, coveredRange: { firstTurnNo: 0, lastTurnNo: 2.5 } })?.coveredRange,
    ).toEqual({});
    expect(readCompactionReport({ ...BASE, coveredRange: null })?.coveredRange).toEqual({});
  });

  it.each([
    ["no operation id", { ...BASE, operationId: " " }],
    ["no entry id", { ...BASE, compactionEntryId: undefined }],
    ["no summary", { ...BASE, report: undefined }],
    ["not an object", "row"],
    ["an array", []],
    ["nothing", null],
  ])("drops a row with %s", (_label, value) => {
    expect(readCompactionReport(value)).toBeNull();
  });

  it("reads a list in the order it gives, dropping the rows that are not whole", () => {
    const rows = readCompactionReports({
      reports: [BASE, { ...BASE, operationId: "" }, { ...BASE, operationId: "op-2" }],
    });
    expect(rows.map((row) => row.operationId)).toEqual(["op-1", "op-2"]);
    expect(readCompactionReports(undefined)).toEqual([]);
    expect(readCompactionReports({ reports: "none" })).toEqual([]);
  });
});

describe("the turns a compaction covers", () => {
  it("says one turn or a range, and nothing without both ends", () => {
    expect(compactionTurnLabel(4, 4)).toBe("Turn 4");
    expect(compactionTurnLabel(4, 9)).toBe("Turns 4–9");
    expect(compactionTurnLabel(4, undefined)).toBeNull();
    expect(compactionTurnLabel(undefined, 9)).toBeNull();
    expect(compactionTurnLabel()).toBeNull();
  });
});
