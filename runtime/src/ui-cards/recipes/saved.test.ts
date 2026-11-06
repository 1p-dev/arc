/**
 * The recipes agents save for their own project (private-repo/1p/plans/ui-cards/ DECISIONS 100), over a real main db made by the
 * real migrator, with projects made and deleted by the real project store: the scope, the caps, the names a save may
 * not take, the map in memory, the cascade, the shadowing of a name a bundled recipe takes later, and the checks a
 * bundled recipe passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createProject, deleteProject } from "../../projects/store.js";
import { sampleKeysLine } from "./fill.js";
import { getRecipe, RECIPE_HINT_MAX_CHARS, RECIPE_LINE_MAX_CHARS, recipeProblems } from "./index.js";
import {
  ensureUiRecipesTable,
  recipeFromCard,
  SAVED_RECIPE_MAX_BYTES,
  SAVED_RECIPES_MAX,
  saveRecipe,
  savedRecipe,
  savedRecipeHints,
  savedRecipeNames,
  UI_RECIPES_TABLE,
} from "./saved.js";
import { cardFrom, closeSavedRecipesDb, openSavedRecipesDb, saveFrom, testBuildCheck } from "./saved.test-helpers.js";

let projectA: string;
let projectB: string;

beforeEach(() => {
  openSavedRecipesDb();
  projectA = createProject({ name: "Alpha" }).id;
  projectB = createProject({ name: "Bravo" }).id;
});

afterEach(() => {
  closeSavedRecipesDb();
  vi.restoreAllMocks();
});

const rowsOf = (projectId: string) =>
  (
    getPlayerOneDb()
      .prepare(`SELECT name FROM ${UI_RECIPES_TABLE} WHERE project_id = ? ORDER BY name`)
      .all(projectId) as Array<{ name: string }>
  ).map((row) => row.name);

/** A row written past the store, as a restore or a later release would leave it. */
const writeRow = (projectId: string, name: string, recipe: unknown) =>
  getPlayerOneDb()
    .prepare(
      `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES (?, ?, ?, 't', 't')`,
    )
    .run(projectId, name, JSON.stringify(recipe));

const composed = (name: string, hint = "team numbers by week") => recipeFromCard(cardFrom("figures"), { name, hint });

describe("a saved recipe", () => {
  it("is the card it was made from, in a bundled recipe file's shape: when from the hint, vary naming the sample's keys, no skill", () => {
    const card = cardFrom("figures");
    const recipe = recipeFromCard(card, { name: "team-figures", hint: "team numbers by week" });
    expect(recipe).toEqual({
      name: "team-figures",
      hint: "team numbers by week",
      when: "team numbers by week",
      vary: `Fill: data shaped like the sample (${sampleKeysLine(card.data)}).`,
      title: card.title,
      summary: card.summary,
      components: card.spec.components,
      data: card.data,
    });
    expect(recipeProblems(recipe, "team-figures")).toEqual([]);
    // A card that waits keeps its final actions.
    expect(recipeFromCard(cardFrom("pick-one"), { name: "a-time", hint: "a time" }).finalActions).toEqual(
      getRecipe("pick-one")?.finalActions,
    );
  });

  it("makes what the agent gives fit rather than refuse it: the name a slug, the hint cut at a word, each else the title", () => {
    const card = cardFrom("figures");
    const made = recipeFromCard(card, {
      name: "  Café Team: Figures (weekly)! ",
      hint: "the bakery's numbers by week,\nwith the change against the week before and a note",
    });
    expect(made.name).toBe("cafe-team-figures-weekly");
    expect(made.hint).toBe("the bakery's numbers by week, with the change");
    expect(made.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(made.when).toBe(made.hint);
    expect(
      recipeFromCard(card, { name: "2026 Q3 figures, all of them, every team and every single week", hint: "numbers" })
        .name,
    ).toBe("q3-figures-all-of-them-every-team-and-ev");
    expect(recipeFromCard(card, {})).toMatchObject({ name: "this-week-at-the-bakery", hint: card.title });
    expect(recipeProblems(made, made.name)).toEqual([]);
  });

  it("cuts a long vary line with an ellipsis, so a big card's recipe still checks", () => {
    const card = cardFrom("figures");
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`a-long-sample-key-${index}`, "value"]));
    const made = recipeFromCard({ ...card, data: { ...card.data, ...wide } }, { name: "wide", hint: "a wide card" });
    expect(made.vary.length).toBe(RECIPE_LINE_MAX_CHARS);
    expect(made.vary.endsWith("…).")).toBe(true);
    expect(recipeProblems(made, "wide")).toEqual([]);
  });

  it("leaves __vault out of its data and keeps a vault field's persist", () => {
    const card = cardFrom("fields");
    const recipe = recipeFromCard(
      { ...card, data: { ...card.data, __vault: { token: "x" } } },
      { name: "connect", hint: "an account to connect" },
    );
    expect(recipe.data).toEqual(card.data);
    expect(recipe.data).not.toHaveProperty("__vault");
    expect(JSON.stringify(recipe.components)).toBe(JSON.stringify(card.spec.components));
  });

  it("is saved in its project and served back by name, a copy the caller may change", () => {
    expect(saveFrom(projectA, "team-figures", "team numbers by week")).toEqual({ ok: true, replaced: false });
    const served = savedRecipe(projectA, "team-figures");
    expect(served).toEqual(composed("team-figures"));
    served!.components.length = 0;
    expect(savedRecipe(projectA, "team-figures")?.components.length).toBeGreaterThan(0);
    expect(savedRecipeHints(projectA)).toEqual([{ name: "team-figures", hint: "team numbers by week" }]);
  });

  it("replaces the one of its name, the row kept once", () => {
    saveFrom(projectA, "team-figures", "team numbers by week");
    expect(saveFrom(projectA, "team-figures", "a team's week", "progress")).toEqual({ ok: true, replaced: true });
    expect(rowsOf(projectA)).toEqual(["team-figures"]);
    expect(savedRecipe(projectA, "team-figures")?.hint).toBe("a team's week");
    expect(savedRecipe(projectA, "team-figures")?.components).toEqual(getRecipe("progress")?.components);
  });
});

