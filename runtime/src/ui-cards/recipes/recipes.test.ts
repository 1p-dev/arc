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
import { playerOneCatalogueSchema } from "../catalogue-schema.js";
import { projectCard } from "../channels/projection.js";
import { collectDeclaredActions } from "../spec-fields.js";
import { checkFillData, DETAILS_LABEL_KEY, fillRecipe, sampleKeysLine } from "./fill.js";
import {
  PICK_ACTION,
  RECIPE_LINE_MAX_CHARS,
  type RecipeComponent,
  RecipeLoadError,
  getRecipe,
  listRecipes,
  loadRecipeDir,
  RECIPE_HINT_MAX_CHARS,
  RECIPE_SHAPE_GROUPS,
  recipeHints,
  recipeNames,
  recipeProblems,
  recipesOfSkill,
  resetRecipes,
  resolveBundledRecipesDir,
  SANDBOX_RECIPES,
} from "./index.js";
import { RECIPE_RENAMES, RETIRED_RECIPES, retiredRecipe } from "./renames.js";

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
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
});

/**
 * The set: the first twenty, the approved, demo-matched shapes (ruling 60) and the accommodation card (ruling 58),
 * then products (lane cards-products, after chat 0e3ee21c's desktops), each named by the shape of its card since
 * DECISIONS 75 (lane cards-recipe-shapes), in name order; the fanned cards retired (DECISIONS 84, lane
 * cards-retire-fan); then the quiz skill's three (DECISIONS 88, lane cards-quiz), which the nano does not list; then
 * the Table's and the Chart's (lane cards-table-recipes, rulings 86 and 92), named by their shape from the start; then
 * the email draft, owned by the email-draft child skill under email-send, which the nano does not list either.
 */
const RECIPE_SET = [
  "bar-chart",
  "checklist",
  "email-draft",
  "fields",
  "figures",
  "flip-cards",
  "flow-diagram",
  "grouped-bars",
  "line-chart",
  "linked-rows",
  "method-card",
  "metric-tiles",
  "one-tap",
  "one-thing",
  "org-chart",
  "pick-and-reveal",
  "pick-one",
  "picture-tiles",
  "pictures",
  "plan-to-approve",
  "product-tiles",
  "progress",
  "route-rows",
  "rows-that-open",
  "score-review",
  "sections",
  "spec-table",
  "stacked-bars",
  "tabbed-detail",
  "table-rows",
  "time-slots",
  "timeline-bars",
  "yes-or-no",
];

/** The recipes a skill owns (DECISIONS 88): listed in its text, never in the nano's Recipes line. */
const SKILL_RECIPES: Readonly<Record<string, readonly string[]>> = {
  quiz: ["flip-cards", "pick-and-reveal", "score-review"],
  "email-draft": ["email-draft"],
};
const OWNED = new Set(Object.values(SKILL_RECIPES).flat());
/** What the nano lists: every recipe no skill owns. */
const NANO_SET = RECIPE_SET.filter((name) => !OWNED.has(name));
/** The recipes added after DECISIONS 75 renamed the set, so with no old name in `renames.json` (lane cards-table-recipes; T-1204). */
const BORN_SHAPED = new Set([
  "table-rows",
  "bar-chart",
  "line-chart",
  "org-chart",
  "flow-diagram",
  "grouped-bars",
  "stacked-bars",
  "timeline-bars",
  "metric-tiles",
]);

