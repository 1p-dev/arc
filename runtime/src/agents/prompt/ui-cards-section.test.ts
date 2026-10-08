// What an agent that holds `ui_show` is told about cards (planning/ui-cards
// DECISIONS 60): three lines and the names of the a2ui recipes, read from the
// bundled set, the same bytes on every turn. Real collaborators: the recipe
// set as it ships, and a scratch directory standing in for a broken one.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recipeNames, resetRecipes, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { RETIRED_CARD_KEY } from "../../ui-cards/types.js";
import { UI_SHOW_TOOL_NAME, UI_UPDATE_TOOL_NAME } from "../tools/ui-show.js";
import {
  buildUiCardsSection,
  holdsUiShow,
  renderRecipeList,
  UI_CARDS_LAYOUT_LINE,
  UI_CARDS_NANO,
  UI_CARDS_NANO_SANDBOXED,
  UI_SHOW_TOOL,
  UI_UPDATE_TOOL,
} from "./ui-cards-section.js";

const NANO = [
  "## Cards",
  "Show what you found as a card with `ui_show`: invent a nice UI for the person to see it, with every field you have and several pictures per item.",
  "Give the person a great visual experience, familiar but customised to the data: gather what a reader expects for this kind of thing (a car: pictures, price, year, mileage, the specs buyers compare), think about the layout (how many items, picture-heavy or not, tabs or not, how websites usually show it; big pictures usually go on their own line at the top of the information; think about the layout of text in compressed spaces carefully, never columns of text in a narrow card), then build that.",
  "When a recipe is close, start from it: `ui_show` with only `recipe` returns a finished card to adapt. When none is close, load the `ui-cards` skill and compose from A2UI components, just as quick. `ui_update` changes a shown card.",
].join("\n");

/** A sandboxed agent's two lines: no ui_update, no ui-cards skill, the recipes that ask. */
const NANO_SANDBOXED = [
  "## Cards",
  "Show choices, confirmations and forms as a card with `ui_show`, not as text.",
  "Start from a recipe: `ui_show` with only `recipe` returns a finished card to adapt; then show your own.",
].join("\n");

/** The names spelled out: the expectation must not move with the set. */
const RECIPES_LINE =
  "Recipes: accommodation, compare, confirm, cooking, deck, detail, flights, form, gallery, menu, options, places, plan-review, question, results, schedule, stats, status, stays, steps.";
const SANDBOX_LINE = "Recipes: confirm, form, options, question.";

const NO_TOOLS = { forceLoaded: [], hinted: [], discoverable: [] };
const HOLDS = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
const build = (overrides: Partial<Parameters<typeof buildUiCardsSection>[0]> = {}) =>
  buildUiCardsSection({ agentId: "assistant", sessionKey: "agent:assistant:aa:cards", sandboxed: false, tools: HOLDS, ...overrides });

afterEach(() => {
  resetRecipes();
  vi.restoreAllMocks();
});