describe("scope: one project's recipes are its own", () => {
  it("never shows A's recipes to B, and keeps the same name apart in each", () => {
    saveFrom(projectA, "team-figures", "team numbers by week");
    expect(savedRecipeNames(projectB)).toEqual([]);
    expect(savedRecipe(projectB, "team-figures")).toBeUndefined();
    expect(savedRecipeHints(projectB)).toEqual([]);

    saveFrom(projectB, "team-figures", "a team's week", "progress");
    expect(savedRecipe(projectA, "team-figures")?.hint).toBe("team numbers by week");
    expect(savedRecipe(projectB, "team-figures")?.hint).toBe("a team's week");
    expect(rowsOf(projectA)).toEqual(["team-figures"]);
    expect(rowsOf(projectB)).toEqual(["team-figures"]);
  });

  it("goes with its project: deleting a project removes its rows and leaves the others", () => {
    saveFrom(projectA, "team-figures", "team numbers by week");
    saveFrom(projectA, "team-progress", "a team's week", "progress");
    saveFrom(projectB, "team-figures", "team numbers by week");
    deleteProject(projectA);
    expect(rowsOf(projectA)).toEqual([]);
    expect(rowsOf(projectB)).toEqual(["team-figures"]);
  });
});

describe("caps", () => {
  it(`keeps at most ${SAVED_RECIPES_MAX} a project: the next is refused, saving over one still replaces it, and another project is not counted`, () => {
    for (let index = 0; index < SAVED_RECIPES_MAX; index += 1) {
      expect(saveFrom(projectA, `card-${index}`, "a card"), `card-${index}`).toEqual({ ok: true, replaced: false });
    }
    const refused = saveFrom(projectA, "one-more", "a card");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain(`has ${SAVED_RECIPES_MAX} saved recipes`);
    expect(rowsOf(projectA)).toHaveLength(SAVED_RECIPES_MAX);
    expect(rowsOf(projectA)).not.toContain("one-more");
    expect(saveFrom(projectA, "card-7", "another card")).toEqual({ ok: true, replaced: true });
    expect(saveFrom(projectB, "one-more", "a card")).toEqual({ ok: true, replaced: false });
  });

  it(`refuses a recipe over ${SAVED_RECIPE_MAX_BYTES} bytes, before anything else is asked of it`, () => {
    const big = composed("big-figures");
    big.data = { ...big.data, notes: "x".repeat(SAVED_RECIPE_MAX_BYTES) };
    const outcome = saveRecipe({ projectId: projectA, recipe: big, build: testBuildCheck, now: () => 0 });
    expect(outcome).toEqual({
      ok: false,
      reason: `the recipe is ${Buffer.byteLength(JSON.stringify(big))} bytes; the limit is ${SAVED_RECIPE_MAX_BYTES}`,
    });
    expect(rowsOf(projectA)).toEqual([]);
  });
});

describe("names a save may not take", () => {
  const refusal = (name: string) => {
    const outcome = saveRecipe({ projectId: projectA, recipe: composed(name), build: testBuildCheck, now: () => 0 });
    return outcome.ok ? null : outcome.reason;
  };

  it("refuses a bundled recipe's name, a skill recipe's, an old name and a retired one, and writes nothing", () => {
    expect(refusal("picture-tiles")).toBe('"picture-tiles" is a bundled recipe\'s name; choose another');
    expect(refusal("flip-cards")).toBe('"flip-cards" is a bundled recipe\'s name; choose another');
    expect(refusal("stays")).toMatch(/^"stays" is the old name of the bundled "[a-z-]+"; choose another$/);
    expect(refusal("fanned-cards")).toBe('"fanned-cards" is a retired recipe\'s name; choose another');
    expect(refusal("deck")).toBe('"deck" is a retired recipe\'s name; choose another');
    expect(rowsOf(projectA)).toEqual([]);
  });

  it("keeps the saved- prefix for the shadowed, and takes any other name as its slug", () => {
    expect(refusal("saved-figures")).toBe(
      '"saved-figures" starts with "saved-", kept for shadowed recipes; choose another',
    );
    expect(refusal("Team Figures")).toBeNull();
    expect(rowsOf(projectA)).toEqual(["team-figures"]);
  });
});