/** The recipes a channel cannot answer with buttons: a form (its fields and secrets are the web card's), a checklist to tick, ideas to keep. */
// time-slots' pick is a ChoiceCards a template draws per day, its options bound under the day: the projection reads a
// pick's options from the card's own data only, so the slots are the web card's (lane cards-recipe-fixes).
// flip-cards: the marks are taken on the web card only, so a deck to turn over is a link with its fronts (DECISIONS 88).
// email-draft: its fields are edited on the web card; a channel turn writes the draft in words instead.
const SHOWN_AS_LINK = new Set(["fields", "plan-to-approve", "checklist", "time-slots", "flip-cards", "email-draft"]);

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
          expect(line).not.toMatch(/template/i);
        }
        expect(recipe.title.length).toBeLessThanOrEqual(LIMITS.maxLabelChars);
      });

      it("passes the canon validator with its data and stays under the node cap", () => {
        const checked = validateCardStructure({
          components: recipe.components,
          ...(recipe.data ? { data: recipe.data } : {}),
        });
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

      it("reads on a channel such as Telegram: its head once, then its words; a card that waits answers there, a form links to Player One", () => {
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
  it("names the kinds it shows in a hint of a few words, one line under 50 characters (DECISIONS 75)", () => {
    expect(RECIPE_HINT_MAX_CHARS).toBe(49);
    for (const recipe of listRecipes()) {
      // Allow leading digits (e.g. "2 to 4...", "100%...") and acronyms/proper nouns ("KPIs", "Gantt") while still
      // forbidding leading/trailing whitespace, newlines, or trailing punctuation.
      expect(recipe.hint, recipe.name).toMatch(/^[a-zA-Z0-9][^\r\n]*[a-zA-Z0-9]$/);
      expect(recipe.hint.length, recipe.name).toBeLessThan(50);
      // A hint names what the card shows, never the recipes.
      expect(recipe.hint, recipe.name).not.toMatch(/recipe/i);
    }
    expect(recipeHints()).toEqual(
      listRecipes()
        .filter((recipe) => !recipe.skill)
        .map((recipe) => ({ name: recipe.name, hint: recipe.hint })),
    );
  });

  it("belongs to a skill when a skill teaches it: such a recipe is listed in that skill's text, never in the nano's line, and filled like any other (DECISIONS 88)", () => {
    expect(
      Object.fromEntries(
        Object.keys(SKILL_RECIPES).map((skill) => [skill, recipesOfSkill(skill).map((recipe) => recipe.name)]),
      ),
    ).toEqual(SKILL_RECIPES);
    expect(recipeHints().map((recipe) => recipe.name)).toEqual(NANO_SET);
    expect(recipesOfSkill("no-such-skill")).toEqual([]);
    for (const recipe of listRecipes().filter((each) => each.skill)) {
      // The skill it names is a bundled skill, searchable or a child under a router, so the recipe is reached by loading it.
      expect(
        ["skills", "skill-data"].some((dir) =>
          fs.existsSync(path.join(resolveBundledRecipesDir(), "..", "..", dir, recipe.skill as string, "SKILL.md")),
        ),
        recipe.name,
      ).toBe(true);
      // A sandboxed agent cannot load a skill, so it is never offered one of its recipes.
      expect(SANDBOX_RECIPES, recipe.name).not.toContain(recipe.name);
      // ui_show fetches and fills it as any other.
      expect(getRecipe(recipe.name)?.name).toBe(recipe.name);
    }
  });

  it("refuses a skill that is not a lower-case slug", () => {
    const good = {
      name: "hello",
      hint: "a greeting",
      when: "A greeting.",
      vary: "The words.",
      title: "Hello",
      components: [{ id: "root", component: "Text", text: "Hi" }],
    };
    expect(recipeProblems({ ...good, skill: "quiz" }, "hello")).toEqual([]);
    for (const skill of ["Quiz", "", "../quiz", "quiz/notes", 7, "x".repeat(65)]) {
      expect(recipeProblems({ ...good, skill }, "hello"), String(skill)).toEqual(["/skill: must be a lower-case slug"]);
    }
  });

  it("is never named question or deck: one is an old name of one-tap, the other retired", () => {
    for (const name of ["question", "deck"]) {
      expect(RECIPE_SET, name).not.toContain(name);
    }
  });

  it("is grouped by the shape of its data, every recipe no skill owns in one group and a skill's in none: a picture, facts and a page first, the asking ones last", () => {
    expect(RECIPE_SHAPE_GROUPS).toEqual([
      ["picture-tiles", "tabbed-detail", "rows-that-open", "product-tiles", "linked-rows"],
      ["route-rows"],
      ["spec-table", "table-rows"],
      ["figures", "metric-tiles", "bar-chart", "grouped-bars", "stacked-bars", "line-chart"],
      ["progress"],
      ["org-chart", "flow-diagram"],
      ["checklist", "method-card", "sections"],
      ["time-slots", "timeline-bars"],
      ["pictures", "one-thing"],
      ["pick-one", "one-tap", "yes-or-no", "fields", "plan-to-approve"],
    ]);
    const grouped = RECIPE_SHAPE_GROUPS.flat();
    expect(grouped.toSorted()).toEqual(NANO_SET);
    expect(new Set(grouped).size).toBe(grouped.length);
    for (const name of OWNED) {
      expect(grouped, name).not.toContain(name);
    }
  });

  it("has no retired recipe: fanned-cards and its old name deck are neither a recipe nor an old name, and the recipe to use instead is in the set", () => {
    // DECISIONS 84: the fan drew no call in four steering rounds while every photo ask went to pictures.
    expect(RETIRED_RECIPES).toEqual({ "fanned-cards": "pictures", deck: "pictures" });
    for (const [name, instead] of Object.entries(RETIRED_RECIPES)) {
      expect(getRecipe(name), name).toBeUndefined();
      expect(RECIPE_SHAPE_GROUPS.flat(), name).not.toContain(name);
      expect(Object.keys(RECIPE_RENAMES), name).not.toContain(name);
      expect(Object.values(RECIPE_RENAMES), name).not.toContain(name);
      expect(RECIPE_SET, name).toContain(instead);
    }
    // No recipe points an agent at a retired one.
    for (const recipe of listRecipes()) {
      expect(`${recipe.hint} ${recipe.when} ${recipe.vary}`, recipe.name).not.toMatch(/fanned|\bdeck\b/i);
    }
    // A retired name is read case and separators aside; a near name or a recipe's own is not retired.
    expect(retiredRecipe(" Fanned Cards ")).toEqual({ name: "fanned-cards", instead: "pictures" });
    expect(retiredRecipe("fanned_cards")).toEqual({ name: "fanned-cards", instead: "pictures" });
    expect(retiredRecipe("DECK")).toEqual({ name: "deck", instead: "pictures" });
    for (const other of ["decks", "fanned-card", "pictures", "", "__proto__", "constructor", undefined, 7]) {
      expect(retiredRecipe(other), String(other)).toBeUndefined();
    }
  });

  it("is named by the shape of its card, its old kind name read through the one table", () => {
    // The skill's recipes were named by their shape from the start, so they have no old name (DECISIONS 88), and so
    // were the Table's and the Chart's (lane cards-table-recipes).
    const renamed = NANO_SET.filter((name) => !BORN_SHAPED.has(name));
    expect(Object.keys(RECIPE_RENAMES)).toHaveLength(renamed.length);
    expect(Object.values(RECIPE_RENAMES).toSorted()).toEqual(renamed);
    for (const name of BORN_SHAPED) {
      // A new name never takes an old one's or a retired one's place, so a stored card or an agent's memory never meets it.
      expect(Object.keys(RECIPE_RENAMES), name).not.toContain(name);
      expect(Object.keys(RETIRED_RECIPES), name).not.toContain(name);
      expect(NANO_SET, name).toContain(name);
    }
    for (const old of Object.keys(RECIPE_RENAMES)) {
      expect(RECIPE_SET, old).not.toContain(old);
      // The set knows a recipe only by its name now; an old name is read through renames.ts where one can arrive.
      expect(getRecipe(old), old).toBeUndefined();
    }
  });

  it("points on in the when line that is read first: picture-tiles to look over or pick, in depth to tabbed-detail, more than six to linked-rows", () => {
    // On mai at 478cef247 the hotel asks fetched stays for unpriced hotels and the Gozo ask stays and places for ten.
    // Lane cards-steering: asked "what have we got in Gozo?", Sol fetched stays (to book), accommodation (tabs) and
    // results (the last choice) three rounds running and composed its own; ten hotels went to tiles or to rows
    // without pictures, stays saying "for many, results" and results sending hotels back.
    expect(getRecipe("picture-tiles")?.when).toMatch(
      /^Two to six .*, to choose and book or, with finalActions \[\], to look over\. To read each in depth, tabbed-detail; for more than six, linked-rows\.$/,
    );
    expect(getRecipe("tabbed-detail")?.when).toMatch(/^A few stays .*For many, linked-rows\.$/);
    expect(getRecipe("linked-rows")?.when).toMatch(
      /^The last choice, for things whose picture does not matter \(web results, sources, articles\): rows/,
    );
  });

  it("points to product-tiles from the recipes an agent reached for instead, and product-tiles back to spec-table for specs side by side", () => {
    // Chat 0e3ee21c on mai: asked for top-spec desktops, the agent fetched compare and options, used neither, and
    // composed a bare Column of [Image, Text, Text] blocks: no card surfaces, facts, price, rating, badge or link.
    expect(getRecipe("spec-table")?.when).toMatch(/ For products to read with pictures and facts, product-tiles\.$/);
    // Lane cards-steering, rounds 11 to 13: Sol fetched compare for three text-only job offers and left it, "the compare
    // recipe did not fit without company images"; the when line says a picture is per item when there is one.
    expect(getRecipe("spec-table")?.when).toMatch(
      /^Two to four things side by side \(cars, plans, phones, job offers\): names, with a picture each when you have one, over rows of figures/,
    );
    expect(getRecipe("pick-one")?.when).toMatch(/ For products to read with pictures and facts, product-tiles\.$/);
    expect(getRecipe("linked-rows")?.when).toMatch(
      / Up to six hotels, places, products: picture-tiles, tabbed-detail, rows-that-open, product-tiles\.$/,
    );
    expect(getRecipe("one-thing")?.when).toMatch(/ For several products to read, product-tiles\.$/);
    // Lane cards-steering, rounds 11, 14 and 15: asked to see fares, not book one, Sol fetched flights and rebuilt it
    // without the Mark because its pick said "Book"; places and stays already said how to drop the pick.
    expect(getRecipe("route-rows")?.when).toMatch(
      /^Journeys to choose and book or, with finalActions \[\], to look over \(flights, trains, ferries\): /,
    );
    const products = getRecipe("product-tiles");
    expect(products?.when).toMatch(/^Products, gadgets, appliances or anything bought from a shop, to read: /);
    // Lane cards-steering, rounds 11, 13 and 14: asked to "compare the three best mid-range laptops", Sol fetched compare
    // and filled products, quoting this line's old ending, "Specs side by side, compare.", as products' own job.
    expect(products?.when).toMatch(/ Asked to compare two to four, fill spec-table instead\.$/);
    // What to drop when a value is unknown, and never a stand-in for it.
    expect(products?.vary).toMatch(
      /Leave out what you do not know \(a rating, a pill, a fact, a note\), never a placeholder\.$/,
    );
  });
});

describe("a link to each item's own site (ruling 62)", () => {
  /**
   * The pickers that show things with a site, the list their row template draws, and the Link's words: the item's own
   * `link` where a fixed label named a kind (steering round 24: "See the hotel" on restaurants, "See the restaurant" on
   * hotels; a fill reads "See the page" where the data gives none), the recipe's where it names none.
   */
  const PICKERS = [
    { name: "route-rows", list: "flights", label: "View fare" as unknown },
    { name: "picture-tiles", list: "stays", label: { path: "link" } as unknown },
    { name: "rows-that-open", list: "rows", label: { path: "link" } as unknown },
  ];
  const byId = (name: string) =>
    new Map((getRecipe(name)?.components ?? []).map((component) => [component.id, component]));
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
      // The picks are the rows the template draws (DECISIONS 68): one list, so a fill names each pick beside its row.
      expect(pick?.options).toEqual({ path: `/${list}` });
      // The pick's words are the data's too: "Book a table" and "Choose one to book" on hotels, "Select a stay to book"
      // on restaurants, "Select a flight to book" on trains; left out, the footer says Continue and Choose one.
      expect(pick).toMatchObject({ chooseLabel: { path: "/chooseLabel" }, prompt: { path: "/prompt" } });
      expect(recipe?.data).toMatchObject({ chooseLabel: expect.any(String), prompt: expect.any(String) });
      const items = (recipe?.data?.[list] ?? []) as Array<{ href?: unknown; link?: unknown }>;
      expect(items.length).toBeGreaterThan(1);
      for (const item of items) {
        expect(item.href).toMatch(/^https:\/\/[^/]+\.[a-z]+\//);
        expect(item.href).not.toMatch(/example\.(com|org)/);
        if (typeof label !== "string") {
          expect(item.link).toMatch(/^See the /);
        }
      }
      expect(recipe?.vary).toMatch(/link.*kept per/);
      if (typeof label !== "string") {
        expect(recipe?.vary).toMatch(/its words in link, else See the page/);
      }
    });
  }

  it("spec-table: each product's column carries its own page under its name", () => {
    const components = byId("spec-table");
    const head = components.get("table-head")?.children as string[];
    const columns = head.filter((id) => ((components.get(id)?.children ?? []) as string[]).length > 0);
    expect(columns).toHaveLength(3);
    const data = getRecipe("spec-table")?.data?.products as Array<{ href: string }>;
    columns.forEach((id, index) => {
      const parts = ((components.get(id)?.children ?? []) as string[]).map((child) => components.get(child));
      expect(parts.map((part) => part?.component)).toEqual(["Image", "Text", "Link"]);
      expect(parts[2]).toMatchObject({ icon: "external-link", href: { path: `/products/${index}/href` } });
      expect(data[index]?.href).toMatch(/^https:\/\//);
    });
    expect(getRecipe("spec-table")?.vary).toMatch(/link.*kept per product/);
    // Lane cards-steering: Sol fetched compare for seven and eight specs in four rounds and composed narrow columns
    // instead, its rows being five. The rows now come from the data (lane cards-compare-rows): every spec a row.
    expect(getRecipe("spec-table")?.vary).toMatch(/; three products, every spec a row, its cells one per product, /);
    expect(getRecipe("spec-table")?.vary).not.toMatch(/five rows|merge the rest/);
  });

  it("sections: the venue's own menu page under the sections", () => {
    const components = byId("sections");
    const last = ((components.get("root")?.children ?? []) as string[]).at(-1) as string;
    expect(components.get(last)).toMatchObject({ component: "Link", icon: "external-link", href: { path: "/href" } });
    expect(getRecipe("sections")?.data?.href).toMatch(/^https:\/\//);
    expect(getRecipe("sections")?.vary).toMatch(/link.*kept/);
  });

  it("is not drawn where nothing has a site of its own: a question, options, steps, ideas to review", () => {
    for (const name of ["one-tap", "pick-one", "checklist", "plan-to-approve"]) {
      expect(
        getRecipe(name)?.components.some((component) => component.component === "Link"),
        name,
      ).toBe(false);
    }
  });
});

describe("pictures and links an agent can copy (lane cards-sample-pictures)", () => {
  // A sample is drawn as it is (the gallery, `ui_show { recipe, data }` with the sample) and copied by agents, so
  // every address in it must load. The places sample once pointed at images.example.com/demo/*, which resolves to
  // nothing: "Dinner near Borough" drew three rows with no picture on mai, and an agent that copied it shipped them.

  /**
   * Where a sample's pictures may come from. Wikimedia Commons (only its own files, under /wikipedia/commons/; a
   * wiki's local upload can be a non-free one), each real stay's and shop's own picture of itself, and each real
   * site's own favicon. Every address on this list was fetched and returned 200 with an image type when it was
   * added. A new host joins only with a real, stable picture of the item it shows: never a stand-in service.
   */
  const PICTURE_HOSTS = new Set([
    "upload.wikimedia.org",
    // tabbed-detail: the three Gozo stays' own sites.
    "gozoescape.com",
    "thedukehotelgozo.com",
    "www.fanalholidayhomes.com",
    // product-tiles: Apple's store pictures and Lenovo's static host.
    "store.storeimages.cdn-apple.com",
    "p2-ofp.static.pub",
    "p4-ofp.static.pub",
  ]);

  /** Hosts that are never real: the documentation names (RFC 2606, 6761) and the stand-in picture services. */
  const PLACEHOLDER_HOST =
    /(^|\.)(example\.(com|org|net)|placehold\.(co|it)|placeholder\.com|dummyimage\.com|picsum\.photos|placekitten\.com|placebear\.com|loremflickr\.com|lorempixel\.com|fakeimg\.pl|placeimg\.com|source\.unsplash\.com)$|\.(example|test|invalid|localhost|local)$|^localhost$/;

  /** The recipes that show pictures, so a recipe that stops carrying them, or a walk that stops finding them, is seen. */
  const PICTURED = [
    "flip-cards",
    "linked-rows",
    "method-card",
    "one-thing",
    "pick-and-reveal",
    "picture-tiles",
    "pictures",
    "product-tiles",
    "rows-that-open",
    "sections",
    "spec-table",
    "tabbed-detail",
  ];

  const lastSegment = (path: string) => path.split("/").filter(Boolean).at(-1) ?? "";

  /**
   * Every picture address a recipe's card can draw: a literal on an Image or AudioPlayer `url`, a Mark's `image` or a
   * choice option's `image`, and every value in the sample data under a key one of those binds (`image`, `picture`,
   * `favicon`), at any depth, since a template binds relative to its item.
   */
  const pictureAddresses = (name: string): Array<{ at: string; value: unknown }> => {
    const recipe = getRecipe(name);
    const found: Array<{ at: string; value: unknown }> = [];
    const keys = new Set<string>();
    recipe?.components.forEach((component, index) => {
      const media =
        component.component === "Image" || component.component === "AudioPlayer"
          ? component.url
          : component.component === "Mark"
            ? component.image
            : undefined;
      if (typeof media === "string") {
        found.push({ at: `/components/${index}`, value: media });
      } else if (media && typeof media === "object" && typeof (media as { path?: unknown }).path === "string") {
        keys.add(lastSegment((media as { path: string }).path));
      }
      if (component.component === "ChoiceCards") {
        // A choice option's picture is its `image`, literal or in the list its options are bound to.
        keys.add("image");
        if (Array.isArray(component.options)) {
          (component.options as Array<{ image?: unknown }>).forEach((option, at) => {
            if (option.image !== undefined) {
              found.push({ at: `/components/${index}/options/${at}`, value: option.image });
            }
          });
        }
      }
    });
    const walk = (value: unknown, at: string) => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${at}/${index}`));
      } else if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          if (keys.has(key) && (typeof inner !== "object" || inner === null)) {
            found.push({ at: `/data${at}/${key}`, value: inner });
          } else {
            walk(inner, `${at}/${key}`);
          }
        }
      }
    };
    walk(recipe?.data ?? {}, "");
    return found;
  };

  /** Every web address anywhere in a recipe: its components' literals and its sample data, pictures and links alike. */
  const webAddresses = (name: string): Array<{ at: string; value: string }> => {
    const found: Array<{ at: string; value: string }> = [];
    const walk = (value: unknown, at: string) => {
      if (typeof value === "string") {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^www\./i.test(value)) {
          found.push({ at, value });
        }
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${at}/${index}`));
      } else if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          walk(inner, `${at}/${key}`);
        }
      }
    };
    const recipe = getRecipe(name);
    walk(recipe?.components ?? [], "/components");
    walk(recipe?.data ?? {}, "/data");
    return found;
  };

  it("finds the pictures of every recipe that shows them, and none in the rest", () => {
    for (const name of RECIPE_SET) {
      expect(pictureAddresses(name).length > 0, name).toBe(PICTURED.includes(name));
    }
  });

  for (const name of PICTURED) {
    it(`${name}: every picture is an https address of a real picture, never an SVG, from a host on the list`, () => {
      for (const { at, value } of pictureAddresses(name)) {
        const where = `${name} ${at}`;
        expect(typeof value, where).toBe("string");
        const url = new URL(value as string);
        expect(url.protocol, where).toBe("https:");
        expect(url.username + url.password, where).toBe("");
        // Never an SVG: not by name, not as a rendering of one (Commons' `<n>px-<file>.svg.png`), not by query.
        expect(decodeURIComponent(url.pathname).toLowerCase(), where).not.toMatch(/\.svgz?(\b|$)/);
        expect(decodeURIComponent(url.search).toLowerCase(), where).not.toMatch(/svg/);
        expect(url.hostname, where).not.toMatch(PLACEHOLDER_HOST);
        expect(PICTURE_HOSTS.has(url.hostname), `${where}: ${url.hostname} is not on the list`).toBe(true);
        if (url.hostname === "upload.wikimedia.org") {
          expect(url.pathname, where).toMatch(/^\/wikipedia\/commons\//);
          expect(url.search, where).toBe("");
        }
      }
    });
  }

  it("carries no address on a placeholder host anywhere, links included, and every web address is https", () => {
    for (const name of RECIPE_SET) {
      for (const { at, value } of webAddresses(name)) {
        const where = `${name} ${at}: ${value}`;
        expect(value, where).toMatch(/^https:\/\//);
        expect(new URL(value).hostname, where).not.toMatch(PLACEHOLDER_HOST);
      }
    }
  });

  it("knows a placeholder when it sees one", () => {
    for (const host of [
      "images.example.com",
      "example.com",
      "www.example.org",
      "cdn.example.net",
      "pics.example",
      "a.test",
      "x.invalid",
      "localhost",
      "placehold.co",
      "via.placeholder.com",
      "picsum.photos",
      "source.unsplash.com",
    ]) {
      expect(host, host).toMatch(PLACEHOLDER_HOST);
    }
    for (const host of [
      ...PICTURE_HOSTS,
      "www.emberandrye.co.uk",
      "www.google.com",
      "www.examples.com",
      "example.com.au",
    ]) {
      expect(host, host).not.toMatch(PLACEHOLDER_HOST);
    }
  });

  /** Canonical Wikimedia Commons file name (spaces, decoded) from an upload.wikimedia.org URL, or null. */
  const commonsFileName = (rawUrl: string): string | null => {
    const url = new URL(rawUrl);
    if (url.hostname !== "upload.wikimedia.org") {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    // /wikipedia/commons/thumb/<a>/<ab>/<file>/<size>-<file> or /wikipedia/commons/<a>/<ab>/<file>
    const encoded = parts[2] === "thumb" ? parts[5] : parts[4];
    if (!encoded) {
      return null;
    }
    return decodeURIComponent(encoded).replace(/_/g, " ");
  };

  /** Parse the `## Card recipe sample pictures` Markdown table in `docs/technical/licensing.md`. */
  const parseCommonsLicensingRecords = (
    markdown: string,
  ): Map<string, { recipes: string[]; author: string; license: string; source: string }> => {
    const records = new Map<string, { recipes: string[]; author: string; license: string; source: string }>();
    const start = /^## Card recipe sample pictures\r?\n/m.exec(markdown);
    if (!start) {
      return records;
    }
    const rest = markdown.slice(start.index + start[0].length);
    const nextHeading = /^## /m.exec(rest);
    const section = nextHeading ? rest.slice(0, nextHeading.index) : rest;
    for (const rawLine of section.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("|")) {
        continue;
      }
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim());
      if (cells.length < 5) {
        continue;
      }
      if (cells[0] === "Commons file" || /^-+$/.test(cells[0])) {
        continue;
      }
      const file = cells[0].replace(/^`|`$/g, "").replace(/_/g, " ");
      const recipes = cells[1]
        .split(",")
        .map((name) => name.trim().replace(/^`|`$/g, ""))
        .filter(Boolean)
        .toSorted();
      const author = cells[2];
      const license = cells[3];
      const sourceMatch = /\((https:\/\/commons\.wikimedia\.org\/wiki\/File:[^)]+)\)/.exec(cells[4]);
      const source = sourceMatch ? sourceMatch[1] : "";
      records.set(file, { recipes, author, license, source });
    }
    return records;
  };

  /** True when the license is CC0 or public domain and needs no visible on-card credit. */
  const isNoAttributionLicense = (license: string): boolean => /^(CC0|Public domain)\b/i.test(license.trim());

  /** Plain text values in a recipe's sample data, for checking whether a non-CC0 picture carries a credit. */
  const sampleTextStrings = (value: unknown): string[] => {
    if (typeof value === "string") {
      return [value];
    }
    if (Array.isArray(value)) {
      return value.flatMap(sampleTextStrings);
    }
    if (value && typeof value === "object") {
      return Object.values(value).flatMap(sampleTextStrings);
    }
    return [];
  };

  /** Return licensing/credit problems for a map of Commons files used by recipes against licensing records. */
  const commonsCreditProblems = (
    used: Map<string, Set<string>>,
    records: Map<string, { recipes: string[]; author: string; license: string; source: string }>,
    recipeTexts: (recipeName: string) => string,
  ): string[] => {
    const problems: string[] = [];
    for (const [file, recipes] of used) {
      const sortedRecipes = [...recipes].toSorted();
      const record = records.get(file);
      if (!record) {
        problems.push(`${file} (used in ${sortedRecipes.join(", ")}) has no entry in docs/technical/licensing.md`);
        continue;
      }
      if (record.recipes.join(",") !== sortedRecipes.join(",")) {
        problems.push(
          `${file}: listed recipes [${record.recipes.join(", ")}] do not match [${sortedRecipes.join(", ")}]`,
        );
      }
      if (!record.author) {
        problems.push(`${file}: missing author`);
      }
      if (!record.license) {
        problems.push(`${file}: missing license`);
      }
      if (!record.source.startsWith("https://commons.wikimedia.org/wiki/File:")) {
        problems.push(`${file}: missing Commons file page link`);
      }
      if (record.license && !isNoAttributionLicense(record.license)) {
        for (const recipeName of sortedRecipes) {
          const texts = recipeTexts(recipeName);
          if (!texts.includes(record.author) || !texts.includes(record.license)) {
            problems.push(
              `${file} in ${recipeName} has license "${record.license}" and must carry visible credit (author + license) in sample data`,
            );
          }
        }
      }
    }
    for (const recorded of records.keys()) {
      if (!used.has(recorded)) {
        problems.push(`${recorded}: recorded in docs/technical/licensing.md but unused by any shipped recipe`);
      }
    }
    return problems;
  };

  it("records every Wikimedia Commons picture in docs/technical/licensing.md as CC0/public domain or credited in the recipe", () => {
    const licensingPath = path.resolve(
      resolveBundledRecipesDir(),
      "..",
      "..",
      "..",
      "..",
      "docs",
      "technical",
      "licensing.md",
    );
    const markdown = fs.readFileSync(licensingPath, "utf8");
    const records = parseCommonsLicensingRecords(markdown);

    const used = new Map<string, Set<string>>();
    for (const name of RECIPE_SET) {
      for (const { value } of webAddresses(name)) {
        const file = commonsFileName(value);
        if (!file) {
          continue;
        }
        const set = used.get(file) ?? new Set<string>();
        set.add(name);
        used.set(file, set);
      }
    }

    expect(used.size).toBeGreaterThan(0);
    expect(
      commonsCreditProblems(used, records, (recipeName) => sampleTextStrings(getRecipe(recipeName)?.data).join("\n")),
    ).toEqual([]);
  });

  it("flags an unrecorded Commons picture, an uncredited CC BY picture, or a stale licensing row", () => {
    const used = new Map<string, Set<string>>([
      ["Sample CC0.jpg", new Set(["pictures"])],
      ["Sample Attr.jpg", new Set(["pictures"])],
    ]);
    const baseRecords = new Map([
      [
        "Sample CC0.jpg",
        {
          recipes: ["pictures"],
          author: "Alice",
          license: "CC0",
          source: "https://commons.wikimedia.org/wiki/File:Sample_CC0.jpg",
        },
      ],
      [
        "Sample Attr.jpg",
        {
          recipes: ["pictures"],
          author: "Bob",
          license: "CC BY 4.0",
          source: "https://commons.wikimedia.org/wiki/File:Sample_Attr.jpg",
        },
      ],
    ]);
    // Unrecorded Commons URL fails.
    expect(commonsCreditProblems(new Map([["Unrecorded.jpg", new Set(["pictures"])]]), new Map(), () => "")).toEqual([
      "Unrecorded.jpg (used in pictures) has no entry in docs/technical/licensing.md",
    ]);
    // CC BY without sample credit fails; with author + license in sample data it passes.
    expect(commonsCreditProblems(used, baseRecords, () => "A dish without attribution")).toEqual([
      'Sample Attr.jpg in pictures has license "CC BY 4.0" and must carry visible credit (author + license) in sample data',
    ]);
    expect(commonsCreditProblems(used, baseRecords, () => "Photo: Bob (CC BY 4.0)")).toEqual([]);
    // Stale entry fails.
    const withStale = new Map(baseRecords);
    withStale.set("Old Unused.jpg", {
      recipes: ["pictures"],
      author: "Cara",
      license: "Public domain",
      source: "https://commons.wikimedia.org/wiki/File:Old_Unused.jpg",
    });
    expect(commonsCreditProblems(used, withStale, () => "Photo: Bob (CC BY 4.0)")).toEqual([
      "Old Unused.jpg: recorded in docs/technical/licensing.md but unused by any shipped recipe",
    ]);
  });
});

