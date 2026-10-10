/**
 * The a2ui recipes (planning/ui-cards DECISIONS 60): finished A2UI cards an
 * agent starts from. Each is one file under `assets/ui-cards/recipes/`:
 *
 *   { name, when, vary, title, summary?, components, data?, finalActions? }
 *
 * `when` says in one line when the recipe fits and `vary` what to change;
 * `title` and `summary` are the card's head as `ui_show` takes them (the chat
 * draws them over a composed card); `components` are the flat A2UI v0.9.1
 * components of the canon's catalogue, one with id `root`; `data` is the
 * sample data model the components bind (absent when every value is a
 * literal); `finalActions` are the actions that answer a card that waits.
 * A recipe is sent back to the agent as it is (`ui_show { recipe }`) and the
 * agent sends its own components: nothing here expands or fills anything.
 *
 * The directory is found through the canon's bundled-content resolver
 * (`<runtime package root>/assets/ui-cards/recipes`), never by adjacency and
 * never by a literal path (config-safety). A recipe is looked up by name in
 * the loaded set only, so a name an agent passes never becomes a path. Each
 * file's shape is checked when the set loads and a bad file is refused by
 * name; that every recipe passes the canon validator and `ui_show`'s own build
 * is pinned by `recipes.test.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveEasyBundledContentDir } from "../../canon/bundled-content-dir.js";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";

/** Where the runtime ships its recipes, under `assets/`. */
export const BUNDLED_RECIPES_DIRNAME = path.join("ui-cards", "recipes");

/** A recipe's name: a lower-case slug, as the nano lists it and `ui_show { recipe }` takes it. */
export const RECIPE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * The recipes a sandboxed agent may start from: the ones that ask (a
 * confirmation, a form, a short list, a question). A jailed agent asks; it
 * does not lay out results (planning/ui-cards/lanes/retire-user-prompt.md).
 */
export const SANDBOX_RECIPES: readonly string[] = Object.freeze(["confirm", "form", "options", "question"]);

/** The most characters of `when` or `vary`: one line an agent reads before it picks. */
export const RECIPE_LINE_MAX_CHARS = 240;

/** The most a recipe's `shape` may hold: a few words beside its name in the nano's list. */
export const RECIPE_SHAPE_MAX_CHARS = 40;

export type RecipeComponent = { id: string; component: string; [prop: string]: unknown };

export type Recipe = {
  name: string;
  when: string;
  vary: string;
  /** A few words of the data the card shows (under 40 characters), what the nano's recipe list says beside the name. */
  shape: string;
  title: string;
  summary?: string;
  components: RecipeComponent[];
  data?: Record<string, unknown>;
  finalActions?: string[];
};

const KEYS = new Set(["name", "when", "vary", "shape", "title", "summary", "components", "data", "finalActions"]);

export class RecipeLoadError extends Error {
  readonly file: string;

  constructor(file: string, problems: string[], cause?: unknown) {
    super(`ui-cards recipe ${path.basename(file)} is not a valid recipe: ${problems.join("; ")}`, cause ? { cause } : undefined);
    this.name = "RecipeLoadError";
    this.file = file;
  }
}

/** The bundled recipes directory for this installation. */
export function resolveBundledRecipesDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolveEasyBundledContentDir(BUNDLED_RECIPES_DIRNAME, env);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const oneLine = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value) && value.length <= RECIPE_LINE_MAX_CHARS;

/** What is wrong with a parsed recipe file, as short sentences; empty when nothing is. */
export function recipeProblems(value: unknown, expectedName: string): string[] {
  if (!isPlainObject(value)) {
    return ["the file must hold one object"];
  }
  const problems: string[] = [];
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) {
      problems.push(`/${key}: not a recipe field`);
    }
  }
  if (value.name !== expectedName) {
    problems.push(`/name: must equal the file name "${expectedName}"`);
  }
  if (typeof value.name !== "string" || !RECIPE_NAME_PATTERN.test(value.name)) {
    problems.push("/name: must be a lower-case slug");
  }
  for (const key of ["when", "vary"] as const) {
    if (!oneLine(value[key])) {
      problems.push(`/${key}: must be one line of at most ${RECIPE_LINE_MAX_CHARS} characters`);
    }
  }
  if (typeof value.shape !== "string" || !value.shape.trim() || value.shape.length > RECIPE_SHAPE_MAX_CHARS || /[\r\n]/.test(value.shape)) {
    problems.push(`/shape: must be a few words on one line, at most ${RECIPE_SHAPE_MAX_CHARS} characters`);
  }
  if (typeof value.title !== "string" || !value.title.trim()) {
    problems.push("/title: must be a string");
  }
  if (value.summary !== undefined && (typeof value.summary !== "string" || !value.summary.trim())) {
    problems.push("/summary: must be a string when present");
  }
  const components = value.components;
  if (
    !Array.isArray(components) ||
    components.length === 0 ||
    !components.every((c) => isPlainObject(c) && typeof c.id === "string" && typeof c.component === "string")
  ) {
    problems.push("/components: must be a list of {id, component, ...props}");
  } else if (components.filter((c) => (c as RecipeComponent).id === "root").length !== 1) {
    problems.push("/components: exactly one component has id root");
  }
  if (value.data !== undefined && !isPlainObject(value.data)) {
    problems.push("/data: must be an object when present");
  }
  if (
    value.finalActions !== undefined &&
    (!Array.isArray(value.finalActions) || value.finalActions.length === 0 || !value.finalActions.every((a) => typeof a === "string" && a))
  ) {
    problems.push("/finalActions: must be a list of action names when present");
  }
  return problems;
}

