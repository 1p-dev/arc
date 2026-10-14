import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../../easy-db/database.js";
import type { LocatedError } from "../types.js";
import { VAULT_DATA_KEY } from "../validate.js";
import { fillRecipe, sampleKeysLine } from "./fill.js";
import { type Recipe, type RecipeComponent, recipeNames, recipeProblems } from "./index.js";
import { renamedRecipe, retiredRecipe } from "./renames.js";

/**
 * The recipes agents save for their own project (planning/ui-cards DECISIONS 100).
 *
 * A saved recipe is a bundled recipe file's shape (`index.ts`: name, hint, when, vary, title, summary, components,
 * data, finalActions, and never a skill), one row per project and name in `ui_recipes`. `ui_show` makes one from a
 * card it shows with `save: { name, hint }` (`recipeFromCard`), checks it as a bundled recipe is checked
 * (`recipeProblems`, the canon build, a fill with its own data that builds) and refuses a name a bundled recipe, a
 * skill's recipe, an old name or a retired one holds. Saving over a name replaces it. No versions, history, sharing
 * or delete in this stage.
 *
 * SCOPE. Every read and write binds the project, which the caller resolves from the chat (never from a tool's
 * arguments); there is no read by name alone. The rows go with their project (`ON DELETE CASCADE`).
 *
 * THE MAP. The Cards section lists a project's saved recipes on every turn and `ui_show` looks them up, so each
 * project's set is held in memory: loaded with one SELECT on first use, dropped after a save in that project commits,
 * and loaded again on the next use. A row that does not parse or check is skipped with a warning. A new connection
 * (a test, a restore) empties the map.
 *
 * SHADOWING. A bundled recipe wins its name. A later release may ship a recipe under a name a project already saved
 * (or make it an old or retired name); that saved recipe is then listed as `saved-<name>` and fetched by it, so it
 * never just disappears, while the bare name is the bundled recipe's because `ui_show` asks the bundled set first. No
 * save takes the `saved-` prefix, so that name is free.
 *
 * The DDL has one owner, this module: migration `2026-10-14-ui-recipes` and the first use on a connection both run
 * it, and `IF NOT EXISTS` makes the second a no-op.
 */

export const UI_RECIPES_TABLE = "ui_recipes";

/** Every column, in table order; the migration's `verify` reads this list. */
export const UI_RECIPES_COLUMNS = ["project_id", "name", "recipe_json", "created_at", "updated_at"] as const;

export const UI_RECIPES_DDL = `
  CREATE TABLE IF NOT EXISTS ${UI_RECIPES_TABLE} (
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    recipe_json TEXT NOT NULL CHECK (json_valid(recipe_json)),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (project_id, name)
  );
`;

/** The most recipes one project saves: the hard stop (DECISIONS 100). */
export const SAVED_RECIPES_MAX = 50;

/** The most bytes of one saved recipe, as its JSON. */
export const SAVED_RECIPE_MAX_BYTES = 64 * 1024;

/** What a saved recipe is listed and fetched as when a bundled recipe has taken its name. */
export const SHADOWED_PREFIX = "saved-";

export function ensureUiRecipesTable(db: DatabaseSync): void {
  db.exec(UI_RECIPES_DDL);
}

/** Does the table exist with every column, and its rows go with their project? Answered from the schema. */
export function uiRecipesTableMatches(db: DatabaseSync): boolean {
  const columns = new Set((db.prepare(`PRAGMA table_info(${UI_RECIPES_TABLE})`).all() as Array<{ name: string }>).map((row) => row.name));
  if (!UI_RECIPES_COLUMNS.every((column) => columns.has(column))) {
    return false;
  }
  const keys = db.prepare(`PRAGMA foreign_key_list(${UI_RECIPES_TABLE})`).all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
  return keys.some((key) => key.table === "projects" && key.from === "project_id" && key.to === "id" && key.on_delete.toUpperCase() === "CASCADE");
}

// ── The connection and the map ─────────────────────────────────────────────

/** Each project's saved recipes, by the name they were saved under. */
const byProject = new Map<string, ReadonlyMap<string, Recipe>>();
let connection: DatabaseSync | null = null;