describe("the product-tiles recipe", () => {
  // Lane cards-products: one Card per product, two-up in a Grid on a desktop and stacked on a phone (the Grid rules
  // of lanes layout-3 and responsive), each the picture whole in its box, the name, the price line, a rating and a
  // pill where there is one, the deciding facts in two columns, one line and the link to the maker (ruling 62). The
  // Card is drawn once per product from the data (DECISIONS 68), so a fill takes any number.
  const recipe = getRecipe("product-tiles") as NonNullable<ReturnType<typeof getRecipe>>;
  const byId = new Map(recipe.components.map((component) => [component.id, component]));
  const at = (id: unknown) => byId.get(id as string) as RecipeComponent;
  const grid = recipe.components.find((component) => component.component === "Grid") as RecipeComponent;
  const card = at((grid.children as { componentId: string }).componentId);
  const parts = (at(card.child).children as string[]).map(at);
  const products = recipe.data?.products as Array<Record<string, unknown>>;
  const build = () => {
    const built = builder.build(
      {
        title: recipe.title,
        ...(recipe.summary ? { summary: recipe.summary } : {}),
        components: recipe.components,
        data: recipe.data,
      },
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    return built.record;
  };

  it("is a Card per product drawn from the data in a two-column Grid under the root, so a product drops a part alone", () => {
    expect(at("root").children).toEqual([grid.id]);
    expect(grid.columns).toBe(2);
    expect(grid.children).toEqual({ componentId: "product", path: "/products" });
    expect(card.component).toBe("Card");
    expect(at(card.child).component).toBe("Column");
    expect(products.length).toBeGreaterThanOrEqual(2);
    expect(products.length).toBeLessThanOrEqual(6);
    expect(recipe.finalActions).toBeUndefined();
    // Real makers' pictures and pages, never a stand-in host.
    expect(JSON.stringify(recipe.data)).not.toMatch(/example\.(com|org|net)/);
  });

  it("opens each product with its picture filling a square box and closes on the maker's link", () => {
    const [image, name, priceLine] = parts;
    // DECISIONS 70: a large feature asked to cover its box, which the UI draws square at the tile's width and fills
    // (styles/components.css), never contained in the stay tile's short band.
    expect(image).toMatchObject({
      component: "Image",
      variant: "largeFeature",
      fit: "cover",
      url: { path: "image" },
      description: { path: "alt" },
    });
    expect(name).toMatchObject({ component: "Text", variant: "h2", text: { path: "name" } });
    // The demo's price line: the amount, then its note, on one Row.
    expect(priceLine.component).toBe("Row");
    const [amount, note, ...rest] = (priceLine.children as string[]).map(at);
    expect(rest).toEqual([]);
    expect(amount).toMatchObject({ component: "Text", variant: "h2", text: { path: "price" } });
    expect(note).toMatchObject({ component: "Text", variant: "caption", text: { path: "note" } });
    const facts = parts.filter((part) => part.component === "FactList");
    expect(facts).toEqual([expect.objectContaining({ columns: 2, facts: { path: "facts" } })]);
    expect(parts.at(-2)).toMatchObject({ component: "Text", variant: "body", text: { path: "line" } });
    expect(parts.at(-1)).toMatchObject({
      component: "Link",
      icon: "external-link",
      href: { path: "href" },
      label: { path: "link" },
    });
    for (const product of products) {
      expect(product.image).toMatch(/^https:\/\//);
      expect(String(product.alt).length).toBeGreaterThan(0);
      expect(product.price).toMatch(/^£\d[\d,]*(\.\d\d)?$/);
      const list = product.facts as Array<{ label: string; value: string }>;
      expect(list.length).toBeGreaterThanOrEqual(4);
      expect(list.length).toBeLessThanOrEqual(6);
      expect(String(product.line)).not.toMatch(/[\r\n]/);
      expect(product.href).toMatch(/^https:\/\//);
      expect(String(product.link).length).toBeGreaterThan(0);
    }
  });

  it("draws a rating and a pill only where the product has one: a toned pill for the standout, a rating as a number", () => {
    // The line under the price line: the rating, then the pill, each drawing nothing for a product without one.
    expect((parts[3].children as string[]).map((id) => at(id).component)).toEqual(["Rating", "Badge"]);
    // One without a rating (Apple's store shows none), one without a pill: the recipe shows that each part is dropped alone.
    expect(products.map((product) => [product.rating !== undefined, product.badge !== undefined])).toEqual([
      [false, true],
      [true, true],
      [true, false],
    ]);
    for (const product of products) {
      if (product.badge !== undefined) {
        expect(["success", "info", "brand", "warning"]).toContain(product.tone);
      }
      if (product.rating !== undefined) {
        expect(typeof product.rating).toBe("number");
      }
    }
  });

  it("reads on a channel such as Telegram as each product's name, price, facts and link, in that order", () => {
    const projection = projectCard(build());
    expect(projection.kind).toBe("display");
    const lines = projection.text.split("\n");
    let from = 0;
    for (const product of products) {
      const facts = product.facts as Array<{ label: string; value: string }>;
      const expected = [
        `**${String(product.name)}**`,
        `**${String(product.price)}** · ${String(product.note)}`,
        ...facts.map((fact) => `${fact.label}: ${fact.value}`),
        `[${String(product.link)}](${String(product.href)})`,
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

describe("every recipe used as it is, filled with data shaped like its sample (DECISIONS 68)", () => {
  /** Words a fill keeps: the recipe's own headings, the same for any card of its kind. */
  const CHROME: Readonly<Record<string, readonly string[]>> = {
    "method-card": ["Ingredients", "Method"],
    "one-thing": ["Pros", "Cons", "Where to buy", "Sources"],
  };
  /** A form's fields are its structure (which inputs, which secrets go to the vault and under which names): a fill prefills its answers. */
  const STRUCTURE = new Set(["fields"]);
  /** The lists a recipe draws one place per item for (a column, a row of a table), and how many. */
  const FIXED: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    "spec-table": { products: 3 },
  };
  /** The lists a recipe draws a tab per item for, and its tabs: a fill draws one up to that many (lane cards-recipe-fixes). */
  const TABBED: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    "tabbed-detail": { stays: 3 },
    "plan-to-approve": { weeks: 2 },
    "time-slots": { weeks: 3 },
  };
  /** The lists laid under another list's labels, by recipe: a line's second series under its points (lanes/chart.md). */
  const ALIGNED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    "line-chart": { points: "compare", compare: "points" },
  };
  const isBinding = (value: unknown) =>
    Boolean(value) && typeof value === "object" && typeof (value as { path?: unknown }).path === "string";
  const builds = (name: string, data: unknown) => {
    const recipe = getRecipe(name) as NonNullable<ReturnType<typeof getRecipe>>;
    const filled = fillRecipe(recipe, { recipe: name, data });
    if (!filled.ok) {
      return filled.errors;
    }
    const built = builder.build(
      filled.show,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    return built.ok ? [] : built.errors;
  };

  for (const recipe of listRecipes()) {
    describe(recipe.name, () => {
      it("carries sample data, its vary line naming the sample's keys first, and fills with it", () => {
        expect(recipe.data).toBeDefined();
        expect(
          recipe.vary.startsWith(`Fill: data shaped like the sample (${sampleKeysLine(recipe.data)})`),
          recipe.vary,
        ).toBe(true);
        expect(checkFillData(recipe, recipe.data)).toEqual([]);
        expect(builds(recipe.name, recipe.data)).toEqual([]);
      });

      if (!STRUCTURE.has(recipe.name)) {
        it("holds no literal item value a fill could not replace: its words, pictures, links, options, facts, steps, pills and tabs are bound", () => {
          for (const component of recipe.components) {
            const literal = (prop: string) => component[prop] !== undefined && !isBinding(component[prop]);
            const where = component.id;
            if (component.component === "Text" && literal("text")) {
              expect(CHROME[recipe.name] ?? [], where).toContain(component.text);
            }
            for (const [name, prop] of [
              ["Image", "url"],
              ["Image", "description"],
              ["Link", "href"],
              ["ChoiceCards", "options"],
              ["ChoicePicker", "options"],
              ["Segmented", "options"],
              ["FactList", "facts"],
              ["Stepper", "steps"],
              ["Badge", "label"],
              ["Rating", "value"],
              // A row's disclosure says what the data opens, else Details (DECISIONS 79), never a fixed "Fare rules".
              ["Disclosure", "summary"],
              // A table's rows and a chart's figures are the data's; a Table's headings stay written (the canon refuses
              // a binding in a column), a chart's kind and its legend's names too (lane cards-table-recipes).
              ["Table", "rows"],
              ["Table", "caption"],
              ["Chart", "points"],
              ["Chart", "compare"],
              ["Chart", "unit"],
              ["Chart", "highlight"],
              ["Chart", "caption"],
            ]) {
              if (component.component === name) {
                expect(literal(prop), `${where}.${prop}`).toBe(false);
              }
            }
            if (component.component === "Tabs") {
              for (const tab of component.tabs as Array<{ title: unknown }>) {
                expect(isBinding(tab.title), where).toBe(true);
              }
            }
          }
        });
      }

      const lists = Object.entries(recipe.data ?? {}).filter(
        ([, value]) =>
          Array.isArray(value) &&
          value.length > 0 &&
          value.every((item) => item && typeof item === "object" && !Array.isArray(item)),
      ) as Array<[string, Array<Record<string, unknown>>]>;
      for (const [key, items] of lists) {
        const fixed = FIXED[recipe.name]?.[key];
        const tabbed = TABBED[recipe.name]?.[key];
        if (tabbed !== undefined) {
          it(`draws a tab for each of one to ${tabbed} ${key}, and refuses none or more`, () => {
            expect(items).toHaveLength(tabbed);
            expect(builds(recipe.name, { ...recipe.data, [key]: items.slice(0, 1) })).toEqual([]);
            expect(builds(recipe.name, { ...recipe.data, [key]: items.slice(1) })).toEqual([]);
            for (const count of [0, tabbed + 1]) {
              const many = Array.from({ length: count }, (_, index) => items[index % items.length]);
              expect(builds(recipe.name, { ...recipe.data, [key]: many })).toEqual([
                expect.objectContaining({
                  path: `/data/${key}`,
                  message: `this recipe draws one to ${tabbed} here, a tab each (got ${count})`,
                }),
              ]);
            }
          });
        } else if (fixed !== undefined) {
          it(`draws exactly ${fixed} ${key}, one place each, and refuses another count`, () => {
            expect(items).toHaveLength(fixed);
            expect(builds(recipe.name, { ...recipe.data, [key]: items.slice(1) })).toEqual([
              expect.objectContaining({
                path: `/data/${key}`,
                message: `this recipe draws exactly ${fixed} here (got ${fixed - 1})`,
              }),
            ]);
          });
        } else {
          it(`takes any number of ${key}: one, and one more than the sample`, () => {
            // A question's one option is the one its reveal names, which a reveal must find among them (DECISIONS 88).
            const answer = (recipe.data?.reveal as { answer?: unknown } | undefined)?.answer;
            const firstOf = (list: Array<Record<string, unknown>>) =>
              list.find((item) => item.value === answer) ?? list[0];
            // The one more is told apart where an item is known by its id, value or, a bar, by its label (DECISIONS 92; T-1204).
            const moreOf = (list: Array<Record<string, unknown>>) => {
              const first = firstOf(list);
              return [
                ...list,
                {
                  ...first,
                  ...(typeof first?.id === "string" ? { id: `${first.id}-more` } : {}),
                  ...(typeof first?.value === "string" ? { value: `${first.value}-more` } : {}),
                  ...(typeof first?.label === "string" ? { label: `${first.label} more` } : {}),
                },
              ];
            };
            // A list laid under another's labels (a line's second series under its points) shrinks and grows with it.
            const partner = ALIGNED[recipe.name]?.[key];
            const shrinkCleared = recipe.name === "flow-diagram" && key === "nodes" ? { edges: [] } : {};
            const both = (count: typeof moreOf, shrink = false) => ({
              ...recipe.data,
              ...(shrink ? shrinkCleared : {}),
              [key]: count(items),
              ...(partner ? { [partner]: count(recipe.data?.[partner] as Array<Record<string, unknown>>) } : {}),
            });
            expect(
              builds(
                recipe.name,
                both((list) => [firstOf(list)], true),
              ),
            ).toEqual([]);
            expect(builds(recipe.name, both(moreOf))).toEqual([]);
          });
        }
      }
    });
  }

  it("names every fixed and tabbed list above, so a recipe that starts drawing a list by place is seen here", () => {
    for (const recipe of listRecipes()) {
      const lists = Object.entries(recipe.data ?? {}).filter(
        ([, value]) => Array.isArray(value) && value.length > 1,
      ) as Array<[string, unknown[]]>;
      const refused = (count: (items: unknown[]) => unknown[], message: RegExp) =>
        lists
          .filter(([key, value]) =>
            checkFillData(recipe, { ...recipe.data, [key]: count(value) }).some((error) => message.test(error.message)),
          )
          .map(([key]) => key);
      expect(
        refused((items) => items.slice(1), /draws exactly/),
        recipe.name,
      ).toEqual(Object.keys(FIXED[recipe.name] ?? {}));
      expect(
        refused((items) => [...items, ...items], /a tab each/),
        recipe.name,
      ).toEqual(Object.keys(TABBED[recipe.name] ?? {}));
    }
  });
});

describe("spec-table: its rows come from the data (lane cards-compare-rows)", () => {
  // Lane cards-steering: gpt-6-sol fetched compare for seven and eight specs in four rounds and never filled it, its
  // five rows being fixed components a fill could reword but not add to. The rows are now a template over /rows.
  const recipe = () => getRecipe("spec-table") as NonNullable<ReturnType<typeof getRecipe>>;
  const byId = () => new Map(recipe().components.map((component) => [component.id, component]));
  type Row = { label: string; cells: Array<{ value?: string; best?: string }> };
  const sample = () =>
    recipe().data as { products: Array<{ value: string; title: string }>; rows: Row[]; verdict: string };
  const show = (data: unknown) => {
    const filled = fillRecipe(recipe(), { recipe: "spec-table", data });
    if (!filled.ok) {
      return { errors: filled.errors };
    }
    const built = builder.build(
      filled.show,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" },
    );
    return built.ok ? { record: built.record } : { errors: built.errors };
  };
  /** The table's lines on a channel: the rows, a spec each, in order. */
  const tableLines = (data: { rows: Row[] }) => {
    const { record } = show(data);
    return projectCard(record!)
      .text.split("\n")
      .filter((line) => data.rows.some((row) => line.startsWith(`${row.label}: `)));
  };

  it("draws a Row per item of /rows inside the table, between the head and the pick", () => {
    const components = byId();
    expect(components.get("table")?.children).toEqual(["table-head", "specs", "pick"]);
    expect(components.get("specs")).toMatchObject({
      component: "List",
      children: { componentId: "spec", path: "/rows" },
    });
    const row = components.get("spec");
    expect(row?.component).toBe("Row");
    const cells = ((row?.children ?? []) as string[]).map((id) => components.get(id));
    // The label, then a value and a best cell per product, read from the row's own item.
    expect(cells[0]).toMatchObject({ component: "Text", text: { path: "label" }, variant: "caption" });
    const products = ((components.get("table-head")?.children ?? []) as string[]).length - 1;
    expect(cells.slice(1)).toHaveLength(products * 2);
    cells.slice(1).forEach((cell, index) => {
      const at = Math.floor(index / 2);
      expect(cell).toMatchObject(
        index % 2 === 0
          ? { component: "Text", text: { path: `cells/${at}/value` }, weight: 1 }
          : { component: "Text", text: { path: `cells/${at}/best` }, variant: "h5", tone: "success", weight: 1 },
      );
    });
    // The pick's buttons sit in the same columns: the label's and one per product.
    expect(components.get("pick")).toMatchObject({
      layout: "columns",
      columns: products + 1,
      options: { path: "/products" },
    });
    // No row is written as components any more: the one Row of cells is the template's.
    expect(
      recipe().components.filter(
        (component) => component.component === "Row" && JSON.stringify(component.children).includes("label"),
      ),
    ).toHaveLength(1);
  });

  it("carries three products and eight specs, the best of each row marked", () => {
    expect(sample().products.map((product) => product.title)).toEqual([
      "Fenwick Air 13",
      "Corvo Book 14",
      "Larch Laptop 13",
    ]);
    expect(sample().rows.map((row) => row.label)).toEqual([
      "Price",
      "Processor",
      "Memory",
      "Storage",
      "Screen",
      "Weight",
      "Battery",
      "Ports",
    ]);
    for (const row of sample().rows) {
      expect(row.cells, row.label).toHaveLength(3);
      expect(row.cells.filter((cell) => cell.best).length, row.label).toBeGreaterThanOrEqual(1);
    }
  });

  it("fills with eight specs, three, one or none, drawing and reading a row for each", () => {
    const rows = sample().rows;
    for (const count of [8, 3, 1, 0]) {
      const data = { ...sample(), rows: rows.slice(0, count) };
      const { record, errors } = show(data);
      expect(errors, String(count)).toBeUndefined();
      // Eight rendered nodes a row: the Row, its label, and a value and a best cell per product.
      expect(countRenderedNodes(record!.spec, data)).toBe(19 + 8 * count);
      expect(tableLines(data)).toHaveLength(count);
    }
    expect(tableLines(sample())[7]).toBe("Ports: 2 USB-C · 2 USB-C, 2 USB-A, HDMI · 2 USB-C, USB-A");
  });

  it("takes more specs than the sample, any label, a best anywhere", () => {
    const more = [
      ...sample().rows,
      { label: "Webcam", cells: [{ value: "1080p" }, { best: "4K" }, { value: "720p" }] },
      { label: "Warranty", cells: [{ best: "3 years" }, { value: "1 year" }, { best: "3 years" }] },
    ];
    const data = { ...sample(), rows: more };
    expect(show(data).errors).toBeUndefined();
    expect(tableLines(data).slice(-2)).toEqual(["Webcam: 1080p · 4K · 720p", "Warranty: 3 years · 1 year · 3 years"]);
  });

  it("keeps every row as wide as the head: cells one per product, else refused at the row with the count", () => {
    const rows = sample().rows.map((row, index) => (index === 1 ? { ...row, cells: row.cells.slice(0, 2) } : row));
    expect(show({ ...sample(), rows }).errors).toEqual([
      expect.objectContaining({ path: "/data/rows/1/cells", message: "this recipe draws exactly 3 here (got 2)" }),
    ]);
    const wide = sample().rows.map((row, index) =>
      index === 6 ? { ...row, cells: [...row.cells, { value: "20 h" }] } : row,
    );
    expect(show({ ...sample(), rows: wide }).errors).toEqual([
      expect.objectContaining({ path: "/data/rows/6/cells", message: "this recipe draws exactly 3 here (got 4)" }),
    ]);
    // And the products, which the head draws by place, as before.
    expect(show({ ...sample(), products: sample().products.slice(0, 2) }).errors).toEqual([
      expect.objectContaining({ path: "/data/products", message: "this recipe draws exactly 3 here (got 2)" }),
    ]);
  });

  it("refuses a row's slip at its pointer with the sample's shape: a cell key it does not read, a label as a list", () => {
    const slip = sample().rows.map((row, index) =>
      index === 2 ? { ...row, cells: [{ valeu: "16 GB" }, ...row.cells.slice(1)] } : row,
    );
    expect(show({ ...sample(), rows: slip }).errors).toEqual([
      expect.objectContaining({
        path: "/data/rows/2/cells/0/valeu",
        hint: 'did you mean "value"? spec-table takes data shaped like its sample: { products: [{ value, title, picture, alt, href }], rows: [{ label, cells: [{ value, best }] }], verdict }',
      }),
    ]);
    const listed = sample().rows.map((row, index) => (index === 0 ? { ...row, label: ["Price"] } : row));
    expect(show({ ...sample(), rows: listed }).errors).toEqual([
      expect.objectContaining({ path: "/data/rows/0/label", message: "must be a text or a number, as in the sample" }),
    ]);
  });
});

/**
 * The Table's and the Chart's recipes (lane cards-table-recipes). Rulings 86 and 92 added the components and no recipe
 * drew them, so an agent picking from the Recipes line never met them: a league table came out as strings (steering
 * round 32), and figures, sections or spec-table were the nearest names for a trend or a statement. Each is a display
 * (no final actions), its figures bound so a fill draws any number of rows or points, and refused as the canon refuses
 * them written or bound, at a pointer into the data.
 */
describe("the Table's and the Chart's recipes (lane cards-table-recipes)", () => {
  const recipeOf = (name: string) => getRecipe(name) as NonNullable<ReturnType<typeof getRecipe>>;
  const byId = (name: string) => new Map(recipeOf(name).components.map((component) => [component.id, component]));
  /** The card a fill stores, or the fill's or the build's refusals. */
  const show = (name: string, args: Record<string, unknown>) => {
    const filled = fillRecipe(recipeOf(name), { recipe: name, ...args });
    if (!filled.ok) {
      return { errors: filled.errors };
    }
    const built = builder.build(
      filled.show,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-14T00:00:00.000Z" },
    );
    return built.ok ? { record: built.record } : { errors: built.errors };
  };
  const lines = (name: string, args: Record<string, unknown>) => {
    const { record, errors } = show(name, args);
    if (!record) {
      throw new Error(JSON.stringify(errors));
    }
    return projectCard(record).text.split("\n");
  };

  describe("table-rows", () => {
    const rows = () => structuredClone(recipeOf("table-rows").data?.rows) as Array<Record<string, unknown>>;

    it("is one Table under the root, a written heading and key per column, its rows and caption bound, and a display", () => {
      const components = byId("table-rows");
      expect(components.get("root")?.children).toEqual(["table"]);
      const table = components.get("table");
      expect(table).toMatchObject({ component: "Table", rows: { path: "/rows" }, caption: { path: "/caption" } });
      const columns = table?.columns as Array<{ label: string; key: string; width?: string }>;
      expect(columns.map((column) => column.key)).toEqual([
        "pos",
        "team",
        "played",
        "won",
        "drawn",
        "lost",
        "gd",
        "points",
      ]);
      // The row's name takes the room left, so a long club name wraps there and nowhere else.
      expect(columns.find((column) => column.key === "team")?.width).toBe("fill");
      expect(recipeOf("table-rows").finalActions).toBeUndefined();
      // Every row carries every column, so no column is drawn empty and the canon refuses none.
      for (const row of rows()) {
        expect(Object.keys(row).toSorted()).toEqual(columns.map((column) => column.key).toSorted());
      }
    });

    it("carries a league that adds up: a full table in order, the zones as pills on their places, a caption", () => {
      const league = rows();
      expect(league).toHaveLength(10);
      const place = (row: Record<string, unknown>) =>
        typeof row.pos === "object" ? (row.pos as { value: number }).value : row.pos;
      expect(league.map(place)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      let goals = 0;
      for (const row of league) {
        const [played, won, drawn, lost, points] = [row.played, row.won, row.drawn, row.lost, row.points] as number[];
        expect(won + drawn + lost, String(row.team)).toBe(played);
        expect(3 * won + drawn, String(row.team)).toBe(points);
        goals += Number(row.gd);
      }
      // Every win is someone's loss and every goal someone's concession.
      expect(league.reduce((sum, row) => sum + (row.won as number), 0)).toBe(
        league.reduce((sum, row) => sum + (row.lost as number), 0),
      );
      expect(goals).toBe(0);
      const points = league.map((row) => row.points as number);
      expect(points).toEqual(points.toSorted((a, b) => b - a));
      expect(league.filter((row) => typeof row.pos === "object").map((row) => row.pos)).toEqual([
        { value: 1, tone: "success" },
        { value: 2, tone: "success" },
        { value: 10, tone: "danger" },
      ]);
      expect(recipeOf("table-rows").data?.caption).toMatch(/^The top two go up and the bottom one goes down/);
    });

    it("fills with any league, its own rows and pills, a display under finalActions: [] with nothing to wait for", () => {
      const four = rows()
        .slice(0, 4)
        .map((row, index) => ({
          ...row,
          pos: index === 0 ? { value: 1, tone: "info" } : index + 1,
          team: `Club ${index + 1}`,
        }));
      for (const finalActions of [undefined, []]) {
        const { record, errors } = show("table-rows", {
          title: "Five-a-side, autumn",
          data: { rows: four },
          ...(finalActions ? { finalActions } : {}),
        });
        expect(errors).toBeUndefined();
        expect([record?.title, record?.summary, record?.finalActions, record?.wait]).toEqual([
          "Five-a-side, autumn",
          undefined,
          [],
          false,
        ]);
        expect(record?.data).toEqual({ rows: four });
        expect(record?.spec.components.find((component) => component.component === "Table")).toMatchObject({
          rows: { path: "/rows" },
        });
      }
    });

    it("reads on a channel as a row a line under its team, every column after its heading", () => {
      const text = lines("table-rows", { data: recipeOf("table-rows").data });
      expect(text).toContain("**1 Harbour Rovers**");
      expect(text).toContain("P: 18 · W: 12 · D: 4 · L: 2 · GD: +26 · Pts: 40");
      expect(text).toContain("**10 Hillside Rangers**");
    });

    it("refuses a row's slip at its pointer: a key no column reads, a column no row carries, a sentence, a list, more rows than a Table takes", () => {
      const league = rows();
      const at = (data: unknown) => (show("table-rows", { data }).errors ?? []).map((error) => error.path);
      expect(at({ rows: [{ ...league[0], club: "Harbour Rovers" }] })).toEqual(["/data/rows/0/club"]);
      expect(at({ rows: league.map(({ gd: _gd, ...row }) => row) })).toEqual(["/data/rows"]);
      expect(
        show("table-rows", { data: { rows: league.map(({ gd: _gd, ...row }) => row) } }).errors?.[0]?.message,
      ).toBe("no row has the key gd, so its column would be empty");
      const sentence = {
        rows: [
          {
            ...league[0],
            team: "Harbour Rovers, who have not lost at home since the spring and look like running away with it",
          },
        ],
      };
      expect(sentence.rows[0].team.length).toBeGreaterThan(LIMITS.maxLabelChars);
      expect(show("table-rows", { data: sentence }).errors?.[0]).toMatchObject({
        path: "/data/rows/0/team",
        hint: expect.stringContaining("a sentence goes in a list of rows, never a table"),
      });
      expect(at({ rows: [{ ...league[0], team: ["Harbour", "Rovers"] }] })).toEqual(["/data/rows/0/team"]);
      const hundredAndOne = Array.from({ length: LIMITS.maxListItems + 1 }, (_, index) => ({
        ...league[3],
        pos: index + 1,
      }));
      expect(show("table-rows", { data: { rows: hundredAndOne } }).errors?.[0]).toMatchObject({
        path: "/data/rows",
        hint: expect.stringContaining("a Table under each heading"),
      });
    });
  });

  describe("bar-chart", () => {
    const points = () => structuredClone(recipeOf("bar-chart").data?.points) as Array<{ label: string; value: number }>;

    it("is one bar Chart under the root, its points, unit, highlight and caption bound, and a display", () => {
      const components = byId("bar-chart");
      expect(components.get("root")?.children).toEqual(["chart"]);
      expect(components.get("chart")).toEqual({
        id: "chart",
        component: "Chart",
        kind: "bar",
        points: { path: "/points" },
        unit: { path: "/unit" },
        highlight: { path: "/highlight" },
        caption: { path: "/caption" },
      });
      expect(recipeOf("bar-chart").finalActions).toBeUndefined();
      // A plain number a bar, the unit beside them, the highlight one of the labels, each label its own.
      const sample = recipeOf("bar-chart").data as {
        points: Array<{ label: string; value: unknown }>;
        unit: string;
        highlight: string;
      };
      expect(sample.points.every((point) => typeof point.value === "number")).toBe(true);
      expect(sample.unit).toBe("£");
      expect(sample.points.map((point) => point.label)).toContain(sample.highlight);
      expect(new Set(sample.points.map((point) => point.label)).size).toBe(sample.points.length);
    });

    it("fills with a poll in votes and no highlight, a display under finalActions: [], read on a channel as a value a line", () => {
      const poll = {
        points: [
          { label: "Thai place", value: 7 },
          { label: "Pizza", value: 5 },
          { label: "Sushi", value: 2 },
        ],
        unit: "votes",
      };
      const { record, errors } = show("bar-chart", { title: "Friday's lunch", data: poll, finalActions: [] });
      expect(errors).toBeUndefined();
      expect([record?.finalActions, record?.wait, record?.data]).toEqual([[], false, poll]);
      expect(lines("bar-chart", { title: "Friday's lunch", data: poll })).toEqual([
        "**Friday's lunch**",
        "",
        "**Thai place: 7 votes**",
        "Pizza: 5 votes",
        "Sushi: 2 votes",
      ]);
    });

    it("refuses at its pointer what a bar chart cannot draw: a value with its unit, a label twice, more bars than it takes", () => {
      const first = (data: unknown) => show("bar-chart", { data }).errors?.[0];
      expect(
        first({
          points: [
            { label: "Rent", value: 1100 },
            { label: "Groceries", value: "£412.50" },
          ],
        }),
      ).toMatchObject({ path: "/data/points/1/value", message: "a point's value is a number" });
      expect(
        first({
          points: [
            { label: "Rent", value: 1100 },
            { label: "Rent", value: 5 },
          ],
        }),
      ).toMatchObject({ path: "/data/points/1/label" });
      const thirteen = Array.from({ length: 13 }, (_, index) => ({ label: `Category ${index + 1}`, value: index }));
      expect(first({ points: thirteen })).toMatchObject({
        path: "/data/points",
        hint: expect.stringContaining("sum the rest into one, or show every row in a Table"),
      });
      expect(first({ ...recipeOf("bar-chart").data, bars: points() })).toMatchObject({ path: "/data/bars" });
    });
  });

  describe("line-chart", () => {
    const sample = () =>
      structuredClone(recipeOf("line-chart").data) as {
        points: Array<{ label: string; value: number }>;
        compare: Array<{ label: string; value: number }>;
      };

    it("is one line Chart under the root, a second series bound under the same labels and named in its legend, and a display", () => {
      const components = byId("line-chart");
      expect(components.get("root")?.children).toEqual(["chart"]);
      expect(components.get("chart")).toEqual({
        id: "chart",
        component: "Chart",
        kind: "line",
        points: { path: "/points" },
        compare: { path: "/compare" },
        series: ["This year", "Last year"],
        unit: { path: "/unit" },
        highlight: { path: "/highlight" },
        caption: { path: "/caption" },
      });
      expect(recipeOf("line-chart").finalActions).toBeUndefined();
      const { points, compare } = sample();
      expect(compare.map((point) => point.label)).toEqual(points.map((point) => point.label));
      // The vary line says the legend's names, since a fill keeps them.
      expect(recipeOf("line-chart").vary).toMatch(
        /compare is the line its legend calls Last year, so for another pair send the components with series renamed\.$/,
      );
      expect(recipeOf("line-chart").vary).toMatch(/for one line leave compare out/);
    });

    it("draws both lines as the sample has them, read on a channel point by point with both values", () => {
      const text = lines("line-chart", { data: recipeOf("line-chart").data });
      expect(text).toContain("**Jan: This year 412 kWh, Last year 448 kWh**");
      expect(text).toContain("Sep: This year 236 kWh, Last year 258 kWh");
    });

    it("fills one line with compare left out: no second line and no legend, and a display under finalActions: []", () => {
      const { points } = sample();
      const weeks = points.slice(0, 6).map((point, index) => ({ label: `W${index + 1}`, value: point.value }));
      const { record, errors } = show("line-chart", {
        title: "Price per week",
        data: { points: weeks, unit: "£" },
        finalActions: [],
      });
      expect(errors).toBeUndefined();
      expect([record?.finalActions, record?.wait]).toEqual([[], false]);
      expect(record?.data).not.toHaveProperty("compare");
      const text = lines("line-chart", { title: "Price per week", data: { points: weeks, unit: "£" } });
      // The highest in bold, as a channel reads any chart.
      expect(text).toEqual([
        "**Price per week**",
        "",
        ...weeks.map((week, index) => (index === 0 ? `**W1: £${week.value}**` : `${week.label}: £${week.value}`)),
      ]);
      expect(text.join("\n")).not.toMatch(/This year|Last year/);
    });

    it("takes a second line with gaps, a label it has no value for left out", () => {
      const { points, compare } = sample();
      const text = lines("line-chart", { data: { points, compare: compare.slice(0, 4), unit: "kWh" } });
      expect(text).toContain("Apr: This year 270 kWh, Last year 296 kWh");
      expect(text).toContain("May: This year 225 kWh");
    });

    it("refuses at its pointer a second line that is not under the first's labels, in order, and more points than a line takes", () => {
      const { points } = sample();
      const first = (data: unknown) => show("line-chart", { data }).errors?.[0];
      expect(first({ points, compare: [{ label: "Okt", value: 1 }] })).toMatchObject({
        path: "/data/compare/0/label",
        message: "points has no point labelled Okt",
      });
      expect(
        first({
          points,
          compare: [
            { label: "Mar", value: 1 },
            { label: "Feb", value: 2 },
          ],
        }),
      ).toMatchObject({ path: "/data/compare/1/label", message: "Feb is out of points' order, or taken twice" });
      const sixtyOne = Array.from({ length: 61 }, (_, index) => ({ label: `D${index + 1}`, value: index }));
      expect(first({ points: sixtyOne })).toMatchObject({
        path: "/data/points",
        hint: expect.stringContaining("take a coarser step"),
      });
    });
  });
});

describe("finding a recipe", () => {
  it("returns a copy by name, so a caller's change never reaches the set", () => {
    const first = getRecipe("one-tap");
    expect(first?.name).toBe("one-tap");
    first!.components.length = 0;
    expect(getRecipe("one-tap")?.components.length).toBeGreaterThan(0);
    expect(getRecipe(" one-tap ")?.name).toBe("one-tap");
  });

  it("knows nothing by a path, a file name or a name that is not in the set", () => {
    for (const name of [
      "../recipes/one-tap",
      "one-tap.json",
      "/etc/passwd",
      "..",
      "",
      "ONE-TAP",
      "__proto__",
      "constructor",
    ]) {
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
    hint: "a greeting",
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
      [{ ...good, hint: undefined }, /\/hint: must be one line of at most 49 characters/],
      [{ ...good, hint: "x".repeat(RECIPE_HINT_MAX_CHARS + 1) }, /\/hint: must be one line/],
      [{ ...good, hint: "two\nlines" }, /\/hint: must be one line/],
      [{ ...good, vary: "x".repeat(RECIPE_LINE_MAX_CHARS + 1) }, /\/vary: must be one line/],
      [{ ...good, spec: { components: [] } }, /\/spec: not a recipe field/],
      // The interim `shape` field (lane cards-steering, round 23) gave way to `hint` (DECISIONS 75).
      [{ ...good, shape: "a greeting" }, /\/shape: not a recipe field/],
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

describe("a card about one thing with a page opens it (DECISIONS 74, lane cards-clickable)", () => {
  const components = (name: string) =>
    new Map((getRecipe(name)?.components ?? []).map((component) => [component.id, component]));
  const isHttps = (value: unknown) => typeof value === "string" && /^https:\/\/[^/]+\.[a-z]+\//.test(value);

  it("product-tiles: each product's card opens the product's page, its link to the shop kept", () => {
    const parts = components("product-tiles");
    expect(parts.get("product")).toMatchObject({ component: "Card", href: { path: "href" } });
    expect(parts.get("product-link")).toMatchObject({ component: "Link", href: { path: "href" } });
    const products = getRecipe("product-tiles")?.data?.products as Array<{ href?: unknown }>;
    expect(products.length).toBeGreaterThan(1);
    for (const product of products) {
      expect(isHttps(product.href), String(product.href)).toBe(true);
    }
  });

  it("tabbed-detail: each stay's card opens the stay's page, its link kept", () => {
    const parts = components("tabbed-detail");
    const stays = getRecipe("tabbed-detail")?.data?.stays as Array<{ href?: unknown }>;
    stays.forEach((stay, index) => {
      expect(parts.get(`stay${index + 1}-card`)).toMatchObject({
        component: "Card",
        href: { path: `/stays/${index}/href` },
      });
      expect(parts.get(`stay${index + 1}-link`)).toMatchObject({
        component: "Link",
        href: { path: `/stays/${index}/href` },
      });
      expect(isHttps(stay.href)).toBe(true);
    });
  });

  it("is never on a choice's option: rows-that-open, picture-tiles and the other pickers keep their rows as options, each with its link", () => {
    for (const recipe of listRecipes()) {
      const parts = new Map(recipe.components.map((component) => [component.id, component]));
      const within = (id: string, seen = new Set<string>()): RecipeComponent[] => {
        const component = parts.get(id);
        if (!component || seen.has(id)) {
          return [];
        }
        seen.add(id);
        const ids = [
          ...(Array.isArray(component.children) ? (component.children as string[]) : []),
          ...(component.children && !Array.isArray(component.children)
            ? [(component.children as { componentId: string }).componentId]
            : []),
          ...(component.detail ? [(component.detail as { componentId: string }).componentId] : []),
          ...(typeof component.child === "string" ? [component.child] : []),
        ];
        return [component, ...ids.flatMap((child) => within(child, seen))];
      };
      for (const pick of recipe.components.filter((component) => component.component === "ChoiceCards")) {
        const linked = within(pick.id).filter(
          (component) => component.component === "Card" && component.href !== undefined,
        );
        expect(linked.map((component) => `${recipe.name}/${component.id}`)).toEqual([]);
      }
    }
    // A choice's row is not a Card: the rows-that-open and picture-tiles rows open nothing, and their link is the way to the page.
    for (const name of ["rows-that-open", "picture-tiles"]) {
      expect(getRecipe(name)?.components.some((component) => component.component === "Card")).toBe(false);
    }
  });
});

describe("what opens under a row (DECISIONS 79, lane cards-row-details)", () => {
  /** The recipes that open something under a row: a Disclosure in the row, or a pick's detail under the picked row. */
  const opening = () =>
    listRecipes().flatMap((recipe) => [
      ...recipe.components
        .filter((component) => component.component === "Disclosure")
        .map((component) => ({ recipe: recipe.name, kind: "Disclosure", component })),
      ...recipe.components
        .filter((component) => component.detail !== undefined)
        .map((component) => ({ recipe: recipe.name, kind: "detail", component })),
    ]);

  it("is route-rows' disclosure and rows-that-open's detail, and nothing else in the set", () => {
    // picture-tiles, spec-table, sections and method-card draw everything they have on the row itself.
    expect(opening().map(({ recipe, kind }) => `${recipe}: ${kind}`)).toEqual([
      "route-rows: Disclosure",
      "rows-that-open: detail",
    ]);
  });

  it("a disclosure's words are bound to detailsLabel, so a fill gives it the data's words, else Details, else nothing", () => {
    for (const { recipe, component } of opening().filter(({ kind }) => kind === "Disclosure")) {
      expect(component.summary, recipe).toEqual({ path: DETAILS_LABEL_KEY });
      expect(getRecipe(recipe)?.vary, recipe).toMatch(new RegExp(`under ${DETAILS_LABEL_KEY}, else Details`));
    }
  });
});
