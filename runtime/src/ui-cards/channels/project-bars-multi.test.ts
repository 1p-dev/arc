import { describe, expect, it } from "vitest";
import { readChart } from "../../canon/a2ui-chat-catalogue.mjs";
import { multiBarChartLines } from "./project-bars-multi.js";

describe("multiBarChartLines (groupedBar & stackedBar Telegram projection)", () => {
  it("projects groupedBar with currency unit, highlight bolding, and caption", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: ["Direct", "Partner", "Self-serve"],
      points: [
        { label: "Q1", values: [42, 28, 19] },
        { label: "Q2", values: [48, 31, 24] },
        { label: "Q3", values: [61, 36, 33] },
        { label: "Q4", values: [54, 39, 29] },
      ],
      highlight: "Q3",
    });

    expect(multiBarChartLines(reading, "£", "Q3", "Finance close, FY2026 (£k)")).toEqual([
      "Q1: Direct £42, Partner £28, Self-serve £19",
      "Q2: Direct £48, Partner £31, Self-serve £24",
      "**Q3: Direct £61, Partner £36, Self-serve £33**",
      "Q4: Direct £54, Partner £39, Self-serve £29",
      "Finance close, FY2026 (£k)",
    ]);
  });

  it("bolds the highest-total category (first of a tie) when no highlight is set, omits null gaps, and formats negatives", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: ["Actual", "Delta"],
      points: [
        { label: "Jan", values: [100, -15] },
        { label: "Feb", values: [120, null] },
        { label: "Mar", values: [120, 0] },
      ],
    });

    // Totals: Jan=85, Feb=120, Mar=120 -> Feb wins tie (first highest)
    expect(multiBarChartLines(reading, "£")).toEqual([
      "Jan: Actual £100, Delta -£15",
      "**Feb: Actual £120**",
      "Mar: Actual £120, Delta £0",
    ]);
  });

  it("uses highlight parameter fallback when reading.mark is -1", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: ["A", "B"],
      points: [
        { label: "North", values: [10, 20] },
        { label: "South", values: [50, 60] },
      ],
    });

    expect(multiBarChartLines(reading, undefined, "North")).toEqual([
      "**North: A 10, B 20**",
      "South: A 50, B 60",
    ]);
  });

  it("projects stackedBar as 100%-summing shares with parenthetical totals when unit is not '%'", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: ["Web", "Telegram", "Email", "Voice"],
      points: [
        { label: "Q1", values: [317, 202, 137, 64] },
        { label: "Q2", values: [332, 267, 138, 73] },
        { label: "Q3", values: [329, 347, 134, 80] },
        { label: "Q4", values: [287, 344, 115, 74] },
      ],
      highlight: "Q3",
    });

    expect(multiBarChartLines(reading, undefined, "Q3", "Support queue export, 2026")).toEqual([
      "Q1: Web 44%, Telegram 28%, Email 19%, Voice 9% (720)",
      "Q2: Web 41%, Telegram 33%, Email 17%, Voice 9% (810)",
      "**Q3: Web 37%, Telegram 39%, Email 15%, Voice 9% (890)**",
      "Q4: Web 35%, Telegram 42%, Email 14%, Voice 9% (820)",
      "Support queue export, 2026",
    ]);

    // With explicit non-% unit, total includes formatted unit
    expect(multiBarChartLines(reading, "tickets", "Q3")[0]).toBe(
      "Q1: Web 44%, Telegram 28%, Email 19%, Voice 9% (720 tickets)",
    );
  });

  it("omits parenthetical (total) on stackedBar when unit is '%'", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: ["A", "B", "C"],
      points: [
        { label: "M1", values: [1, 1, 1] },
        { label: "M2", values: [60, 40, 0] },
      ],
    });

    // Largest-remainder 1:1:1 -> 34%, 33%, 33%; M2 has higher total (100 > 3) so bolded
    expect(multiBarChartLines(reading, "%")).toEqual([
      "M1: A 34%, B 33%, C 33%",
      "**M2: A 60%, B 40%, C 0%**",
    ]);
    expect(multiBarChartLines(reading, " % ")[0]).toBe("M1: A 34%, B 33%, C 33%");
  });

  it("stays language-neutral with non-English labels and invents zero English words", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: ["Nord", "Süd"],
      points: [{ label: "Januar", values: [1200, 800] }],
    });

    expect(multiBarChartLines(reading, "€", undefined, "Monatsbericht\n2026")).toEqual([
      "**Januar: Nord 60%, Süd 40% (€2,000)**",
      "Monatsbericht 2026",
    ]);
  });

  it("returns empty array for empty groups, <2 series, or non-multi-series kinds", () => {
    expect(multiBarChartLines(readChart({ kind: "groupedBar", series: ["A", "B"], points: [] }))).toEqual([]);
    expect(multiBarChartLines(readChart({ kind: "stackedBar", series: ["A", "B"], points: [] }))).toEqual([]);
    expect(multiBarChartLines(readChart({ kind: "bar", points: [{ label: "A", value: 1 }] }))).toEqual([]);
    expect(multiBarChartLines(readChart({ kind: "sparkline", points: [1, 2, 3] }))).toEqual([]);
  });
});