describe("the nano layer", () => {
  it("is these bytes: a heading and three lines", () => {
    expect(UI_CARDS_NANO).toBe(NANO);
    expect(UI_CARDS_NANO.split("\n")).toHaveLength(4);
  });

  it("asks for the data and the layout to be thought through in one line, naming no shape of its own (DECISIONS 57)", () => {
    expect(UI_CARDS_NANO.split("\n")[2]).toBe(UI_CARDS_LAYOUT_LINE);
    expect(UI_CARDS_LAYOUT_LINE).toMatch(/gather what a reader expects.*think about the layout.*how many items.*picture-heavy.*tabs.*how websites usually show.*then build/);
    // The model knows how the web shows hotels or products; a named shape is what pushed ten hotels into tiles.
    expect(UI_CARDS_LAYOUT_LINE).not.toMatch(/\b(Grid|List|Row|Column|tiles?|two-up|thumbnails?|showcase|rows)\b/i);
  });

  it("keys on the tools' own names", () => {
    expect(UI_SHOW_TOOL).toBe(UI_SHOW_TOOL_NAME);
    expect(UI_UPDATE_TOOL).toBe(UI_UPDATE_TOOL_NAME);
  });

  it("starts from a recipe, loads the skill only when none is close, and never says the retired word", () => {
    expect(NANO.split("\n")[3]).toMatch(/When a recipe is close, start from it.*only `recipe`.*When none is close, load the `ui-cards` skill/);
    for (const text of [UI_CARDS_NANO, UI_CARDS_NANO_SANDBOXED]) {
      expect(text).not.toMatch(new RegExp(`${RETIRED_CARD_KEY}|user_prompt|quick list|dataShape|\\{`, "i"));
    }
    // A recipe when one is close, components otherwise, and nothing calls components the slow or second choice.
    expect(NANO).not.toMatch(/a lot to show|quick, simple ask|only when no recipe/);
  });

  it("is two other lines for a sandboxed agent: no ui_update, no ui-cards skill, no components", () => {
    expect(UI_CARDS_NANO_SANDBOXED).toBe(NANO_SANDBOXED);
    expect(UI_CARDS_NANO_SANDBOXED.split("\n")).toHaveLength(3);
    expect(UI_CARDS_NANO_SANDBOXED).not.toMatch(/ui_update|ui-cards|components/);
  });
});

describe("the recipe list", () => {
  it("names the recipes only, in the set's order, and nothing when there are none", () => {
    expect(renderRecipeList(recipeNames())).toBe(RECIPES_LINE);
    expect(renderRecipeList([])).toBe("");
  });

  it("is every recipe the set has: a recipe added to the set reaches the line", () => {
    expect(RECIPES_LINE.slice("Recipes: ".length, -1).split(", ")).toEqual(recipeNames());
  });
});

describe("who holds ui_show", () => {
  it("counts the tool in any tier the agent may call or load", () => {
    for (const tier of ["forceLoaded", "hinted", "discoverable"] as const) {
      expect(holdsUiShow({ ...NO_TOOLS, [tier]: [{ name: "ui_show" }] }), tier).toBe(true);
    }
    expect(holdsUiShow({ ...NO_TOOLS, hinted: [{ name: "ui_update" }] })).toBe(false);
  });
});

describe("buildUiCardsSection", () => {
  it("is the nano layer and the recipe names for an agent that holds ui_show, the same bytes every turn", async () => {
    const first = await build();
    expect(first).toBe(`${NANO}\n${RECIPES_LINE}`);
    expect(await build({ sessionKey: "agent:assistant:aa:other" })).toBe(first);
    expect(await build()).toBe(first);
  });

  it("stays inside the byte budget the names before recipes had: names only, about a kilobyte", async () => {
    const section = await build();
    expect(Buffer.byteLength(RECIPES_LINE)).toBeLessThan(260);
    expect(Buffer.byteLength(section)).toBeLessThan(1100);
  });

  it("gives a sandboxed agent its own two lines and the recipes that ask", async () => {
    expect(await build({ sandboxed: true })).toBe(`${NANO_SANDBOXED}\n${SANDBOX_LINE}`);
    expect(SANDBOX_LINE.slice("Recipes: ".length, -1).split(", ")).toEqual([...SANDBOX_RECIPES]);
  });

  it("is empty for an agent without ui_show, sandboxed or not", async () => {
    expect(await build({ tools: NO_TOOLS })).toBe("");
    expect(await build({ tools: NO_TOOLS, sandboxed: true })).toBe("");
  });

  it("is the nano layer alone when the recipes cannot be read, and says so", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-cards-section-"));
    try {
      fs.writeFileSync(path.join(dir, "broken.json"), "{not json");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      resetRecipes(dir);
      expect(await build()).toBe(NANO);
      expect(await build({ sandboxed: true })).toBe(NANO_SANDBOXED);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("broken.json"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
