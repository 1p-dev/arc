import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import type { LocatedError } from "../types.js";
import { VAULT_DATA_KEY } from "../validate.js";
import { fillRecipe, sampleKeysLine } from "./fill.js";
import {
  RECIPE_HINT_MAX_CHARS,
  RECIPE_LINE_MAX_CHARS,
  type Recipe,
  type RecipeComponent,
  recipeNames,
  recipeProblems,
} from "./index.js";
import { renamedRecipe, retiredRecipe } from "./renames.js";

/**
 * The recipes agents save for their own project (private-repo/1p/plans/ui-cards/ DECISIONS 100): a bundled recipe file's shape
 * (`index.ts`, never a skill), one row per project and name in `ui_recipes`. `ui_show` makes one from a card it shows
 * with `save: { name, hint }` (`recipeFromCard`) and saves it (`saveRecipe`): checked as a bundled recipe is
 * (`recipeProblems`, then a fill with its own data that builds), refused under a name a bundled, skill, old or retired
 * recipe holds, replacing one of its own name. No versions, history, sharing or delete in this stage.
 *
 * SCOPE. Every read and write binds the project, which the caller takes from the chat, never from a tool's
 * arguments. The rows go with their project (`ON DELETE CASCADE`).
 *
 * THE MAP. Each project's set is held in memory, loaded with one SELECT on first use and dropped when a save in that
 * project commits. A row that does not parse or check is skipped, and a set that cannot be read is empty, each with a
 * warning, so no reader has to catch. A new connection (a test, a restore) empties the map.
 *
 * SHADOWING. A bundled recipe wins its name. When a later release ships (or renames, or retires) a name a project
 * saved, that recipe is listed as `saved-<name>` and fetched by it, so it never just disappears; its bare name never
 * answers with the saved row. No save takes the `saved-` prefix.
 *
 * The DDL has one owner, this module: migration `2026-10-14-ui-recipes` and the first use on a connection run it.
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

/** The most recipes one project saves, and the most bytes of one (DECISIONS 100). */
export const SAVED_RECIPES_MAX = 50;
export const SAVED_RECIPE_MAX_BYTES = 64 * 1024;

/** What a saved recipe is listed and fetched as once a bundled recipe has taken its name. */
export const SHADOWED_PREFIX = "saved-";

export function ensureUiRecipesTable(db: DatabaseSync): void {
  db.exec(UI_RECIPES_DDL);
}

/** Does the table exist with every column, and its rows go with their project? Answered from the schema. */
export function uiRecipesTableMatches(db: DatabaseSync): boolean {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${UI_RECIPES_TABLE})`).all() as Array<{ name: string }>).map((row) => row.name),
  );
  const keys = db.prepare(`PRAGMA foreign_key_list(${UI_RECIPES_TABLE})`).all() as Array<{
    table: string;
    from: string;
    to: string;
    on_delete: string;
  }>;
  return (
    UI_RECIPES_COLUMNS.every((column) => columns.has(column)) &&
    keys.some(
      (key) =>
        key.table === "projects" &&
        key.from === "project_id" &&
        key.to === "id" &&
        key.on_delete.toUpperCase() === "CASCADE",
    )
  );
}

// ── The map ────────────────────────────────────────────────────────────────

/** Each project's saved recipes, by the name they were saved under. */
const byProject = new Map<string, ReadonlyMap<string, Recipe>>();
let connection: DatabaseSync | null = null;

/** The main db, its table in place; a new connection empties the map, which held the old one's rows. */
function database(): DatabaseSync {
  const db = getPlayerOneDb();
  if (db !== connection) {
    ensureUiRecipesTable(db);
    byProject.clear();
    connection = db;
  }
  return db;
}

/** Why a saved recipe cannot have this name now, or null: a bundled or skill recipe's, an old name, a retired one. */
function nameTaken(name: string): string | null {
  const renamed = renamedRecipe(name);
  return recipeNames().includes(name)
    ? `"${name}" is a bundled recipe's name`
    : renamed
      ? `"${name}" is the old name of the bundled "${renamed}"`
      : retiredRecipe(name)
        ? `"${name}" is a retired recipe's name`
        : null;
}

/** The name a saved recipe is listed and fetched under: its own, or `saved-<name>` once another recipe has taken it. */
const listedName = (name: string): string => (nameTaken(name) ? `${SHADOWED_PREFIX}${name}` : name);

