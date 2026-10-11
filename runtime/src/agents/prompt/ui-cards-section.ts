/**
 * What an agent that holds `ui_show` is told about cards on every turn: three
 * lines and the names of the a2ui recipes it can start from, each with a hint
 * of the kinds it shows, grouped by the shape of the data (planning/ui-cards
 * DECISIONS 53, 55, 57, 60 and 75, lanes cards-teach-4 and
 * cards-recipe-shapes). Nothing else about cards rides every turn. A recipe is
 * handed out when the agent reaches for it: `ui_show` with only `recipe`
 * returns that finished card, which the agent shows as it is with its own
 * data (`ui_show { recipe, data }`, DECISIONS 68) or adapts and sends back,
 * with no skill (`ui-cards/recipes`); building a card from components when
 * no recipe is close is the `ui-cards` skill's.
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
 * 2026-09-11, DECISIONS 13). The names are the set's, in the order
 * `RECIPE_SHAPE_GROUPS` gives them.
 */

import { RECIPE_SHAPE_GROUPS, recipeHints, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";

/** The tool whose holders see this section. */
export const UI_SHOW_TOOL = "ui_show";

/** The tool that changes a shown card in place. */
export const UI_UPDATE_TOOL = "ui_update";

/** The on-demand skill that teaches building a card from components. */
export const UI_CARDS_SKILL = "ui-cards";

/**
 * The nano layer: every agent that holds `ui_show` carries exactly these bytes,
 * then the recipe names. The words that got the operator the best card
 * ("invent a nice ui for me to see these hotels using a2ui"), every field
 * filled and several pictures per item, and that holds for what a teammate
 * reports as much as for what the agent found itself; the data gathered and
 * the layout thought through first; the closest recipe changed and sent back,
 * the skill only to compose with no recipe (DECISIONS 53, 55, 57, 60).
 *
 * Lane cards-teach-4, from the live check at 478cef247: all three hotel asks
 * fetched a recipe and then loaded the skill anyway, because the line read
 * "start from it ... when none is close, load the skill" and nothing said a
 * fetched recipe needs none; and the flights ask got plain text on the turn
 * Wanda's report woke, where `delegate` says to add only synthesis, so the
 * first line names a teammate's findings too.
 *
 * Lane cards-steering, round 1 (16 kinds of data given by the person, then asked about): GPT-6 Sol answered 14
 * in text and Claude Opus 5.5 8 of 15, a fetched `flights` or `compare` recipe dropped for a table: "what you or a
 * teammate found" did not reach data the person supplied, so the first line names every source and the trigger is
 * what the answer holds. Round 2: a question that asks for a pick ("which of these should I book?") and one
 * structured thing (a recipe's method, an import's progress, a week, a changelog) still got words on both
 * models, so the trigger is what the reply would set out, and the words are kept for the verdict. Round 4:
 * asked "who were the people for the move again?" or "is the import nearly done?", Opus set the data out as a
 * markdown list seven times in sixteen, so the trigger is said as the thing never to do, which a model can check
 * as it writes. Round 7 (the coordinator's change (a)): a verdict or a single pick ("any news on the import?",
 * "pick me a book for the flight") was still a sentence on both models, so the line says to show the card the pick
 * was made from as well. Round 10 (the operator's decisions): three short rules for Sol's quality misses in
 * rounds 7 to 9: a recipe that fits is filled rather than recomposed with the skill; a price never sits in a
 * sentence; a question about one fact shows the card it came from, the answer first (folded into the verdict
 * clause). Round 11: Sol read "the card it came from" as a card of the one thing and filled `detail`
 * with a single fact (empty picture box, empty pros and cons, a Choose footer); the card is of the whole set.
 * Round 12: in the research half most items reached the card without the picture their fetched page or search
 * result offered, on both models; the pictures clause names where pictures come from. Round 13 (the
 * operator): a card is not always needed; for a long plain set of data a table or list in the reply serves better,
 * so the first sentence is a preference with that exception rather than a prohibition. After round 13: asked
 * why one fact went into a sentence, six chats on both models quoted the one-fact clause and said they read it as
 * part of the list-or-table sentence while their reply held no list; the clause now stands on its own.
 * Round 27 (the operator's rulings, DECISIONS 77 and 78): asked to show nine chats, both models carded them and said
 * the long opening rule beat the short words exception, so a card is for what a list cannot show and links alone
 * are a list, however the person asks. One fact from a set already on a card in the chat is said in words; one
 * from a set not yet shown shows the card of the set, as a verdict or a pick does. The later-question sentence is
 * for a question that needs the set again.
 *
 * Lane cards-recipe-fill (DECISIONS 68): on gpt-6-sol the agent fetched the
 * flights recipe and rewrote its components, so none of the designed layout
 * reached the operator. The recipe line puts the fill first: the recipe with
 * data shaped like its sample is the quickest call and draws as designed;
 * adapting the components is for changing the layout.
 */

/**
 * The small prompt of the comparison rounds (ruling 82, steering rounds 28 and 30): one paragraph that keeps every
 * rule a model cited in rounds 1 to 27 and the recipe sentence's instructions, then the recipes line. The kinds list
 * (the hints carry the kinds), the layout paragraphs (the `ui-cards` skill only) and the components line are left out.
 */
export const UI_CARDS_NANO = [
  "## Cards",
  `When your answer is a set of things with fields, to look at, compare or choose from, whoever supplied them, you included, show it as a card with \`${UI_SHOW_TOOL}\`, as the best websites would: pictures where the data or your web tools have them; the deciding facts side by side; a price on its own line; a link to the real page; a button for the next step. Say the verdict or the pick first, then the card; never restate a card in words. A later question that needs a set already on a card shows that card again or updates it to mark the answer, and you say only what the card lacks; one fact from it is just said. Words alone are for a yes or no, a fact with no set behind it, or links alone, which go in your reply as a list. Fill the closest recipe with data shaped like its sample (\`finalActions: []\` when there is nothing to pick; leave out what you lack, never a placeholder); adapt its components only to change the layout; load the \`${UI_CARDS_SKILL}\` skill only when no recipe is close. \`${UI_UPDATE_TOOL}\` changes a shown card.`,
].join("\n");

/**
 * A sandboxed agent's two lines: it asks with the asking recipes, holds no
 * `ui_update`, and cannot load the `ui-cards` skill.
 */
export const UI_CARDS_NANO_SANDBOXED = [
  "## Cards",
  `Show choices, confirmations and forms as a card with \`${UI_SHOW_TOOL}\`, not as text.`,
  `Start from a recipe: \`${UI_SHOW_TOOL}\` with only \`recipe\` returns it; to show it as it is, call \`${UI_SHOW_TOOL}\` with \`recipe\` and \`data\` shaped like its sample, or adapt it and show your own.`,
].join("\n");

/** What the list of recipes starts with. */
export const RECIPES_LEAD = "Recipes: ";

/**
 * The list line: each name with its hint, `name (hint)`, grouped by the shape of the data in `RECIPE_SHAPE_GROUPS`'
 * order, groups split by "; " and an empty group left out; the recipes the groups do not name last, in a group of
 * their own; the empty string when there is nothing to name. Grouped by pick, read and ask (lane cards-teach-4), the
 * kind names told an agent what the card was for but not what data it draws, and left a model with nothing to reach
 * for when its data was a timetable, a changelog or an import (lane cards-steering): a shape name with the kinds it
 * shows generalises where a kind name pigeonholes (DECISIONS 75).
 */
export function renderRecipeList(recipes: ReadonlyArray<{ name: string; hint: string }>): string {
  const byName = new Map(recipes.map((recipe) => [recipe.name, recipe]));
  const known = new Set(RECIPE_SHAPE_GROUPS.flat());
  const groups = [
    ...RECIPE_SHAPE_GROUPS.map((names) => names.flatMap((name) => (byName.has(name) ? [byName.get(name)!] : []))),
    recipes.filter((recipe) => !known.has(recipe.name)),
  ].filter((group) => group.length > 0);
  return groups.length > 0
    ? `${RECIPES_LEAD}${groups.map((group) => group.map((recipe) => `${recipe.name} (${recipe.hint})`).join(", ")).join("; ")}.`
    : "";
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
  let recipes: Array<{ name: string; hint: string }> = [];
  try {
    recipes = recipeHints();
  } catch (error) {
    // Fail open: a broken recipe file costs this turn its list, never the turn.
    console.warn(`[ui-cards] the recipes could not be read: ${(error as Error)?.message ?? String(error)}`);
  }
  const list = renderRecipeList(params.sandboxed ? recipes.filter((recipe) => SANDBOX_RECIPES.includes(recipe.name)) : recipes);
  const nano = params.sandboxed ? UI_CARDS_NANO_SANDBOXED : UI_CARDS_NANO;
  return list ? `${nano}\n${list}` : nano;
}
