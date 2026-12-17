/**
 * What an agent that holds `ui_show` is told about cards on every turn: three
 * lines and the names of the a2ui recipes it can start from, each with a hint
 * of the kinds it shows, grouped by the shape of the data (private-repo/1p/plans/ui-cards/
 * DECISIONS 53, 55, 57, 60 and 75, lanes cards-teach-4 and
 * cards-recipe-shapes). Nothing else about cards rides every turn. A recipe is
 * handed out when the agent reaches for it: `ui_show` with only `recipe`
 * returns that finished card, which the agent shows as it is with its own
 * data (`ui_show { recipe, data }`, DECISIONS 68) or adapts and sends back,
 * with no skill (`ui-cards/recipes`); building a card from components when
 * no recipe is close is the `ui-cards` skill's.
 * An agent that does not hold the tool is told nothing and pays nothing: the
 * section is empty and nothing is read. Nor is a turn no card can be seen on
 * (`turnShowsCards`): a turn in a helper's, a job's or an Arc worker's chat no
 * person has written in, or one from a channel cards are not projected to
 * (Frank, 2026-11-10).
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
 *
 * SAVED RECIPES (DECISIONS 100). The recipes the chat's project saved follow
 * the bundled ones on the same line under "Saved in this project:", from a map
 * in memory (`ui-cards/recipes/saved.ts`), so no turn reads the db for them. They
 * change only when an agent of that project saves one, so the bytes hold from
 * one save to the next; a project with none carries the bundled bytes alone.
 * The section may pass its 4,000-byte ceiling for a project that saves: each
 * save result gives the agent its size and asks for under 6,000.
 */

