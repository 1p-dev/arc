import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  countRenderedNodes,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { createCardBuilder } from "../build.js";
import { playerOneCatalogueSchema } from "../catalogue-schema.js";
import { flowLines } from "../channels/project-flow.js";
import { fillRecipe } from "./fill.js";
import { RECIPE_HINT_MAX_CHARS, RECIPE_LINE_MAX_CHARS, loadRecipeFile, resolveBundledRecipesDir } from "./index.js";

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
});

const TEST_IDENTITY = { uiId: "ui_flowdiagram00000001", at: "2026-12-04T00:00:00.000Z" };

describe("flow-diagram recipe", () => {
  const recipePath = path.join(resolveBundledRecipesDir(), "flow-diagram.json");

  it("loads with Quill's exact wording and passes canon validation and card build", () => {
    const recipe = loadRecipeFile(recipePath);
    expect(recipe.name).toBe("flow-diagram");
    expect(recipe.hint).toBe("steps with arrows: pipelines, workflows");
    expect(recipe.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(recipe.when.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.startsWith("Fill: data shaped like the sample (")).toBe(true);

    const validated = validateCardStructure({ components: recipe.components, data: recipe.data });
    expect(validated.ok).toBe(true);
    expect(validateDataModel(recipe.data).ok).toBe(true);
    expect(countRenderedNodes({ components: recipe.components }, recipe.data)).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);

    const built = builder.build(
      {
        title: recipe.title,
        summary: recipe.summary,
        components: recipe.components,
        data: recipe.data,
      },
      { sessionKey: "agent:main:main" },
      TEST_IDENTITY,
    );
    expect(built.ok).toBe(true);
  });

  it("fills cleanly with both full optional fields and minimal linear pipeline data", () => {
    const recipe = loadRecipeFile(recipePath);

    const fullFill = fillRecipe(recipe, { recipe: "flow-diagram", data: recipe.data });
    expect(fullFill.ok).toBe(true);

    const minimalFill = fillRecipe(recipe, {
      recipe: "flow-diagram",
      title: "Release pipeline",
      summary: "3 stages",
      data: {
        nodes: [
          { id: "lint", label: "Lint", status: "done" },
          { id: "build", label: "Build", status: "active" },
          { id: "ship", label: "Ship", status: "todo" },
        ],
        edges: [
          { from: "lint", to: "build", label: "Pass" },
          { from: "build", to: "ship" },
        ],
      },
    });
    expect(minimalFill.ok).toBe(true);
    if (minimalFill.ok) {
      const built = builder.build(minimalFill.show, { sessionKey: "agent:main:main" }, TEST_IDENTITY);
      expect(built.ok).toBe(true);
    }

    const badExtra = fillRecipe(recipe, {
      recipe: "flow-diagram",
      data: {
        nodes: [{ id: "a", label: "Only", extraKey: "nope" }],
        edges: [],
      },
    });
    expect(badExtra.ok).toBe(false);
  });

  it("projects the sample recipe cleanly through flowLines", () => {
    const recipe = loadRecipeFile(recipePath);
    const flowComp = recipe.components.find((c) => c.component === "Flow");
    expect(flowComp).toBeDefined();
    if (!flowComp) {
      throw new Error("expected Flow component in flow-diagram recipe");
    }
    const lines = flowLines(flowComp, (recipe.data ?? {}) as Record<string, unknown>, undefined);
    expect(lines[0]).toBe("✓ **Submit claim** · Receipt & category");
    expect(lines).toContain("  ↩ Resubmit: Submit claim");
    expect(lines.at(-1)).toBe("Standard operating expenses; travel claims use a separate cap.");
  });
});
