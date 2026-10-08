import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  ID_PATTERN,
  LIMITS,
  countRenderedNodes,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { createCardBuilder } from "../build.js";
import { projectCard } from "../channels/projection.js";
import { easyCatalogueSchema } from "../catalogue-schema.js";
import { collectDeclaredActions } from "../spec-fields.js";
import { RETIRED_CARD_KEY } from "../types.js";
import {
  PICK_ACTION,
  RECIPE_LINE_MAX_CHARS,
  RecipeLoadError,
  getRecipe,
  listRecipes,
  loadRecipeDir,
  recipeNames,
  recipeUse,
  recipeUses,
  resetRecipes,
  resolveBundledRecipesDir,
} from "./index.js";

/**
 * The a2ui recipes (DECISIONS 60): every recipe under assets/ui-cards/recipes
 * is a finished card. Each passes the canon validator with its sample data,
 * stays under the rendered-node cap, and builds through `ui_show`'s own build
 * (the boot's validator, data model rules, limits and A2UI schemas) into a
 * record with nothing behind it but its components, waiting exactly when it has final
 * actions. The ids read as an example an agent adapts.
 */

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: easyCatalogueSchema(serverToClient) },
});

/** The first set: the approved, demo-matched shapes (ruling 60) and the accommodation card (ruling 58). */
const FIRST_SET = [
  "accommodation",
  "compare",
  "confirm",
  "cooking",
  "deck",
  "detail",
  "flights",
  "form",
  "gallery",
  "menu",
  "options",
  "places",
  "plan-review",
  "question",
  "results",
  "schedule",
  "stats",
  "status",
  "stays",
  "steps",
];

/** The recipes a channel cannot answer with buttons: a form (its fields and secrets are the web card's), a checklist to tick, ideas to keep. */
const SHOWN_AS_LINK = new Set(["form", "plan-review", "steps"]);

/** Id prefixes the retired expanders used internally (DECISIONS 60), which an example to adapt should not carry. */
const EXPANDER_PREFIXES = /^((choice|deck)-|(head|row|field|week|stay)-\d)/;

afterEach(() => resetRecipes());