/** The main db, its table in place; a new connection empties the map, which held the old one's rows. */
function database(): DatabaseSync {
  const db = getEasyDb();
  if (db !== connection) {
    ensureUiRecipesTable(db);
    byProject.clear();
    connection = db;
  }
  return db;
}

/** Why a saved recipe cannot have this name now, or null: a bundled or skill recipe's, an old name, a retired one. */
function nameTaken(name: string): string | null {
  if (recipeNames().includes(name)) {
    return `"${name}" is a bundled recipe's name`;
  }
  const renamed = renamedRecipe(name);
  if (renamed) {
    return `"${name}" is the old name of the bundled "${renamed}"`;
  }
  return retiredRecipe(name) ? `"${name}" is a retired recipe's name` : null;
}

function load(db: DatabaseSync, projectId: string): ReadonlyMap<string, Recipe> {
  const rows = db.prepare(`SELECT name, recipe_json FROM ${UI_RECIPES_TABLE} WHERE project_id = ? ORDER BY name`).all(projectId) as Array<{
    name: string;
    recipe_json: string;
  }>;
  const set = new Map<string, Recipe>();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.recipe_json);
    } catch {
      console.warn(`[ui-cards] saved recipe "${row.name}" of project ${projectId} is not readable JSON; skipped`);
      continue;
    }
    const problems = recipeProblems(parsed, row.name);
    if (problems.length > 0) {
      console.warn(`[ui-cards] saved recipe "${row.name}" of project ${projectId} is skipped: ${problems.join("; ")}`);
      continue;
    }
    set.set(row.name, parsed as Recipe);
  }
  return set;
}

/** The name a saved recipe is listed and fetched under: its own, or `saved-<name>` once a bundled recipe has taken it. */
function listedName(name: string): string {
  return nameTaken(name) ? `${SHADOWED_PREFIX}${name}` : name;
}

/** The project's saved recipes, from memory, loaded on first use. Throws when the db cannot be read. */
function savedSet(projectId: string): ReadonlyMap<string, Recipe> {
  const db = database();
  let set = byProject.get(projectId);
  if (!set) {
    set = load(db, projectId);
    byProject.set(projectId, set);
  }
  return set;
}

/**
 * A project's saved recipe by name, named as it is listed, a copy the caller may change, or undefined. A shadowed
 * one is found by its `saved-<name>`; its bare name is the bundled recipe's, which the caller asks first.
 */
export function savedRecipe(projectId: string, name: string): Recipe | undefined {
  const asked = name.trim();
  const unprefixed = asked.startsWith(SHADOWED_PREFIX) ? asked.slice(SHADOWED_PREFIX.length) : null;
  const recipe = savedSet(projectId).get(unprefixed !== null && nameTaken(unprefixed) ? unprefixed : asked);
  return recipe ? { ...structuredClone(recipe), name: listedName(recipe.name) } : undefined;
}

/** The names a project's saved recipes are listed under, in the order of the names they were saved under. */
export function savedRecipeNames(projectId: string): string[] {
  return [...savedSet(projectId).keys()].map(listedName);
}

/** The name and hint of each of a project's saved recipes: what the Cards section lists after the bundled ones. */
export function savedRecipeHints(projectId: string): Array<{ name: string; hint: string }> {
  return [...savedSet(projectId).values()].map((recipe) => ({ name: listedName(recipe.name), hint: recipe.hint }));
}

/** Empty the map (tests). */
export function resetSavedRecipes(): void {
  byProject.clear();
  connection = null;
}

// ── Making and checking a saved recipe ─────────────────────────────────────

/** The card `ui_show` shows, as its build stored it: the part a recipe keeps. */
export type ShownCard = {
  title: string;
  summary?: string;
  spec: { components: unknown[] };
  data: Record<string, unknown>;
  finalActions: readonly string[];
};

/**
 * A shown card as a recipe under `name`: its title, summary, components, data without `__vault` and final actions;
 * `when` from the hint, and `vary` the sample's keys as a bundled recipe's fill line names them.
 */