/** Read and check one recipe file. Throws `RecipeLoadError` naming it. */
export function loadRecipeFile(filePath: string): Recipe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new RecipeLoadError(filePath, ["not readable JSON"], error);
  }
  const problems = recipeProblems(parsed, path.basename(filePath, ".json"));
  if (problems.length > 0) {
    throw new RecipeLoadError(filePath, problems);
  }
  return parsed as Recipe;
}

/**
 * Every `*.json` regular file in a directory, in file-name order, so the set
 * reads the same whatever the filesystem returned; a link or a directory is
 * skipped. A missing directory is an empty set: an install with no recipes
 * lists none rather than failing boot.
 */
export function loadRecipeDir(dir: string): Map<string, Recipe> {
  const recipes = new Map<string, Recipe>();
  if (!fs.existsSync(dir)) {
    return recipes;
  }
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const file of files) {
    const recipe = loadRecipeFile(path.join(dir, file));
    recipes.set(recipe.name, recipe);
  }
  return recipes;
}

let loaded: Map<string, Recipe> | null = null;
let directory: string | undefined;

/** The set, loaded once on first use; a bad file throws here, naming it, and the next call tries again. */
function recipes(): Map<string, Recipe> {
  loaded ??= loadRecipeDir(directory ?? resolveBundledRecipesDir());
  return loaded;
}

/** Point the set at a directory (tests), read on next use, or back at the bundled recipes. */
export function resetRecipes(dir?: string): void {
  loaded = null;
  directory = dir;
}

/** Every recipe, in name order. */
export function listRecipes(): Recipe[] {
  return [...recipes().values()];
}

/** The recipe names, in name order. */
export function recipeNames(): string[] {
  return [...recipes().keys()];
}

/**
 * What a recipe's card is for, the way the nano groups the names so an agent
 * can choose without fetching (lane cards-teach-4): the person picks one, reads
 * it, or answers it.
 */
export type RecipeUse = "pick" | "read" | "ask";

/** The groups in the order the nano names them. */
export const RECIPE_USES: readonly RecipeUse[] = Object.freeze(["pick", "read", "ask"]);

/** The final action of every recipe whose card is a pick. */
export const PICK_ACTION = "choose";

/**
 * A recipe's use, read from its own final actions so there is one fact: a card
 * answered by `choose` is a pick, one answered by anything else asks (a yes or
 * no, a form, an approval, a checklist), and one with no final action is read.
 */
export function recipeUse(recipe: Pick<Recipe, "finalActions">): RecipeUse {
  const actions = recipe.finalActions ?? [];
  if (actions.length === 0) {
    return "read";
  }
  return actions.includes(PICK_ACTION) ? "pick" : "ask";
}

/** Every recipe's name and use, in name order. */
export function recipeUses(): Array<{ name: string; use: RecipeUse }> {
  return listRecipes().map((recipe) => ({ name: recipe.name, use: recipeUse(recipe) }));
}

/**
 * The order the nano lists the recipes in, grouped by the shape of the data they show (the operator, lane
 * cards-steering round 23): things with a picture, facts and a page (results for anything with a page); fares with a
 * route; two to four things, a row per spec; figures by category; phases with progress; an ordered method; days with
 * timed slots; then the gallery, the deck and one thing in depth; the recipes that ask last. A recipe not named here
 * joins the last group, so a new one still reaches the list.
 */
export const RECIPE_SHAPE_GROUPS: readonly (readonly string[])[] = Object.freeze([
  ["stays", "accommodation", "places", "products", "results"],
  ["flights"],
  ["compare"],
  ["stats"],
  ["status"],
  ["steps", "cooking", "menu"],
  ["schedule"],
  ["gallery", "deck", "detail"],
  ["confirm", "form", "options", "plan-review", "question"],
]);

/** Every recipe's name and shape, in name order: what the nano lists. */
export function recipeShapes(): Array<{ name: string; shape: string }> {
  return listRecipes().map((recipe) => ({ name: recipe.name, shape: recipe.shape }));
}

/** A recipe by name, a copy the caller may change, or undefined for a name that is not one. */
export function getRecipe(name: string): Recipe | undefined {
  const recipe = typeof name === "string" ? recipes().get(name.trim()) : undefined;
  return recipe ? structuredClone(recipe) : undefined;
}

/** The name in `names` nearest to `name` (case and separators aside, at most two edits), for a refusal's hint. */
export function nearestRecipeName(name: string, names: readonly string[]): string | undefined {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const folded = fold(typeof name === "string" ? name : "");
  if (!folded) {
    return undefined;
  }
  let best: { name: string; distance: number } | undefined;
  for (const candidate of names) {
    const distance = boundedLevenshteinDistance(folded, fold(candidate), folded.length >= 5 ? 2 : 1);
    if (distance !== null && (!best || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best?.name;
}
