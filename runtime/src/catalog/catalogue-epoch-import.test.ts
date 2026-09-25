import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  epochFamilyGrades,
  gradeOfCapability,
  mergeFamily,
  readCsv,
  writeFamilies,
} from "../../scripts/models-catalogue/import-epoch.mjs";
import { parseJsonc } from "./catalogue-format.js";

// The Epoch import's pieces on synthetic data: fake model names, fake results. It must not move when Epoch's data or
// a real family changes.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function epochDir(files: { eci: string; edi: string; processed: string }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "epoch-import-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "epoch_capabilities_index"));
  fs.writeFileSync(path.join(dir, "epoch_capabilities_index", "eci_scores.csv"), files.eci);
  fs.writeFileSync(path.join(dir, "epoch_capabilities_index", "edi_scores.csv"), files.edi);
  fs.writeFileSync(path.join(dir, "epoch_capabilities_index", "processed_data_for_eci.csv"), files.processed);
  return dir;
}

describe("the Epoch import", () => {
  it("reads quoted CSV fields holding commas, quotes and line breaks", () => {
    const dir = epochDir({ eci: "", edi: "", processed: "" });
    const file = path.join(dir, "quoted.csv");
    fs.writeFileSync(file, 'a,b\n"one, two","say ""hi""\nthere"\n3,4\n');
    expect(readCsv(file)).toEqual([
      { a: "one, two", b: 'say "hi"\nthere' },
      { a: "3", b: "4" },
    ]);
  });

  it("grades a capability on one fixed scale: 130 is 0, each 4 more a point, held between 0 and 10", () => {
    expect([100, 130, 150, 151.9, 166.6, 170, 190].map(gradeOfCapability)).toEqual([0, 0, 5, 5, 9, 10, 10]);
  });

  it("grades overall from the ECI, and each category from the mean capability its usable benchmarks imply", () => {
    const dir = epochDir({
      eci: "Model,eci\nFixture Big,158\nFixture Unmapped,150\n",
      edi: [
        "benchmark_name,edi,estimated_slope_scaled",
        "GPQA diamond,150,0.1",
        "OTIS Mock AIME 2024-2025,160,0.1",
        "Terminal Bench,146,0.2",
        "APEX-Agents,150,0.1",
      ].join("\n"),
      processed: [
        "Model,benchmark,performance",
        // A result of 0.5 implies exactly the benchmark's difficulty; the best of a model's settings counts.
        "Fixture Big,GPQA diamond,0.5",
        "Fixture Big,GPQA diamond,0.2",
        "Fixture Big,OTIS Mock AIME 2024-2025,0.5",
        "Fixture Big,Terminal Bench,0.5",
        // A benchmark whose results may not be reused is never read, whatever Epoch holds.
        "Fixture Big,APEX-Agents,0.99",
        "Fixture Small,GPQA diamond,0.5",
      ].join("\n"),
    });
    const grades = epochFamilyGrades(dir, { "fixture-big": "Fixture Big", "fixture-small": "Fixture Small" });
    // Reasoning: the mean of 150 and 160 is 155, grade 6; Terminal-Bench grades coding and agent: 146, grade 4.
    expect(grades.get("fixture-big")).toEqual({
      grades: { overall: 7, reasoning: 6, coding: 4, agent: 4 },
      results: { overall: 1, reasoning: 2, coding: 1, agent: 1 },
    });
    expect(grades.get("fixture-small")).toEqual({ grades: { reasoning: 5 }, results: { reasoning: 1 } });
  });

  it("keeps a maker-reported grade Epoch lacks, and switches one Epoch now has", () => {
    const entry = {
      name: "Fixture",
      grades: { overall: 6, coding: 8, agent: 7 },
      evidence: { overall: "maker-reported", coding: "maker-reported", agent: "maker-reported" },
    };
    expect(mergeFamily(entry, { grades: { overall: 5, reasoning: 6 } })).toEqual({
      grades: { overall: 5, reasoning: 6, coding: 8, agent: 7 },
      evidence: { overall: "independent", reasoning: "independent", coding: "maker-reported", agent: "maker-reported" },
      switched: ["overall"],
    });
    expect(mergeFamily({ name: "Fixture" }, { grades: { overall: 5 } })).toEqual({
      grades: { overall: 5 },
      evidence: "independent",
      switched: [],
    });
  });

  it("writes grades and evidence into the index in place, keeping every comment, and is idempotent", () => {
    const text = [
      "// The index.",
      "{",
      '  "providers": ["fixture"],',
      '  "rankingSources": [',
      "    {",
      '      "name": "Epoch AI",',
      '      "credit": "Epoch AI",',
      '      "readAt": "2026-01-01",',
      "    },",
      "  ],",
      '  "families": {',
      "    // A comment that must stay.",
      '    "fixture-a": {',
      '      "name": "Fixture A",',
      '      "reference": "fixture/a",',
      "    },",
      '    "fixture-b": {',
      '      "name": "Fixture B",',
      '      "grades": { "overall": 1 },',
      '      "evidence": "maker-reported",',
      "    },",
      "  },",
      "}",
      "",
    ].join("\n");
    const families = new Map<string, { grades: Record<string, number>; evidence: string | Record<string, string> }>([
      ["fixture-a", { grades: { overall: 7, coding: 5 }, evidence: "independent" }],
      [
        "fixture-b",
        { grades: { overall: 4, agent: 6 }, evidence: { overall: "independent", agent: "maker-reported" } },
      ],
    ]);
    const once = writeFamilies(text, families, "2026-09-25");
    expect(once).toContain("// A comment that must stay.");
    expect(parseJsonc(once)).toMatchObject({
      rankingSources: [{ name: "Epoch AI", readAt: "2026-09-25" }],
      families: {
        "fixture-a": {
          name: "Fixture A",
          grades: { overall: 7, coding: 5 },
          evidence: "independent",
          reference: "fixture/a",
        },
        "fixture-b": {
          grades: { overall: 4, agent: 6 },
          evidence: { overall: "independent", agent: "maker-reported" },
        },
      },
    });
    expect(writeFamilies(once, families, "2026-09-25")).toBe(once);
  });
});
