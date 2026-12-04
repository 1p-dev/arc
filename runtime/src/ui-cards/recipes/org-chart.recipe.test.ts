import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkBoundLists,
  countRenderedNodes,
  LIMITS,
  orgChartInData,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { orgChartLines } from "../channels/project-org-chart.js";
import { fillRecipe } from "./fill.js";
import { loadRecipeFile, RECIPE_HINT_MAX_CHARS, RECIPE_LINE_MAX_CHARS, recipeProblems } from "./index.js";

const RECIPE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../assets/ui-cards/recipes/org-chart.json",
);

describe("org-chart recipe (T-1204 Slice S1)", () => {
  const recipe = loadRecipeFile(RECIPE_PATH);

  it("loads cleanly with Quill's approved wording and passes recipeProblems", () => {
    expect(recipeProblems(recipe, "org-chart")).toEqual([]);
    expect(recipe.name).toBe("org-chart");
    expect(recipe.hint).toBe("hierarchy: reporting, teams, ownership");
    expect(recipe.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(recipe.when.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.startsWith("Fill: data shaped like the sample (")).toBe(true);
  });

  it("validates against canon structure, data model and rendered-node caps with its sample data", () => {
    const data = recipe.data ?? {};
    expect(validateDataModel(data)).toEqual({ ok: true });
    expect(validateCardStructure({ components: recipe.components })).toMatchObject({ ok: true });
    expect(checkBoundLists({ components: recipe.components }, data)).toEqual({ ok: true });
    expect(orgChartInData({ components: recipe.components }, data)).toEqual({ ok: true });
    expect(countRenderedNodes({ components: recipe.components }, data)).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
  });

  it("fills cleanly for the sample, a 1-to-4 fan-out, and a 4-level tree with tone opt-out", () => {
    const sampleFill = fillRecipe(recipe, { recipe: "org-chart", data: recipe.data });
    expect(sampleFill.ok).toBe(true);

    const fanoutFill = fillRecipe(recipe, {
      recipe: "org-chart",
      title: "Group entities",
      data: {
        org: {
          title: "Northstar Holdings",
          subtitle: "Parent entity",
          badge: "Holding",
          tone: "neutral",
          children: [
            { title: "Cloud", note: "100% owned" },
            { title: "Pay", note: "100% owned" },
            { title: "Labs", note: "100% owned" },
            { title: "Ventures", note: "60% stake" },
          ],
        },
      },
    });
    expect(fanoutFill.ok).toBe(true);
    if (fanoutFill.ok) {
      expect(validateCardStructure({ components: fanoutFill.show.components })).toMatchObject({ ok: true });
      expect(checkBoundLists({ components: fanoutFill.show.components }, fanoutFill.show.data)).toEqual({ ok: true });
      expect(orgChartInData({ components: fanoutFill.show.components }, fanoutFill.show.data)).toEqual({ ok: true });
    }

    const fourLevels = {
      org: {
        title: "L1",
        children: [{ title: "L2", children: [{ title: "L3", children: [{ title: "L4" }] }] }],
      },
    };
    const deepFill = fillRecipe(recipe, { recipe: "org-chart", data: fourLevels });
    expect(deepFill.ok).toBe(true);
    if (deepFill.ok) {
      expect(validateCardStructure({ components: deepFill.show.components })).toMatchObject({ ok: true });
      expect(checkBoundLists({ components: deepFill.show.components }, deepFill.show.data)).toEqual({ ok: true });
      expect(orgChartInData({ components: deepFill.show.components }, deepFill.show.data)).toEqual({ ok: true });
    }
  });

  it("projects the sample recipe cleanly through orgChartLines", () => {
    const orgComponent = recipe.components.find((c) => c.component === "OrgChart");
    expect(orgComponent).toBeDefined();
    if (!orgComponent) {
      throw new Error("expected OrgChart component in org-chart recipe");
    }
    const lines = orgChartLines(orgComponent, recipe.data ?? {});
    expect(lines[0]).toBe("**Elena Vance** (24) — VP Engineering");
    expect(lines.at(-1)).toBe("Direct reporting lines effective January 2027.");
    expect(lines.some((line) => line.includes("├─ Runtime — 4 engineers · Gateway & tools"))).toBe(true);
  });
});
