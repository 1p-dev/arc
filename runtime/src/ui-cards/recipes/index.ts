/**
 * The a2ui recipes (private-repo/1p/plans/ui-cards/ DECISIONS 60): finished A2UI cards an
 * agent starts from. Each is one file under `assets/ui-cards/recipes/`:
 *
 *   { name, skill?, hint, when, vary, title, summary?, components, data?, finalActions? }
 *
 * `name` is the shape of the card (picture-tiles, route-rows, yes-or-no), not
 * the kind of thing it shows, and `hint` names the kinds in a few words
 * (DECISIONS 75): the nano lists each name with its hint, grouped by the shape
 * of the data (`RECIPE_SHAPE_GROUPS`). The names they had before, and the
 * recipes retired from the set (DECISIONS 84), are read through `renames.ts`.
 * `when` says in one line when the recipe fits and `vary` what to change;
 * `title` and `summary` are the card's head as `ui_show` takes them (the chat
 * draws them over a composed card); `components` are the flat A2UI v0.9.1
 * components of the canon's catalogue, one with id `root`; `data` is the
 * sample data model the components bind (absent when every value is a
 * literal); `finalActions` are the actions that answer a card that waits.
 * A recipe is sent back to the agent as it is (`ui_show { recipe }`) and the
 * agent sends its own components: nothing here expands or fills anything.
 *
 * `skill` names the bundled skill a recipe belongs to (DECISIONS 88: the quiz
 * skill's question, flashcards and score). Such a recipe is a step of what that
 * skill teaches, so the nano leaves it out of its Recipes line
 * (`recipeHints`) and the skill lists it in its own text (`recipesOfSkill`);
 * `ui_show` fetches and fills it as any other.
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
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";

/** Where the runtime ships its recipes, under `assets/`. */
export const BUNDLED_RECIPES_DIRNAME = path.join("ui-cards", "recipes");

/** A recipe's name: a lower-case slug, as the nano lists it and `ui_show { recipe }` takes it. */
export const RECIPE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * The recipes a sandboxed agent may start from: the ones that ask (a
 * confirmation, a form, a short list, a question). A jailed agent asks; it
 * does not lay out results (private-repo/1p/plans/ui-cards/).
 * A skill's recipes are never among them: a sandboxed agent cannot load the
 * skill that runs them.
 */
export const SANDBOX_RECIPES: readonly string[] = Object.freeze(["fields", "one-tap", "pick-one", "yes-or-no"]);

/**
 * The most characters of `when` or `vary`: one line an agent reads before it picks. 240 until the recipes took
 * their shape names (DECISIONS 75), which made the lines that name other recipes longer (linked-rows' 260).
 */
export const RECIPE_LINE_MAX_CHARS = 280;

/** The most characters of `hint`: a few words naming the kinds, which the nano carries for every recipe (under 50). */
export const RECIPE_HINT_MAX_CHARS = 49;

export type RecipeComponent = { id: string; component: string; [prop: string]: unknown };

/** A recipe's skill: a bundled skill's name, a lower-case slug. */
export const RECIPE_SKILL_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export type Recipe = {
  name: string;
  /** The bundled skill this recipe is a step of (DECISIONS 88): listed in its text, not in the nano. */
  skill?: string;
  /**
   * Where a fill of this recipe shows when the call names no placement: an email
   * draft belongs in a tab beside the chat, whatever the agent read first (mai,
   * 2026-11-07: an agent that never loaded email-draft drew it in the chat).
   */
  placement?: "chat" | "tab";
  hint: string;
  when: string;
  vary: string;
  title: string;
  summary?: string;
  components: RecipeComponent[];
  data?: Record<string, unknown>;
  finalActions?: string[];
};

const KEYS = new Set([
  "name",
  "skill",
  "placement",
  "hint",
  "when",
  "vary",
  "title",
  "summary",
  "components",
  "data",
  "finalActions",
]);

export class RecipeLoadError extends Error {
  readonly file: string;

  constructor(file: string, problems: string[], cause?: unknown) {
    super(
      `ui-cards recipe ${path.basename(file)} is not a valid recipe: ${problems.join("; ")}`,
      cause ? { cause } : undefined,
    );
    this.name = "RecipeLoadError";
    this.file = file;
  }
}