describe("the checks a bundled recipe passes", () => {
  it("refuses a recipe the canon build refuses, through its fill", () => {
    const broken = composed("broken");
    broken.components = [...broken.components, { id: "odd", component: "Marquee" }];
    const outcome = saveRecipe({ projectId: projectA, recipe: broken, build: testBuildCheck, now: () => 0 });
    expect(!outcome.ok && outcome.reason).toMatch(/^it cannot be filled with its own data: .*Marquee/);
    expect(rowsOf(projectA)).toEqual([]);
  });

  it("refuses a recipe that its own data cannot fill", () => {
    const unfillable = composed("no-words");
    unfillable.components = [
      { id: "root", component: "Column", children: ["go"] },
      { id: "go", component: "Button", label: { path: "/go" }, action: { event: { name: "go" } } },
    ];
    unfillable.data = {};
    const outcome = saveRecipe({ projectId: projectA, recipe: unfillable, build: testBuildCheck, now: () => 0 });
    expect(!outcome.ok && outcome.reason).toMatch(/^it cannot be filled with its own data: /);
    expect(rowsOf(projectA)).toEqual([]);
  });
});

describe("the map in memory", () => {
  it("serves a project's set from memory until a save in that project drops it, and a save in another leaves it", () => {
    saveFrom(projectA, "team-figures", "team numbers by week");
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    // Written past the store: memory does not see it.
    writeRow(projectA, "team-extra", composed("team-extra"));
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    // A save in B drops B's set only.
    saveFrom(projectB, "team-figures", "team numbers by week");
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    // A save in A drops A's: the next read loads every row.
    saveFrom(projectA, "team-progress", "a team's week", "progress");
    expect(savedRecipeNames(projectA)).toEqual(["team-extra", "team-figures", "team-progress"]);
  });

  it("is empty, with a warning, when it cannot be read, and reads again on the next use", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // B's read takes the connection, which puts the table in place once; then it goes.
    expect(savedRecipeNames(projectB)).toEqual([]);
    getPlayerOneDb().exec(`DROP TABLE ${UI_RECIPES_TABLE}`);
    expect(savedRecipeHints(projectA)).toEqual([]);
    expect(savedRecipe(projectA, "team-figures")).toBeUndefined();
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("the saved recipes could not be read");
    ensureUiRecipesTable(getPlayerOneDb());
    writeRow(projectA, "team-figures", composed("team-figures"));
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
  });

  it("skips a row that does not parse or check, with a warning, and serves the rest", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeRow(projectA, "not-a-recipe", { name: "not-a-recipe" });
    writeRow(projectA, "team-figures", composed("team-figures"));
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain('saved recipe "not-a-recipe"');
  });
});

describe("a name a bundled recipe takes later", () => {
  it("lists the saved one as saved-<name> and finds it by that name; the bare name, retired or bundled, never finds it", () => {
    // A row a project saved before a release shipped (or renamed, or retired) a recipe of that name.
    writeRow(projectA, "picture-tiles", { ...composed("picture-tiles"), hint: "our own tiles" });
    writeRow(projectA, "stays", { ...composed("stays"), hint: "our own stays" });
    writeRow(projectA, "deck", { ...composed("deck"), hint: "our own deck" });
    expect(savedRecipeNames(projectA)).toEqual(["saved-deck", "saved-picture-tiles", "saved-stays"]);
    expect(savedRecipeHints(projectA)).toEqual([
      { name: "saved-deck", hint: "our own deck" },
      { name: "saved-picture-tiles", hint: "our own tiles" },
      { name: "saved-stays", hint: "our own stays" },
    ]);
    const shadowed = savedRecipe(projectA, "saved-picture-tiles");
    expect(shadowed?.name).toBe("saved-picture-tiles");
    expect(shadowed?.hint).toBe("our own tiles");
    expect(shadowed?.components).toEqual(cardFrom("figures").spec.components);
    expect(savedRecipe(projectA, "saved-team-figures")).toBeUndefined();
    for (const bare of ["picture-tiles", "stays", "deck", "Deck"]) {
      expect(savedRecipe(projectA, bare), bare).toBeUndefined();
    }
    expect(savedRecipe(projectA, "saved-deck")?.hint).toBe("our own deck");
  });
});
