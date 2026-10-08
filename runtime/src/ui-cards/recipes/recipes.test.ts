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
  type RecipeComponent,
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

/**
 * The set: the first twenty, the approved, demo-matched shapes (ruling 60) and the accommodation card (ruling 58),
 * then products (lane cards-products, after chat 0e3ee21c's desktops).
 */
const RECIPE_SET = [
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
  "products",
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
  it("is the set, in name order, read from the bundled assets", () => {
    expect(resolveBundledRecipesDir().endsWith(path.join("assets", "ui-cards", "recipes"))).toBe(true);
    expect(recipeNames()).toEqual(RECIPE_SET);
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
    expect(byUse("read")).toEqual(["accommodation", "cooking", "deck", "gallery", "menu", "products", "results", "stats", "status"]);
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

  it("points to products from the recipes an agent reached for instead, and products back to compare for specs side by side", () => {
    // Chat 0e3ee21c on mai: asked for top-spec desktops, the agent fetched compare and options, used neither, and
    // composed a bare Column of [Image, Text, Text] blocks: no card surfaces, facts, price, rating, badge or link.
    expect(getRecipe("compare")?.when).toMatch(/ For products to read with pictures and facts, products\.$/);
    expect(getRecipe("options")?.when).toMatch(/ For products to read with pictures and facts, products\.$/);
    expect(getRecipe("results")?.when).toMatch(/ For a few products with their facts, products\.$/);
    expect(getRecipe("detail")?.when).toMatch(/ For several products to read, products\.$/);
    const products = getRecipe("products");
    expect(products?.when).toMatch(/^Products, gadgets, appliances or anything bought from a shop, to read: /);
    expect(products?.when).toMatch(/ Specs side by side, compare\.$/);
    // What to drop when a value is unknown, and never a stand-in for it.
    expect(products?.vary).toMatch(/Leave out what you do not know \(a rating, a pill, a fact, a note\), never a placeholder\.$/);
  });
});

describe("a link to each item's own site (ruling 62)", () => {
  /** The pickers that show things with a site, the list their row template draws, and the Link's words. */
  const PICKERS = [
    { name: "flights", list: "flights", label: "View fare" },
    { name: "stays", list: "stays", label: "See the hotel" },
    { name: "places", list: "rows", label: "See the restaurant" },
  ];
  const byId = (name: string) => new Map((getRecipe(name)?.components ?? []).map((component) => [component.id, component]));
  /** A component and everything under it, by id. */
  const subtree = (components: Map<string, RecipeComponent>, id: string): RecipeComponent[] => {
    const component = components.get(id);
    if (!component) {
      return [];
    }
    const children = Array.isArray(component.children) ? (component.children as string[]) : [];
    const child = typeof component.child === "string" ? [component.child] : [];
    return [component, ...[...children, ...child].flatMap((childId) => subtree(components, childId))];
  };

  for (const { name, list, label } of PICKERS) {
    it(`${name}: a Link per item inside the pick's row template, bound to the item's https address, the pick unchanged`, () => {
      const recipe = getRecipe(name);
      const components = byId(name);
      const pick = [...components.values()].find((component) => component.component === "ChoiceCards");
      const rows = pick?.children as { componentId: string; path: string };
      expect(rows.path).toBe(`/${list}`);
      const links = subtree(components, rows.componentId).filter((component) => component.component === "Link");
      expect(links).toEqual([expect.objectContaining({ href: { path: "href" }, label, icon: "external-link" })]);
      // The link is a component of the row, never the option's action: the pick still answers with its choose event.
      expect(pick?.action).toEqual({ event: { name: PICK_ACTION } });
      expect((pick?.options as Array<Record<string, unknown>>).every((option) => !("href" in option))).toBe(true);
      const items = (recipe?.data?.[list] ?? []) as Array<{ href?: unknown }>;
      expect(items.length).toBeGreaterThan(1);
      for (const item of items) {
        expect(item.href).toMatch(/^https:\/\/[^/]+\.[a-z]+\//);
        expect(item.href).not.toMatch(/example\.(com|org)/);
      }
      expect(recipe?.vary).toMatch(/link.*kept per/);
    });
  }

  it("compare: each product's column carries its own page under its name", () => {
    const components = byId("compare");
    const head = components.get("table-head")?.children as string[];
    const columns = head.filter((id) => (components.get(id)?.children as string[]).length > 0);
    expect(columns).toHaveLength(3);
    for (const id of columns) {
      const parts = (components.get(id)?.children as string[]).map((child) => components.get(child));
      expect(parts.map((part) => part?.component)).toEqual(["Image", "Text", "Link"]);
      expect(parts[2]).toMatchObject({ icon: "external-link", href: expect.stringMatching(/^https:\/\//) });
    }
    expect(getRecipe("compare")?.vary).toMatch(/link.*kept per column/);
  });

  it("menu: the venue's own menu page under the sections", () => {
    const components = byId("menu");
    const last = (components.get("root")?.children as string[]).at(-1) as string;
    expect(components.get(last)).toMatchObject({ component: "Link", icon: "external-link", href: expect.stringMatching(/^https:\/\//) });
    expect(getRecipe("menu")?.vary).toMatch(/link.*kept/);
  });

  it("is not drawn where nothing has a site of its own: a question, options, steps, ideas to review", () => {
    for (const name of ["question", "options", "steps", "plan-review"]) {
      expect(getRecipe(name)?.components.some((component) => component.component === "Link"), name).toBe(false);
    }
  });
});

describe("the products recipe", () => {
  // Lane cards-products: one Card per product, two-up in a Grid on a desktop and stacked on a phone (the Grid rules
  // of lanes layout-3 and responsive), each the picture whole in its box, the name, the price line, a rating and a
  // pill where there is one, the deciding facts in two columns, one line and the link to the maker (ruling 62).
  const recipe = getRecipe("products") as NonNullable<ReturnType<typeof getRecipe>>;
  const byId = new Map(recipe.components.map((component) => [component.id, component]));
  const at = (id: unknown) => byId.get(id as string) as RecipeComponent;
  const grid = recipe.components.find((component) => component.component === "Grid") as RecipeComponent;
  const cards = (grid.children as string[]).map(at);
  const partsOf = (card: RecipeComponent) => (at(card.child).children as string[]).map(at);
  const build = () => {
    const built = builder.build(
      { title: recipe.title, ...(recipe.summary ? { summary: recipe.summary } : {}), components: recipe.components },
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    return built.record;
  };

  it("is a Card per product in a two-column Grid under the root, every value literal, so one product drops a part alone", () => {
    expect(at("root").children).toEqual([grid.id]);
    expect(grid.columns).toBe(2);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    expect(cards.length).toBeLessThanOrEqual(6);
    expect(cards.every((card) => card.component === "Card" && at(card.child).component === "Column")).toBe(true);
    expect(recipe.data).toBeUndefined();
    expect(recipe.finalActions).toBeUndefined();
    // Real makers' pictures and pages, never a stand-in host.
    expect(JSON.stringify(recipe.components)).not.toMatch(/example\.(com|org|net)/);
  });

  for (const index of [0, 1, 2]) {
    it(`product ${index + 1} opens with its picture whole in a fixed box and closes on the maker's link`, () => {
      const parts = partsOf(cards[index]);
      const [image, name, priceLine] = parts;
      // A header always covers its box (Image.tsx), which would crop a product shot on white; a feature picture keeps its fit.
      expect(image).toMatchObject({ component: "Image", variant: "largeFeature", fit: "contain" });
      expect(image.url).toMatch(/^https:\/\//);
      expect(String(image.description).length).toBeGreaterThan(0);
      expect(name).toMatchObject({ component: "Text", variant: "h2" });
      // The demo's price line: the amount, then its note, on one Row.
      expect(priceLine.component).toBe("Row");
      const [amount, note, ...rest] = (priceLine.children as string[]).map(at);
      expect(rest).toEqual([]);
      expect(amount).toMatchObject({ component: "Text", variant: "h2" });
      expect(amount.text).toMatch(/^£\d[\d,]*(\.\d\d)?$/);
      expect(note).toMatchObject({ component: "Text", variant: "caption" });
      const facts = parts.filter((part) => part.component === "FactList");
      expect(facts).toHaveLength(1);
      expect(facts[0].columns).toBe(2);
      const list = facts[0].facts as Array<{ label: string; value: string }>;
      expect(list.length).toBeGreaterThanOrEqual(4);
      expect(list.length).toBeLessThanOrEqual(6);
      const line = parts.at(-2);
      expect(line).toMatchObject({ component: "Text", variant: "body" });
      expect(String(line?.text)).not.toMatch(/[\r\n]/);
      const link = parts.at(-1);
      expect(link).toMatchObject({ component: "Link", icon: "external-link" });
      expect(link?.href).toMatch(/^https:\/\//);
      expect(String(link?.label).length).toBeGreaterThan(0);
    });
  }

  it("draws a rating and a pill only where the product has one: a toned pill for the standout, a rating as a number", () => {
    // The line under the price line: the rating, then the pill.
    const kinds = cards.map((card) => (partsOf(card)[3].children as string[]).map((id) => at(id).component));
    // One without a rating (Apple's store shows none), one without a pill: the recipe shows that each part is dropped alone.
    expect(kinds).toEqual([["Badge"], ["Rating", "Badge"], ["Rating"]]);
    for (const badge of recipe.components.filter((component) => component.component === "Badge")) {
      expect(["success", "info", "brand", "warning"]).toContain(badge.tone);
    }
    for (const rating of recipe.components.filter((component) => component.component === "Rating")) {
      expect(typeof rating.value).toBe("number");
    }
  });

  it("reads on a channel such as Telegram as each product's name, price, facts and link, in that order", () => {
    const projection = projectCard(build());
    expect(projection.kind).toBe("display");
    const lines = projection.text.split("\n");
    let from = 0;
    for (const card of cards) {
      const parts = partsOf(card);
      const name = `**${String(parts[1].text)}**`;
      const [amount, note] = (parts[2].children as string[]).map(at);
      const facts = (parts.find((part) => part.component === "FactList")?.facts ?? []) as Array<{ label: string; value: string }>;
      const link = parts.at(-1) as RecipeComponent;
      const expected = [
        name,
        `**${String(amount.text)}** · ${String(note.text)}`,
        ...facts.map((fact) => `${fact.label}: ${fact.value}`),
        `[${String(link.label)}](${String(link.href)})`,
      ];
      // Each line after the one before it, and the product's all before the next product's name.
      for (const line of expected) {
        const found = lines.indexOf(line, from);
        expect(found, line).toBeGreaterThanOrEqual(from);
        from = found + 1;
      }
    }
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
