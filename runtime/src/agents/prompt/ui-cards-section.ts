/**
 * What an agent that holds `ui_show` is told about cards on every turn: three
 * lines and the names of the a2ui recipes it can start from (planning/ui-cards
 * DECISIONS 53, 55, 57 and 60). Nothing else about cards rides every turn. A
 * recipe is handed out when the agent reaches for it: `ui_show` with only
 * `recipe` returns that finished card to adapt (`ui-cards/recipes`); building
 * a card from components when no recipe is close is the `ui-cards` skill's.
 * An agent that does not hold the tool is told nothing and pays nothing: the
 * section is empty and nothing is read.
 *
 * A SANDBOXED AGENT gets its own two lines and the recipes that ask
 * (`SANDBOX_RECIPES`): it holds no `ui_update` and cannot load the
 * `ui-cards` skill, and a recipe needs no skill.
 *
 * WHERE IT SITS. In the terminal block (`appendFinalSystemContext`), after the
 * `## Available Tools` table, never in the shared cached prefix: which agents
 * hold the tool differs by role, so the shared prefix cannot carry it.
 *
 * WHY NOTHING IS PINNED. The recipes are bundled assets: they change only
 * with a release, which starts new prompts anyway, so the same bytes ride
 * every turn of a session and the prompt cache holds (operator ruling
 * 2026-09-11, DECISIONS 13). The names are the set's, in name order.
 */