/** The bundled recipes directory for this installation. */
export function resolveBundledRecipesDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolvePlayerOneBundledContentDir(BUNDLED_RECIPES_DIRNAME, env);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const oneLine = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  !/[\r\n]/.test(value) &&
  value.length <= RECIPE_LINE_MAX_CHARS;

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
  if (value.skill !== undefined && (typeof value.skill !== "string" || !RECIPE_SKILL_PATTERN.test(value.skill))) {
    problems.push("/skill: must be a lower-case slug");
  }
  if (!oneLine(value.hint) || value.hint.length > RECIPE_HINT_MAX_CHARS) {
    problems.push(`/hint: must be one line of at most ${RECIPE_HINT_MAX_CHARS} characters`);
  }
  for (const key of ["when", "vary"] as const) {
    if (!oneLine(value[key])) {
      problems.push(`/${key}: must be one line of at most ${RECIPE_LINE_MAX_CHARS} characters`);
    }
  }
  if (value.placement !== undefined && value.placement !== "chat" && value.placement !== "tab") {
    problems.push('/placement: must be "chat" or "tab" when present');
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
    (!Array.isArray(value.finalActions) ||
      value.finalActions.length === 0 ||
      !value.finalActions.every((a) => typeof a === "string" && a))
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

/** The final action of every recipe whose card is a pick. */
export const PICK_ACTION = "choose";

/**
 * The order the nano lists the recipes in, grouped by the shape of the data they show (DECISIONS 75), not by what
 * the person does with the card: grouped by pick, read and ask, a model looking for a timetable found nothing under
 * "to read" and read the schedule under "to ask" as a form (lane cards-steering). Things with a picture, facts and a
 * page first; then fares with a route; two to four things, a row per spec; figures by category; phases with
 * progress; an ordered method, a method card and sections; days with timed slots; pictures and one thing in depth;
 * the recipes that ask last. The grouping is the one lane cards-steering tried under the old names in round 23; the
 * fanned cards beside the pictures were retired (DECISIONS 84: no call in four rounds while every photo ask went to
 * pictures). The Table's and the Chart's recipes (lane cards-table-recipes, after DECISIONS 86 and 92 added the
 * components with no recipe to reach them by) join the shapes they are kin to: rows of records beside the rows of
 * specs, the bar and line charts beside the figures. The one owner of the order: a recipe in the set and in no group
 * is listed after them all, in a group of its own, so a new one still reaches the list; `recipes.test.ts` pins that
 * every recipe has its place. A skill's recipes are in no group: the nano does not list them (DECISIONS 88).
 */
export const RECIPE_SHAPE_GROUPS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(["picture-tiles", "tabbed-detail", "rows-that-open", "product-tiles", "linked-rows"]),
  Object.freeze(["route-rows"]),
  Object.freeze(["spec-table", "table-rows"]),
  Object.freeze(["figures", "metric-tiles", "bar-chart", "grouped-bars", "stacked-bars", "line-chart"]),
  Object.freeze(["progress"]),
  Object.freeze(["org-chart", "flow-diagram"]),
  Object.freeze(["checklist", "method-card", "sections"]),
  Object.freeze(["time-slots", "timeline-bars"]),
  Object.freeze(["pictures", "one-thing"]),
  Object.freeze(["pick-one", "one-tap", "yes-or-no", "fields", "plan-to-approve"]),
]);

/**
 * The name and hint of every recipe no skill owns, in name order: what the nano lists, grouped (`renderRecipeList`).
 * A skill's recipes are listed in that skill's text instead (DECISIONS 88).
 */
export function recipeHints(): Array<{ name: string; hint: string }> {
  return listRecipes()
    .filter((recipe) => recipe.skill === undefined)
    .map((recipe) => ({ name: recipe.name, hint: recipe.hint }));
}

/** The recipes `skill` owns, in name order: what that skill's text lists. */
export function recipesOfSkill(skill: string): Recipe[] {
  return listRecipes().filter((recipe) => recipe.skill === skill);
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