describe("the recipe set", () => {
  it("is the first set, in name order, read from the bundled assets", () => {
    expect(resolveBundledRecipesDir().endsWith(path.join("assets", "ui-cards", "recipes"))).toBe(true);
    expect(recipeNames()).toEqual(FIRST_SET);
  });

  for (const recipe of listRecipes()) {
    describe(recipe.name, () => {
      it("says when it fits and what to vary in one line each", () => {
        for (const line of [recipe.when, recipe.vary]) {
          expect(line).not.toMatch(/[\r\n]/);
          expect(line.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
          expect(line).not.toMatch(new RegExp(RETIRED_CARD_KEY, "i"));
        }
        expect(recipe.title.length).toBeLessThanOrEqual(LIMITS.maxLabelChars);
      });

      it("passes the canon validator with its data and stays under the node cap", () => {
        const checked = validateCardStructure({ components: recipe.components, ...(recipe.data ? { data: recipe.data } : {}) });
        expect(checked.ok ? [] : checked.errors).toEqual([]);
        if (checked.ok) {
          expect(countRenderedNodes(checked.card, recipe.data ?? {})).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
        }
      });

      it("builds through ui_show's own build into a card that is its components alone", () => {
        const built = builder.build(
          {
            title: recipe.title,
            ...(recipe.summary ? { summary: recipe.summary } : {}),
            components: recipe.components,
            ...(recipe.data ? { data: recipe.data } : {}),
            ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
          },
          { sessionKey: "agent:main:main" },
          { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
        );
        expect(built.ok ? [] : built.errors).toEqual([]);
        if (!built.ok) {
          return;
        }
        expect(built.record).not.toHaveProperty("recipe");
        expect(built.record.title).toBe(recipe.title);
        expect(built.record.finalActions).toEqual(recipe.finalActions ?? []);
        expect(built.record.wait).toBe((recipe.finalActions ?? []).length > 0);
        const declared = collectDeclaredActions(built.record.spec);
        for (const action of recipe.finalActions ?? []) {
          expect(declared.has(action), action).toBe(true);
        }
      });

      it("reads as an example: short ids with no expander-internal prefixes, components top down from the root", () => {
        expect(recipe.components[0]?.id).toBe("root");
        const ids = recipe.components.map((component) => component.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) {
          expect(id, id).toMatch(ID_PATTERN);
          expect(id.length, id).toBeLessThanOrEqual(24);
          expect(id, id).not.toMatch(EXPANDER_PREFIXES);
        }
      });

      it("reads on a channel such as Telegram: its head once, then its words; a card that waits answers there, a form links to Easy", () => {
        const built = builder.build(
          { title: recipe.title, ...(recipe.summary ? { summary: recipe.summary } : {}), components: recipe.components, ...(recipe.data ? { data: recipe.data } : {}), ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}) },
          { sessionKey: "agent:main:main" },
          { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
        );
        if (!built.ok) {
          throw new Error(JSON.stringify(built.errors));
        }
        const projection = projectCard(built.record);
        const lines = projection.text.split("\n");
        expect(lines[0]).toBe(`**${recipe.title}**`);
        expect(lines.filter((line) => line === `**${recipe.title}**` || line === recipe.title)).toHaveLength(1);
        // What the card shows reaches the channel: words under the head, or the choices as buttons.
        expect(lines.length > 2 || (projection.kind === "buttons" && projection.buttons.length > 1)).toBe(true);
        const expected = !recipe.finalActions ? "display" : SHOWN_AS_LINK.has(recipe.name) ? "link" : "buttons";
        expect(projection.kind).toBe(expected);
      });

      it("never seeds the vault in its data", () => {
        expect(Object.keys(recipe.data ?? {})).not.toContain("__vault");
      });
    });
  }
});

describe("what each recipe is for", () => {
  it("is read from its own final actions: a pick, a card to read, or one that asks", () => {
    // The nano groups the names by this (lane cards-teach-4), so a recipe whose answer changes moves group with it.
    const byUse = (use: string) => recipeUses().filter((recipe) => recipe.use === use).map((recipe) => recipe.name);
    expect(byUse("pick")).toEqual(["compare", "detail", "flights", "options", "places", "question", "stays"]);
    expect(byUse("read")).toEqual(["accommodation", "cooking", "deck", "gallery", "menu", "results", "stats", "status"]);
    expect(byUse("ask")).toEqual(["confirm", "form", "plan-review", "schedule", "steps"]);
    for (const recipe of listRecipes()) {
      expect(recipeUse(recipe), recipe.name).toBe(!recipe.finalActions ? "read" : recipe.finalActions.includes(PICK_ACTION) ? "pick" : "ask");
    }
  });

  it("points on in the when line that is read first: stays to read go to accommodation, many things to results", () => {
    // On mai at 478cef247 the hotel asks fetched stays for unpriced hotels and the Gozo ask stays and places for ten.
    expect(getRecipe("stays")?.when).toMatch(/Two to four .*To read rather than book, accommodation; for many, results\.$/);
    expect(getRecipe("accommodation")?.when).toMatch(/^A few stays .*For many, results\.$/);
    expect(getRecipe("results")?.when).toMatch(/^Many things to scan or read \(web results, sources, ten hotels, a shop's products\), as rows/);
  });
});

describe("finding a recipe", () => {
  it("returns a copy by name, so a caller's change never reaches the set", () => {
    const first = getRecipe("question");
    expect(first?.name).toBe("question");
    first!.components.length = 0;
    expect(getRecipe("question")?.components.length).toBeGreaterThan(0);
    expect(getRecipe(" question ")?.name).toBe("question");
  });

  it("knows nothing by a path, a file name or a name that is not in the set", () => {
    for (const name of ["../recipes/question", "question.json", "/etc/passwd", "..", "", "QUESTION", "__proto__", "constructor"]) {
      expect(getRecipe(name), name).toBeUndefined();
    }
    expect(getRecipe(undefined as unknown as string)).toBeUndefined();
  });
});

describe("loading a recipe directory", () => {
  const dirs: string[] = [];
  const scratch = (files: Record<string, unknown>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipes-"));
    dirs.push(dir);
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
    }
    return dir;
  };
  const good = {
    name: "hello",
    when: "A greeting.",
    vary: "The words.",
    title: "Hello",
    components: [{ id: "root", component: "Text", text: "Hi" }],
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads regular .json files in name order and skips links and anything else", () => {
    const dir = scratch({ "hello.json": good, "notes.txt": "x", "b.json": { ...good, name: "b" } });
    const outside = scratch({ "secret.json": { ...good, name: "secret" } });
    fs.symlinkSync(path.join(outside, "secret.json"), path.join(dir, "secret.json"));
    expect([...loadRecipeDir(dir).keys()]).toEqual(["b", "hello"]);
  });

  it("is empty for a directory that does not exist", () => {
    expect(loadRecipeDir(path.join(os.tmpdir(), "no-such-recipes-dir")).size).toBe(0);
  });

  it("refuses a bad file by name, saying what is wrong", () => {
    const cases: Array<[unknown, RegExp]> = [
      ["{not json", /not readable JSON/],
      [{ ...good, name: "other" }, /\/name: must equal the file name "hello"/],
      [{ ...good, when: "two\nlines" }, /\/when: must be one line/],
      [{ ...good, vary: "x".repeat(RECIPE_LINE_MAX_CHARS + 1) }, /\/vary: must be one line/],
      [{ ...good, spec: { components: [] } }, /\/spec: not a recipe field/],
      [{ ...good, components: [{ id: "a", component: "Text", text: "Hi" }] }, /exactly one component has id root/],
      [{ ...good, data: [] }, /\/data: must be an object/],
      [{ ...good, finalActions: [] }, /\/finalActions: must be a list/],
    ];
    for (const [body, message] of cases) {
      const dir = scratch({ "hello.json": body });
      expect(() => loadRecipeDir(dir), String(message)).toThrow(RecipeLoadError);
      expect(() => loadRecipeDir(dir), String(message)).toThrow(message);
      expect(() => loadRecipeDir(dir)).toThrow(/hello\.json/);
    }
  });
});