export function recipeFromCard(card: ShownCard, save: { name: string; hint: string }): Recipe {
  const data = { ...card.data };
  delete data[VAULT_DATA_KEY];
  const keys = sampleKeysLine(data);
  return {
    name: save.name,
    hint: save.hint,
    when: save.hint,
    vary: keys ? `Fill: data shaped like the sample (${keys}).` : "Fill: data shaped like the sample.",
    title: card.title,
    ...(card.summary ? { summary: card.summary } : {}),
    components: card.spec.components as RecipeComponent[],
    data,
    ...(card.finalActions.length > 0 ? { finalActions: [...card.finalActions] } : {}),
  };
}

/** `ui_show`'s own build over a card's arguments: whether it builds, and why not. */
export type RecipeBuildCheck = (args: Record<string, unknown>) => { ok: true } | { ok: false; errors: LocatedError[] };

const firstError = (errors: readonly LocatedError[]) => (errors[0] ? `${errors[0].path} ${errors[0].message}` : "it does not build");

/** Why `recipe` cannot be saved, or null: the checks a bundled recipe passes, and a name no other recipe holds. */
function savedRecipeProblem(recipe: Recipe, json: string, build: RecipeBuildCheck): string | null {
  const name = typeof recipe.name === "string" ? recipe.name : "";
  if (name.startsWith(SHADOWED_PREFIX)) {
    return `a name starting "${SHADOWED_PREFIX}" is kept for a saved recipe a bundled one has taken the name of`;
  }
  const taken = nameTaken(name);
  if (taken) {
    return `${taken}; choose another`;
  }
  const problems = recipeProblems(recipe, name);
  if (problems.length > 0) {
    return problems.join("; ");
  }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > SAVED_RECIPE_MAX_BYTES) {
    return `the recipe is ${bytes} bytes; the limit is ${SAVED_RECIPE_MAX_BYTES}`;
  }
  const card = {
    title: recipe.title,
    ...(recipe.summary ? { summary: recipe.summary } : {}),
    components: recipe.components,
    ...(recipe.data ? { data: recipe.data } : {}),
    ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
  };
  const built = build(card);
  if (!built.ok) {
    return `it does not build: ${firstError(built.errors)}`;
  }
  const filled = fillRecipe(recipe, { recipe: name, data: recipe.data });
  const refilled = filled.ok ? build(filled.show) : filled;
  if (!refilled.ok) {
    return `it cannot be filled with its own data: ${firstError(refilled.errors)}`;
  }
  return null;
}

export type SaveRecipeOutcome = { ok: true; replaced: boolean } | { ok: false; reason: string };

/**
 * Save `recipe` in the project, replacing one of its name, after the checks; the cap is counted in the write's own
 * transaction. The project's set in memory is dropped once it commits, so the next read loads it again.
 */
export function saveRecipe(params: { projectId: string; recipe: Recipe; build: RecipeBuildCheck; now: () => number }): SaveRecipeOutcome {
  const { projectId, recipe } = params;
  const json = JSON.stringify(recipe);
  const problem = savedRecipeProblem(recipe, json, params.build);
  if (problem) {
    return { ok: false, reason: problem };
  }
  const db = database();
  const at = new Date(params.now()).toISOString();
  db.exec("BEGIN IMMEDIATE");
  let outcome: SaveRecipeOutcome;
  try {
    const exists = db.prepare(`SELECT 1 FROM ${UI_RECIPES_TABLE} WHERE project_id = ? AND name = ?`).get(projectId, recipe.name) !== undefined;
    const count = (db.prepare(`SELECT count(*) AS n FROM ${UI_RECIPES_TABLE} WHERE project_id = ?`).get(projectId) as { n: number }).n;
    if (!exists && count >= SAVED_RECIPES_MAX) {
      outcome = { ok: false, reason: `this project has ${count} saved recipes, the most it keeps; save over one of them instead` };
    } else {
      db.prepare(
        `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, name) DO UPDATE SET recipe_json = excluded.recipe_json, updated_at = excluded.updated_at`,
      ).run(projectId, recipe.name, json, at, at);
      outcome = { ok: true, replaced: exists };
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (outcome.ok) {
    byProject.delete(projectId);
  }
  return outcome;
}