import { getAgentRunContext } from "../../infra/agent-events.js";
import type { TurnSurface } from "../../routing/turn-surface.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { CARD_PROJECTION_CHANNELS } from "../../ui-cards/channels/projection-channels.js";
import { RECIPE_SHAPE_GROUPS, recipeHints, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { savedRecipeHints } from "../../ui-cards/recipes/saved.js";

/** The tool whose holders see this section. */
export const UI_SHOW_TOOL = "ui_show";

/** The tool that changes a shown card in place. */
export const UI_UPDATE_TOOL = "ui_update";

/** The on-demand skill that teaches building a card from components. */
export const UI_CARDS_SKILL = "ui-cards";

/** The on-demand skill that runs a quiz, flashcards or a short lesson with its own recipes (DECISIONS 88). */
export const QUIZ_SKILL = "quiz";

/**
 * Gather, think about the layout, then build (DECISIONS 57): the aim in the
 * operator's words, the data a reader of this kind of thing expects (a good
 * UI is that data shown well), the four things to think through, and the
 * model's own knowledge of how websites show this kind of thing does the
 * rest. No shapes or rules of our own: the 10 Gozo hotels squashed into small
 * tiles came from teaching a shape. The `ui-cards` skill opens "Building from
 * components" with the same sentence, pinned to this one by its parity test.
 */
export const UI_CARDS_LAYOUT_LINE = [
  "Design the card around the decision the person is making. Identify what they need to notice first, what they need to compare, and what action they can take next. Use a presentation familiar to that category, but adapt it to the number of results and the data actually available.",
  "Let the content determine the layout. When appearance or atmosphere affects the choice, give each item a strong, relevant image above its details. When facts matter more, favour a scannable list; past six items, a row each with a medium image. Keep the deciding facts visible and comparable across items; put supporting detail behind a disclosure or in a secondary view rather than cramming everything in.",
  "Design for the narrow chat pane: readable text, clear hierarchy, no columns of prose inside small cards. Use tabs only when they clarify distinct views, not to hide options people need to compare. Give images useful descriptions, make the next action obvious, and never invent missing facts or use decoration in place of information. A value you do not have is left out, never a placeholder in its slot; say the gap once in the summary.",
].join("\n\n");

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
 * Ruling 85 (the operator, after round 32): "300 g of orzo for four servings" in words was the right answer, and a
 * simple response needs no card. The one-fact clauses go; the words exception is the operator's own sentence, "A single
 * or simple result does not require a card: say it."; a verdict or a pick still shows the card of its set.
 *
 * Lane cards-recipe-fill (DECISIONS 68): on gpt-6-sol the agent fetched the
 * flights recipe and rewrote its components, so none of the designed layout
 * reached the operator. The recipe line puts the fill first: the recipe with
 * data shaped like its sample is the quickest call and draws as designed;
 * adapting the components is for changing the layout.
 *
 * Ruling 91 (lane cards-table, after ruling 86 added the Table): the line naming
 * the canon's components (ruling 63) leaves the nano. No model cited it in the
 * steering rounds (ruling 82), the operator had said to remove it, and every
 * new component moved the nano's bytes. The components are the `ui-cards`
 * skill's to teach, its list generated from the canon.
 *
 * Ruling 88 (lane cards-quiz): teaching lives in the on-demand `quiz` skill,
 * not here. The recipe line carries one routing sentence, the operator's own
 * ("To teach, test, practise or revise, load the `quiz` skill."), beside the
 * other skill route, and the Recipes line does not list the quiz skill's
 * recipes: a recipe that belongs to a skill (`Recipe.skill`) is a step of
 * the lesson that skill runs, so listing it here would put the lesson's parts
 * on every turn of every agent and invite a question card without the skill
 * that keeps the score. The skill lists them in its own text, and `ui_show`
 * fills them as any other.
 */

export const UI_CARDS_NANO = [
  "## Cards",
  `You are showing a person things inside the chat. When your answer carries items, numbers, breakdowns, trends, comparisons, plans, timelines or status (places, products, fares, options, steps, a week, what changed), whoever supplied them, the person included, show it with \`${UI_SHOW_TOOL}\` the way the best websites show that kind of thing: people are visual, so use charts, tables and progress where they beat prose, and pictures often from the data or the previews your web tools returned; the deciding facts side by side; a price on its own line with its label, never inside a sentence; a link to the real page; a button for the next step. Your words are for the verdict and what to do next, never a restatement of the card; a verdict or a pick shows the card of the whole set it came from, said first. A later question that needs a set already on a card shows that card again, or updates it to mark the answer; your words add only what the card lacks. A trivial one-liner, yes/no reply or single plain fact needs no card: say it. A card is for what prose or bullets show poorly: visuals, facts side by side, a next step; links alone go in your reply as a list, however the person asks. Data already in the chat you show yourself, even when a teammate owns that work.`,
  UI_CARDS_LAYOUT_LINE,
  `Start from the closest recipe: \`${UI_SHOW_TOOL}\` with only \`recipe\` returns it; to use it as it is, call \`${UI_SHOW_TOOL}\` with \`recipe\` and \`data\` shaped like its sample (the quickest, and it draws as designed); to change the layout, send its components adapted. When a listed recipe fits the kind, fill it even without its pick (\`finalActions: []\`) or what you lack; never load the \`${UI_CARDS_SKILL}\` skill to compose a card a recipe already draws. If none fits, fetch a closer one or load the \`${UI_CARDS_SKILL}\` skill before composing. To teach, test, practise or revise, load the \`${QUIZ_SKILL}\` skill. \`${UI_UPDATE_TOOL}\` changes a shown card.`,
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

/** What the project's saved recipes start with, after the bundled ones on the same line. */
export const SAVED_LEAD = "Saved in this project: ";

/**
 * The project's saved recipes, `name (hint)`, under their own lead; the empty string when it saved none. Marked apart
 * from the bundled ones because an agent asked which recipes the project had saved could not tell them apart, and spent
 * 34 steps searching tools, memory and source for a list (live check on mai, 2026-10-15).
 */
export function renderSavedList(saved: ReadonlyArray<{ name: string; hint: string }>): string {
  return saved.length > 0 ? `${SAVED_LEAD}${saved.map((recipe) => `${recipe.name} (${recipe.hint})`).join(", ")}.` : "";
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
 * The cards section as an agent of this project holds it: the nano layer and the recipe names, the project's saved
 * recipes after the bundled ones (DECISIONS 100) under their own lead (`renderSavedList`). A sandboxed agent gets the
 * recipes that ask and never a saved one; a project with none keeps the bundled bytes.
 * `ui_show` reads its size for the save result.
 */
export function renderUiCardsSection(params: { sandboxed: boolean; projectId?: string }): string {
  let recipes: Array<{ name: string; hint: string }> = [];
  try {
    recipes = recipeHints();
  } catch (error) {
    // Fail open: a broken recipe file costs this turn its list, never the turn.
    console.warn(`[ui-cards] the recipes could not be read: ${(error as Error)?.message ?? String(error)}`);
  }
  // A sandboxed agent: the recipes that ask, and never a saved one.
  const saved = params.sandboxed || !params.projectId ? [] : savedRecipeHints(params.projectId);
  const list = [
    renderRecipeList(params.sandboxed ? recipes.filter((recipe) => SANDBOX_RECIPES.includes(recipe.name)) : recipes),
    renderSavedList(saved),
  ]
    .filter(Boolean)
    .join(" ");
  const nano = params.sandboxed ? UI_CARDS_NANO_SANDBOXED : UI_CARDS_NANO;
  return list ? `${nano}\n${list}` : nano;
}

/**
 * Whether a card shown on this turn can be seen by anyone, so whether the turn
 * carries the Cards section: a turn read in the web chat; any turn of a chat
 * whose own surface is the web chat (a web chat, the main chat, a helper's chat
 * a person has written in), since a live call, a timer or a relayed result
 * there is still on the page; a turn from a channel cards are projected to; and
 * a chat another instance opened, whose visitors' surface is drawn there. A
 * helper's chat nobody has written in and a channel that cannot draw a card
 * carry none. Decided from the surface the prompt build resolved
 * (`routing/turn-surface.ts`), the one the channel skill follows.
 */
export function turnShowsCards(
  sessionKey: string,
  surface: TurnSurface,
  turn: { inputSystemEntry?: { type?: unknown; data?: unknown } } = {},
): boolean {
  return (
    isInboxReplyEntry(turn.inputSystemEntry) ||
    surface.promptSource === "webchat" ||
    surface.chatSource === "webchat" ||
    (surface.gatewayChannel !== undefined && CARD_PROJECTION_CHANNELS.has(surface.gatewayChannel)) ||
    isA2aSessionKeyShape(sessionKey)
  );
}

/** The system entry type the Inbox reply bridge starts an operator's reply turn with (`OPERATOR_REQUEST_ENTRY_TYPE`). */
const OPERATOR_REQUEST_ENTRY = "operator-request";

/**
 * An operator's reply in an Inbox entry, as the reply bridge delivers it: the turn's own `operator-request` entry with
 * `event: "reply"`. Its answer is read in the entry, which draws cards, whatever chat the reply ran in (a helper's
 * chat nobody wrote in, the bridge's own fresh dashboard chat), so the turn carries the Cards section. Told by the
 * turn's input, not by the session key, so no other turn of those chats gains it; the turn's surface (its channel and
 * the chat's person-written mark) is untouched, and the section is prompt text only.
 */
export function isInboxReplyEntry(entry: { type?: unknown; data?: unknown } | undefined): boolean {
  if (!entry || entry.type !== OPERATOR_REQUEST_ENTRY) {
    return false;
  }
  const data = entry.data;
  return Boolean(data && typeof data === "object" && (data as { event?: unknown }).event === "reply");
}

/** The system entry the run `runId` answers, from its registered run context (`registerAgentRunContext`). */
export function turnInputSystemEntry(runId: string | undefined): { type?: unknown; data?: unknown } | undefined {
  return runId ? getAgentRunContext(runId)?.inputSystemEntry : undefined;
}

/**
 * The cards section for one turn: the nano layer and the recipe names, or the
 * empty string for an agent that does not hold `ui_show` or a turn no card can
 * be seen on. `projectId` is the chat's project, which the prompt build
 * resolves once; without it no saved recipe is listed.
 */
export async function buildUiCardsSection(params: {
  agentId: string;
  sessionKey: string;
  sandboxed: boolean;
  tools: ToolTiers;
  surface: TurnSurface;
  projectId?: string;
  /** The system entry this turn answers, when it is one (an Inbox reply shows cards; see `isInboxReplyEntry`). */
  inputSystemEntry?: { type?: unknown; data?: unknown };
}): Promise<string> {
  if (
    !holdsUiShow(params.tools) ||
    !turnShowsCards(params.sessionKey, params.surface, { inputSystemEntry: params.inputSystemEntry })
  ) {
    return "";
  }
  return renderUiCardsSection({ sandboxed: params.sandboxed, projectId: params.projectId });
}