/** The project's set: from memory, loaded on first use. The one place a read fails open, uncached so the next use retries. */
function savedSet(projectId: string): ReadonlyMap<string, Recipe> {
  try {
    const db = database();
    const held = byProject.get(projectId);
    if (held) {
      return held;
    }
    const set = new Map<string, Recipe>();
    const rows = db
      .prepare(`SELECT name, recipe_json FROM ${UI_RECIPES_TABLE} WHERE project_id = ? ORDER BY name`)
      .all(projectId) as Array<{
      name: string;
      recipe_json: string;
    }>;
    for (const row of rows) {
      let problems: string[];
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.recipe_json);
        problems = recipeProblems(parsed, row.name);
      } catch {
        problems = ["not readable JSON"];
      }
      if (problems.length > 0) {
        console.warn(
          `[ui-cards] saved recipe "${row.name}" of project ${projectId} is skipped: ${problems.join("; ")}`,
        );
      } else {
        set.set(row.name, parsed as Recipe);
      }
    }
    byProject.set(projectId, set);
    return set;
  } catch (error) {
    console.warn(
      `[ui-cards] the saved recipes could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Map();
  }
}

/**
 * A project's saved recipe by the name it is listed under, a copy the caller may change, or undefined. A name a
 * bundled, old or retired recipe holds never answers with a saved row; a shadowed one answers to `saved-<name>`.
 */
export function savedRecipe(projectId: string, name: string): Recipe | undefined {
  const asked = name.trim();
  const shadowed = asked.startsWith(SHADOWED_PREFIX);
  const own = shadowed ? asked.slice(SHADOWED_PREFIX.length) : asked;
  const recipe = shadowed === Boolean(nameTaken(own)) ? savedSet(projectId).get(own) : undefined;
  return recipe ? { ...structuredClone(recipe), name: listedName(recipe.name) } : undefined;
}

/** The name and hint of each of a project's saved recipes: what the Cards section lists after the bundled ones. */
export function savedRecipeHints(projectId: string): Array<{ name: string; hint: string }> {
  return [...savedSet(projectId).values()].map((recipe) => ({ name: listedName(recipe.name), hint: recipe.hint }));
}

/** The names a project's saved recipes are listed under. */
export function savedRecipeNames(projectId: string): string[] {
  return savedRecipeHints(projectId).map((hint) => hint.name);
}

// ── Making and saving one ──────────────────────────────────────────────────

/** The card `ui_show` shows, as its build stored it: the part a recipe keeps. */
export type ShownCard = {
  title: string;
  summary?: string;
  spec: { components: unknown[] };
  data: Record<string, unknown>;
  finalActions: readonly string[];
};

const given = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value : fallback);

/**
 * A shown card as a recipe: its title, summary, components, data without `__vault` and final actions. A refused save
 * costs the agent another card, so what it gives is made to fit rather than refused: the name (else the title) as a
 * slug, the hint (else the title) on one line cut at a word, and `vary`, the sample's keys as a bundled recipe's fill
 * line names them, cut with an ellipsis. `when` is the hint.
 */
export function recipeFromCard(card: ShownCard, save: { name?: unknown; hint?: unknown }): Recipe {
  const data = { ...card.data };
  delete data[VAULT_DATA_KEY];
  const name = given(save.name, card.title)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const line = given(save.hint, card.title).replace(/\s+/g, " ").trim();
  const space = line.slice(0, RECIPE_HINT_MAX_CHARS + 1).lastIndexOf(" ");
  const hint =
    line.length <= RECIPE_HINT_MAX_CHARS ? line : line.slice(0, space > 0 ? space : RECIPE_HINT_MAX_CHARS).trim();
  const keys = sampleKeysLine(data);
  const room = RECIPE_LINE_MAX_CHARS - "Fill: data shaped like the sample ().".length;
  return {
    name: name
      .replace(/^[^a-z]+/, "")
      .slice(0, 40)
      .replace(/-+$/, ""),
    hint,
    when: hint,
    vary: keys
      ? `Fill: data shaped like the sample (${keys.length > room ? `${keys.slice(0, room - 1)}…` : keys}).`
      : "Fill: data shaped like the sample.",
    title: card.title,
    ...(card.summary ? { summary: card.summary } : {}),
    components: card.spec.components as RecipeComponent[],
    data,
    ...(card.finalActions.length > 0 ? { finalActions: [...card.finalActions] } : {}),
  };
}

/** `ui_show`'s own build over a card's arguments: whether it builds, and why not. */
export type RecipeBuildCheck = (args: Record<string, unknown>) => { ok: true } | { ok: false; errors: LocatedError[] };

/**
 * Why `recipe` cannot be saved, or null: a name another recipe holds, the size, and the checks a bundled recipe
 * passes. The card was just built and stored, so its fill with its own data, built, is the build check.
 */
function savedRecipeProblem(recipe: Recipe, json: string, build: RecipeBuildCheck): string | null {
  const taken = recipe.name.startsWith(SHADOWED_PREFIX)
    ? `"${recipe.name}" starts with "${SHADOWED_PREFIX}", kept for shadowed recipes`
    : nameTaken(recipe.name);
  const problems = taken ? [`${taken}; choose another`] : recipeProblems(recipe, recipe.name);
  const bytes = Buffer.byteLength(json, "utf8");
  if (problems.length > 0 || bytes > SAVED_RECIPE_MAX_BYTES) {
    return problems.length > 0
      ? problems.join("; ")
      : `the recipe is ${bytes} bytes; the limit is ${SAVED_RECIPE_MAX_BYTES}`;
  }
  const filled = fillRecipe(recipe, { recipe: recipe.name, data: recipe.data });
  const built = filled.ok ? build(filled.show) : filled;
  return built.ok
    ? null
    : `it cannot be filled with its own data: ${built.errors[0] ? `${built.errors[0].path} ${built.errors[0].message}` : "it does not build"}`;
}

export type SaveRecipeOutcome = { ok: true; replaced: boolean } | { ok: false; reason: string };

/**
 * Save `recipe` in the project, replacing one of its name, after the checks; the cap is counted in the write's own
 * transaction. The project's set in memory is dropped once it commits, so the next read loads it again.
 */
export function saveRecipe(params: {
  projectId: string;
  recipe: Recipe;
  build: RecipeBuildCheck;
  now: () => number;
}): SaveRecipeOutcome {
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
    const exists =
      db.prepare(`SELECT 1 FROM ${UI_RECIPES_TABLE} WHERE project_id = ? AND name = ?`).get(projectId, recipe.name) !==
      undefined;
    const count = (
      db.prepare(`SELECT count(*) AS n FROM ${UI_RECIPES_TABLE} WHERE project_id = ?`).get(projectId) as { n: number }
    ).n;
    if (!exists && count >= SAVED_RECIPES_MAX) {
      outcome = {
        ok: false,
        reason: `this project has ${count} saved recipes, the most it keeps; save over one of them instead`,
      };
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