import {
  QUICK_LIST_DEFAULT_TEMPLATES,
  QUICK_LIST_MAX_MORE_NAMES,
  QUICK_LIST_MAX_ROWS,
  QUICK_LIST_NAME_MAX_CHARS,
  QUICK_LIST_NAME_PATTERN,
  QUICK_LIST_ROW_CONTENT_MAX_CHARS,
} from "../../canon/ui-cards-quick-list.js";
import { recipeNames, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";

/** The tool whose holders see this section. */
export const UI_SHOW_TOOL = "ui_show";

/** The tool that changes a shown card in place. */
export const UI_UPDATE_TOOL = "ui_update";

/** The on-demand skill that teaches building a card from components. */
export const UI_CARDS_SKILL = "ui-cards";

/**
 * Gather, think about the layout, then build (DECISIONS 57): the aim in the
 * operator's words, the data a reader of this kind of thing expects (a good
 * UI is that data shown well), the four things to think through, and the
 * model's own knowledge of how websites show this kind of thing does the
 * rest. No shapes or rules of our own: the 10 Gozo hotels squashed into small
 * tiles came from teaching a shape. The `ui-cards` skill opens "Building from
 * components" with the same sentence, pinned to this one by its parity test.
 */
export const UI_CARDS_LAYOUT_LINE =
  "Give the person a great visual experience, familiar but customised to the data: gather what a reader expects for this kind of thing (a car: pictures, price, year, mileage, the specs buyers compare), think about the layout (how many items, picture-heavy or not, tabs or not, how websites usually show it; big pictures usually go on their own line at the top of the information; think about the layout of text in compressed spaces carefully, never columns of text in a narrow card), then build that.";

/**
 * The nano layer: every agent that holds `ui_show` carries exactly these bytes,
 * then the recipe names. The words that got the operator the best card
 * ("invent a nice ui for me to see these hotels using a2ui"), every field
 * filled and several pictures per item; the data gathered and the layout
 * thought through first; a recipe when one is close, else the skill and
 * components, which are no slower (DECISIONS 53, 55, 57, 60).
 */
export const UI_CARDS_NANO = [
  "## Cards",
  `Show what you found as a card with \`${UI_SHOW_TOOL}\`: invent a nice UI for the person to see it, with every field you have and several pictures per item.`,
  UI_CARDS_LAYOUT_LINE,
  `When a recipe is close, start from it: \`${UI_SHOW_TOOL}\` with only \`recipe\` returns a finished card to adapt. When none is close, load the \`${UI_CARDS_SKILL}\` skill and compose from A2UI components, just as quick. \`${UI_UPDATE_TOOL}\` changes a shown card.`,
].join("\n");

/**
 * A sandboxed agent's two lines: it asks with the asking recipes, holds no
 * `ui_update`, and cannot load the `ui-cards` skill.
 */
export const UI_CARDS_NANO_SANDBOXED = [
  "## Cards",
  `Show choices, confirmations and forms as a card with \`${UI_SHOW_TOOL}\`, not as text.`,
  `Start from a recipe: \`${UI_SHOW_TOOL}\` with only \`recipe\` returns a finished card to adapt; then show your own.`,
].join("\n");

/** What the names-only list of recipes starts with. */
export const RECIPES_LEAD = "Recipes: ";

/** The names-only list line, or the empty string when there is nothing to name. */
export function renderRecipeList(names: readonly string[]): string {
  return names.length > 0 ? `${RECIPES_LEAD}${names.join(", ")}.` : "";
}

/** The tiers of one turn's tool visibility, by name: any tier the agent may call or load counts. */
type ToolTiers = {
  forceLoaded: ReadonlyArray<{ name: string }>;
  hinted: ReadonlyArray<{ name: string }>;
  discoverable: ReadonlyArray<{ name: string }>;
};

/** Whether this turn's agent holds `ui_show`, in any tier it may call or load. */
export function holdsUiShow(tools: ToolTiers): boolean {
  return [tools.forceLoaded, tools.hinted, tools.discoverable].some((tier) =>
    tier.some((tool) => tool.name === UI_SHOW_TOOL),
  );
}

/**
 * The cards section for one turn: the nano layer and the recipe names, or the
 * empty string for an agent that does not hold `ui_show`.
 */
export async function buildUiCardsSection(params: {
  agentId: string;
  sessionKey: string;
  sandboxed: boolean;
  tools: ToolTiers;
}): Promise<string> {
  if (!holdsUiShow(params.tools)) {
    return "";
  }
  let names: string[] = [];
  try {
    names = recipeNames();
  } catch (error) {
    // Fail open: a broken recipe file costs this turn its list, never the turn.
    console.warn(`[ui-cards] the recipes could not be read: ${(error as Error)?.message ?? String(error)}`);
  }
  const list = renderRecipeList(params.sandboxed ? names.filter((name) => SANDBOX_RECIPES.includes(name)) : names);
  const nano = params.sandboxed ? UI_CARDS_NANO_SANDBOXED : UI_CARDS_NANO;
  return list ? `${nano}\n${list}` : nano;
}

// ---------------------------------------------------------------------------
// The template quick list's helpers, kept only for the card registry
// (`ui-cards/registry/quick-list.ts`, `ui_quicklist`) until it is retired with
// the templates (DECISIONS 60). Nothing here reaches a prompt.
// ---------------------------------------------------------------------------

/** One template as `listTemplates()` describes it (seam S4). */
export type QuickListTemplate = {
  name: string;
  version: number;
  useFor: string;
  dataShape: string;
};

/**
 * What a source may answer with beside a bare list: the templates, and the
 * ordered names the table's rows are drawn from (the card registry's quick
 * list for the chat's project, `ui-cards/registry/quick-list.ts`). Without
 * `rows`, the rows are the canon's default ten.
 */
export type QuickListSourceResult = {
  templates: readonly QuickListTemplate[];
  rows?: readonly string[];
};

/**
 * Where the templates come from. Seam S4's `listTemplates()` takes no
 * argument and is assignable as it is; the card registry's source reads the
 * scope and answers with the project's own list.
 */
export type QuickListTemplateSource = (scope: {
  projectId: string;
  /** The built-in templates and the canon's default rows only: a sandboxed agent's list. */
  builtinOnly?: boolean;
}) => readonly QuickListTemplate[] | QuickListSourceResult;

/** What the names-only list of templates started with. */
const QUICK_LIST_LEAD = "Templates: ";

/**
 * A template's one-line text as a search result or a quick-list row carries
 * it: one line, whitespace collapsed, control and invisible formatting
 * characters removed, no backticks, a pipe escaped.
 */
function cellText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}`]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}

/**
 * Why a template cannot be on a project's quick list, or undefined when it
 * can: an empty use-for or data shape, or its one-line text over the canon's
 * cap. The section names templates only, but `ui_quicklist set` still asks
 * this of every name it is given (`ui-cards/registry/quick-list.ts`), so a
 * listed template always has the line `ui_templates search` shows for it.
 */
export function quickListRowProblem(template: QuickListTemplate): string | undefined {
  const useFor = cellText(template.useFor);
  const dataShape = cellText(template.dataShape);
  const width = template.name.length + useFor.length + dataShape.length;
  return !useFor
    ? "its useFor is empty"
    : !dataShape
      ? "its dataShape is empty"
      : width > QUICK_LIST_ROW_CONTENT_MAX_CHARS
        ? `its name, useFor and dataShape are ${width} characters, over ${QUICK_LIST_ROW_CONTENT_MAX_CHARS}`
        : undefined;
}

/**
 * Render the template names the section lists, from a template list: the
 * names `rowOrder` gives that the list carries, in that order (the canon's
 * default ten unless a project's own list is given), then every other
 * template by name, sorted, up to the canon's caps, then how many more there
 * are. Pure. Empty when there is nothing to name.
 *
 * A template whose name is not a slug is left out (the agent could not pass
 * it back), and `warn` says so.
 */
export function renderQuickList(
  templates: readonly QuickListTemplate[],
  warn: (message: string) => void = (message) => console.warn(message),
  rowOrder: readonly string[] = QUICK_LIST_DEFAULT_TEMPLATES,
): string {
  const known = new Set<string>();
  for (const template of Array.isArray(templates) ? templates : []) {
    const name = typeof template?.name === "string" ? template.name : "";
    if (!QUICK_LIST_NAME_PATTERN.test(name) || name.length > QUICK_LIST_NAME_MAX_CHARS) {
      warn(
        `[ui-cards] quick list: left out a template whose name is not a slug of at most ${QUICK_LIST_NAME_MAX_CHARS} characters`,
      );
      continue;
    }
    known.add(name);
  }
  const first = [...new Set(rowOrder)].filter((name) => known.has(name)).slice(0, QUICK_LIST_MAX_ROWS);
  // Sorted by name, so the list does not depend on the order the source happened to list its templates in.
  const rest = [...known].filter((name) => !first.includes(name)).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const names = [...first, ...rest];
  if (names.length === 0) {
    return "";
  }
  const shown = names.slice(0, QUICK_LIST_MAX_ROWS + QUICK_LIST_MAX_MORE_NAMES);
  const more = names.length - shown.length;
  return `${QUICK_LIST_LEAD}${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
}

