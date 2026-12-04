import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LIMITS,
  countRenderedNodes,
  readChart,
  validateCardStructure,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { multiBarChartLines } from "../channels/project-bars-multi.js";
import { fillRecipe, sampleKeysLine } from "./fill.js";
import {
  RECIPE_HINT_MAX_CHARS,
  RECIPE_LINE_MAX_CHARS,
  loadRecipeFile,
  resolveBundledRecipesDir,
} from "./index.js";

describe("bar chart recipes: grouped-bars.json and stacked-bars.json (T-1204 S3)", () => {
  const recipesDir = resolveBundledRecipesDir();
  const groupedPath = path.join(recipesDir, "grouped-bars.json");
  const stackedPath = path.join(recipesDir, "stacked-bars.json");

  it("loads grouped-bars.json with Quill wording, validates canon structure, and fills cleanly", () => {
    const recipe = loadRecipeFile(groupedPath);
    expect(recipe.name).toBe("grouped-bars");
    expect(recipe.hint).toBe("2 to 4 series by category");
    expect(recipe.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(recipe.when).toBe(
      "Comparing 2 to 4 series side by side across categories (revenue by region, spend by team, quarters by channel). One series, bar-chart; 100% share breakdowns, stacked-bars; a trend over time, line-chart.",
    );
    expect(recipe.when.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.startsWith(`Fill: data shaped like the sample (${sampleKeysLine(recipe.data)})`)).toBe(true);

    // Canon structure + node cap with sample data
    const checked = validateCardStructure({ components: recipe.components, data: recipe.data });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    if (checked.ok) {
      expect(countRenderedNodes(checked.card, recipe.data ?? {})).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
    }

    // fillRecipe with sample data
    const filledSample = fillRecipe(recipe, { data: recipe.data });
    expect(filledSample.ok ? [] : filledSample.errors).toEqual([]);

    // fillRecipe with custom data: 2 series, null gap, negative value, omitted optional fields
    const filledCustom = fillRecipe(recipe, {
      title: "Regional delta",
      data: {
        series: ["EMEA", "APAC"],
        points: [
          { label: "H1", values: [24, -6] },
          { label: "H2", values: [31, null] },
        ],
      },
    });
    expect(filledCustom.ok ? [] : filledCustom.errors).toEqual([]);

    // Refuses > 8 categories and mismatched values length
    const nineCategories = Array.from({ length: 9 }, (_, i) => ({ label: `C${i + 1}`, values: [1, 2] }));
    expect(fillRecipe(recipe, { data: { series: ["A", "B"], points: nineCategories } }).ok).toBe(false);
    expect(
      fillRecipe(recipe, { data: { series: ["A", "B"], points: [{ label: "Q1", values: [1, 2, 3] }] } }).ok,
    ).toBe(false);

    // Projects cleanly with multiBarChartLines
    const sampleData = recipe.data as {
      series: string[];
      points: Array<{ label: string; values: number[] }>;
      unit: string;
      highlight: string;
      caption: string;
    };
    const reading = readChart({
      kind: "groupedBar",
      series: sampleData.series,
      points: sampleData.points,
      highlight: sampleData.highlight,
    });
    expect(multiBarChartLines(reading, sampleData.unit, sampleData.highlight, sampleData.caption)).toEqual([
      "Q1: Direct £42, Partner £28, Self-serve £19",
      "Q2: Direct £48, Partner £31, Self-serve £24",
      "**Q3: Direct £61, Partner £36, Self-serve £33**",
      "Q4: Direct £54, Partner £39, Self-serve £29",
      "Finance close, FY2026 (figures in thousands)",
    ]);
  });

  it("loads stacked-bars.json with Quill wording, validates canon structure, and fills cleanly", () => {
    const recipe = loadRecipeFile(stackedPath);
    expect(recipe.name).toBe("stacked-bars");
    expect(recipe.hint).toBe("100% share split by category");
    expect(recipe.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(recipe.when).toBe(
      "100% stacked proportion bars across categories (2 to 5 non-negative series: channel share, budget split, vote share). Side-by-side totals or negative values, grouped-bars; one series, bar-chart.",
    );
    expect(recipe.when.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.startsWith(`Fill: data shaped like the sample (${sampleKeysLine(recipe.data)})`)).toBe(true);

    // Canon structure + node cap with sample data
    const checked = validateCardStructure({ components: recipe.components, data: recipe.data });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    if (checked.ok) {
      expect(countRenderedNodes(checked.card, recipe.data ?? {})).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
    }

    // fillRecipe with sample data
    const filledSample = fillRecipe(recipe, { data: recipe.data });
    expect(filledSample.ok ? [] : filledSample.errors).toEqual([]);

    // fillRecipe with 5 series, zero shares, unit: "%", omitted optional fields
    const filledCustom = fillRecipe(recipe, {
      title: "Vote share",
      data: {
        series: ["A", "B", "C", "D", "E"],
        points: [
          { label: "North", values: [40, 30, 20, 10, 0] },
          { label: "South", values: [35, 35, 15, 10, 5] },
        ],
        unit: "%",
      },
    });
    expect(filledCustom.ok ? [] : filledCustom.errors).toEqual([]);

    // Refuses negative value, all-zero row, null value, and > 12 categories
    expect(
      fillRecipe(recipe, { data: { series: ["A", "B"], points: [{ label: "X", values: [10, -2] }] } }).ok,
    ).toBe(false);
    expect(
      fillRecipe(recipe, { data: { series: ["A", "B"], points: [{ label: "X", values: [0, 0] }] } }).ok,
    ).toBe(false);
    expect(
      fillRecipe(recipe, { data: { series: ["A", "B"], points: [{ label: "X", values: [10, null] }] } }).ok,
    ).toBe(false);
    const thirteenCategories = Array.from({ length: 13 }, (_, i) => ({ label: `C${i + 1}`, values: [1, 1] }));
    expect(fillRecipe(recipe, { data: { series: ["A", "B"], points: thirteenCategories } }).ok).toBe(false);

    // Projects cleanly with multiBarChartLines
    const sampleData = recipe.data as {
      series: string[];
      points: Array<{ label: string; values: number[] }>;
      unit: string;
      highlight: string;
      caption: string;
    };
    const reading = readChart({
      kind: "stackedBar",
      series: sampleData.series,
      points: sampleData.points,
      highlight: sampleData.highlight,
    });
    expect(multiBarChartLines(reading, sampleData.unit, sampleData.highlight, sampleData.caption)).toEqual([
      "Q1: Web 44%, Telegram 28%, Email 19%, Voice 9% (720 tickets)",
      "Q2: Web 41%, Telegram 33%, Email 17%, Voice 9% (810 tickets)",
      "**Q3: Web 37%, Telegram 39%, Email 15%, Voice 9% (890 tickets)**",
      "Q4: Web 35%, Telegram 42%, Email 14%, Voice 9% (820 tickets)",
      "Support queue export, 2026 (normalised to 100% per quarter)",
    ]);
  });
});
