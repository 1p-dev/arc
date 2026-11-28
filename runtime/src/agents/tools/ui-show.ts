import { type CardBuildDeps, createCardBuilder } from "../../ui-cards/build.js";
import type { CardEditsService } from "../../ui-cards/card-edits.js";
import type { CardChannels, CardChannelTurnContext } from "../../ui-cards/channels/channels.js";
import { newUiId } from "../../ui-cards/ids.js";
import {
  FILL_DETAILS_KEY,
  FILL_LIST_WAY_OUT,
  type FillOutcome,
  fillRecipe,
  isRecipeFill,
} from "../../ui-cards/recipes/fill.js";
import {
  getRecipe,
  nearestRecipeName as nearestName,
  type Recipe,
  recipeNames,
  SANDBOX_RECIPES,
} from "../../ui-cards/recipes/index.js";
import { currentRecipeName, RECIPE_RENAMES, renamedRecipe, retiredRecipe } from "../../ui-cards/recipes/renames.js";
import { recipeFromCard, saveRecipe, savedRecipe, savedRecipeNames } from "../../ui-cards/recipes/saved.js";
import type { UiInstancesStore } from "../../ui-cards/store.js";
import type { CardRecord, LocatedError } from "../../ui-cards/types.js";
import { MAX_LOCATED_ERRORS } from "../../ui-cards/validate.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { workspaceCallerContext } from "../../workspaces/access.js";
import { checkCardWorkspaceLinksAccess } from "../../workspaces/card-workspace-links.js";
import { renderUiCardsSection } from "../prompt/ui-cards-section.js";
import { buildUiUpdateTool, UI_UPDATE_DESCRIPTION, UI_UPDATE_LABEL, UiUpdateInput } from "./ui-update.js";

/**
 * `ui_show` and `ui_update` (seam S3): the agent-facing card tools.
 *
 * `createUiTools` takes its collaborators as parameters and returns one
 * factory per tool; the run's tool context (session, agent, channel) is
 * applied by the registrar, exactly as the other per-run tools are built.
 * Tests inject a fake of the catalogue validator; boot wires the real one.
 * The pure build lives in `ui-cards/build.ts`, which the transcript rebuild
 * replays with the same arguments.
 *
 * The result tells the agent what happens next. A card that waits returns
 * `waiting` and the message says to end the turn: the answer arrives as the
 * next user message. A display card returns `shown` and the agent carries
 * on. An invalid card returns `ui_invalid` with at most eight located errors
 * and a hint, so the agent fixes it in the same turn.
 *
 * `ui_show` with only `recipe` shows nothing: it returns that a2ui recipe
 * (`ui-cards/recipes`, DECISIONS 60), a finished card for the agent to change
 * and send as its own components. The result reads as lines before the card:
 * when the recipe fits, what to vary and what to do with it (no skill), then
 * the card as one JSON object (its title, summary, components, data and final
 * actions). A sandboxed agent gets the recipes that ask (`SANDBOX_RECIPES`)
 * and no other. A call with neither a recipe nor components is refused at
 * `/components` with recipes to start from.
 *
 * A recipe's name from before the recipes were named by the shape of the card
 * (DECISIONS 75, `ui-cards/recipes/renames.ts`: stays, flights, confirm) is
 * taken for one release as the recipe it names now, so an agent's memory or a
 * chat in flight does not break: the call is answered with the new name and
 * the result says so (`recipeRenamedHint`).
 *
 * A recipe retired from the set (DECISIONS 84: fanned-cards, and deck, its
 * name before the shapes) is no recipe: a fetch or a fill under its name is
 * refused with the recipe to use instead and the ui-cards skill for composing
 * the deck it drew (`recipeRetiredHint`); the deck component stays in the canon.
 *
 * `ui_show { recipe, data }` uses the recipe as it is (DECISIONS 68,
 * `ui-cards/recipes/fill.ts`): the recipe's components over the agent's data,
 * the agent's head and final actions where it gives them. It draws the recipe
 * whatever else is sent (DECISIONS 71, `isRecipeFill`, the test the rebuild
 * reads the call by): components beside a recipe and data are ignored, and the
 * result says so (`UI_FILL_COMPONENTS_IGNORED_HINT`); a custom layout is
 * components without a recipe. A data shape unlike the sample's is refused at
 * pointers into `data`; the card is then built and stored exactly as a
 * components call would be, carrying its recipe's name marked filled, and the
 * result's details keep the card as shown (`fill`) for the rebuild.
 *
 * One card that waits per turn (round 33 of the steering runs): a card that
 * waits is refused while another the same turn showed is still open
 * (`UI_SHOW_ONE_WAITING_HINT`), so the agent cannot ask the next question
 * before the answer to this one, nor guess the score it carries. A display
 * card beside it is shown as ever, and once the first is answered (a steer
 * mid-run), closed or dismissed, the next may wait. The turn is the run
 * (`ctx.runId`, the same across its attempts); a call with no run is not held.
 *
 * A project's saved recipes (DECISIONS 100, `ui-cards/recipes/saved.ts`):
 * `save: { name, hint }` beside a card keeps it, once shown, as a recipe of
 * the chat's project, and `ui_show { recipe }` looks in the bundled set first
 * (skills' recipes included), then in that project's saved ones. The project
 * is the chat's, never one named in the arguments. A refused save never stops
 * the card: the result says why (`save`), and every save result gives the
 * Cards section's size with the advice to keep it small (`saveResultLine`). A
 * sandboxed agent neither saves nor sees a saved recipe; a turn whose sender
 * is not the owner (a channel stranger, a peer on another instance) cannot
 * save; a plain fill is a recipe already. A fill of a saved recipe keeps its
 * sample beside the card (`sample` in the fill's details), so the rebuild
 * draws the card shown after the recipe is replaced.
 *
 * What the registrar binds is `createUiShowTool` and `createUiUpdateTool`:
 * the tools exist before the boot install (the registrar probes every factory
 * for its name, and `tools_search` lists what it finds) and resolve the
 * installed runtime's tools when they run, refusing by name before it.
 */

export const UI_SHOW_TOOL_NAME = "ui_show";
export const UI_UPDATE_TOOL_NAME = "ui_update";

export const UI_SHOW_WAITING_MESSAGE = "Card shown. The answer arrives as the next user message. End your turn now.";
export const UI_SHOW_SHOWN_MESSAGE = "Card shown. Carry on.";
/** A card shown in a tab beside the chat (private-repo/1p/plans/panels/ phase 3): the chat carries a line pointing to it. */
export const UI_SHOW_TAB_WAITING_MESSAGE =
  "Card shown in a tab beside the chat; the chat shows a line pointing to it. The answer arrives as the next user message. End your turn now.";
export const UI_SHOW_TAB_SHOWN_MESSAGE =
  "Card shown in a tab beside the chat; the chat shows a line pointing to it. Carry on.";
/** Why a card asked for in a tab is in the chat instead: tabs are the web chat's, and the card is never refused for it. */
export const UI_SHOW_NO_TAB_HINT = "There are no tabs here (a channel or a sandboxed run), so the card is in the chat.";
export const UI_INVALID_HINT =
  "Fix the listed paths and call ui_show again in this turn. Load the ui-cards skill for the component list and the rules.";
/** A sandboxed agent cannot load the skill. */
export const UI_INVALID_HINT_SANDBOXED =
  "Fix the listed paths and call ui_show again in this turn, keeping to the recipe's components.";
/** A recipe filled with data that is not shaped like its sample: the components were never the agent's to fix. */
export const UI_FILL_INVALID_HINT =
  "Fix the listed paths in data and call ui_show again in this turn with recipe and data shaped like the recipe's sample.";
/**
 * A recipe filled with a list longer than its component takes: the data alone does not fix it, so the result's hint
 * says what each error's does (the canon's way to show the list, then `FILL_LIST_WAY_OUT`). On mai the two disagreed,
 * the errors saying to send the components adapted and the result to call again with recipe and data, and the agent
 * followed one (live check 2026-10-12).
 */
export const UI_FILL_LIST_HINT = `Do as each listed hint says: ${FILL_LIST_WAY_OUT} (sent as components, without recipe). Call ui_show again in this turn.`;
/**
 * A recipe named with data and components beside them (DECISIONS 71): the recipe is drawn, or its fill refused, and
 * the agent's components never are. Said in the result, shown or refused, so the agent learns which call it made.
 */
export const UI_FILL_COMPONENTS_IGNORED_HINT =
  "Your components were ignored: recipe with data draws the recipe. For your own layout, send components without recipe.";
export const UI_UNSUPPORTED_CHANNEL_MESSAGE =
  "Cards cannot be shown on this channel. Ask in words here; for a form or a secret, ask the person to answer in Arc, where the card can be shown.";
export const UI_UNAVAILABLE_MESSAGE =
  "Cards are not available on this runtime right now. Ask in words, and never ask for a secret in chat.";
/** A second card that waits in one turn, while the first is open (round 33: Opus asked questions 4 and 5 together). */
export const UI_CARD_WAITING_ERROR = "ui_card_waiting";
export const UI_SHOW_ONE_WAITING_HINT =
  "One waiting card per turn: wait for the person's answer before the next question. End your turn now; the answer arrives as the next user message.";
/** How many turns' waiting cards are remembered; an older turn's is forgotten, which only lets it wait again. */
const TRACKED_TURNS = 512;

/** Why a save beside a card was refused (DECISIONS 100); the card is shown all the same. */
export const UI_SAVE_SANDBOXED = "a sandboxed agent saves no recipes";
export const UI_SAVE_NOT_OWNER = "only a turn from the owner saves a recipe";
export const UI_SAVE_FILLED = "a recipe filled with data is a recipe already; save a card you composed";
export const UI_SAVE_NO_PROJECT = "this chat has no project to keep it in";
/** How a refusal the agent can mend ends: a save goes with a card, so the next card like this one carries it. */
export const UI_SAVE_AGAIN = "To keep it, add save to the next card like this one that you show.";
/** The ceiling a save result asks the agent to keep the Cards section under, in bytes. */
export const UI_CARDS_SECTION_ADVISED_BYTES = 6000;

/**
 * What a save beside a card says in the result's `save`: saved, or why not, then the Cards section's size for this
 * project and the advice to keep it small (left out where the agent has no such section: a sandboxed run, a chat
 * with no project), and for a refusal the agent can mend, how to save it next time.
 */
export function saveResultLine(
  outcome: { saved: string; replaced: boolean } | { refused: string; again?: boolean },
  sectionBytes: number | null,
): string {
  const number = (value: number) => new Intl.NumberFormat("en-GB").format(value);
  return [
    "saved" in outcome
      ? `Saved as this project's recipe "${outcome.saved}"${outcome.replaced ? ", replacing the one of that name" : ""}.`
      : `Not saved: ${outcome.refused}.`,
    sectionBytes === null
      ? null
      : `The Cards section is ${number(sectionBytes)} bytes; keep it under ${number(UI_CARDS_SECTION_ADVISED_BYTES)} and save only what this project will reuse.`,
    "again" in outcome && outcome.again ? UI_SAVE_AGAIN : null,
  ]
    .filter((part) => part !== null)
    .join(" ");
}

/**
 * The instruction a recipe comes with, the nano's in one line (lane
 * cards-teach-4): on mai at 478cef247 every hotel ask fetched `stays`, then
 * loaded the `ui-cards` skill to work out how to change it, and composed
 * something else. The recipe is the whole of what it needs. The fill comes
 * first (DECISIONS 68): the agent that rewrote the flights recipe's
 * components lost its layout.
 */
export const UI_SHOW_RECIPE_MESSAGE =
  "Nothing is shown yet. To use it as it is, call ui_show with recipe and data shaped like its data below, with your own title and summary (the quickest, and it draws as designed; leave out what you do not have); to change the layout, send its components adapted, without recipe, with your own title, summary, data and finalActions. It needs no skill.";

export const UI_SHOW_LABEL = "Show Card";
const UI_SHOW_WAIT_SENTENCES =
  "When the card waits for an answer, STOP after this call and end the turn: the answer arrives as the next user message. " +
  "A display card returns at once and you carry on.";
export const UI_SHOW_DESCRIPTION =
  "Show the person a card in the chat: what you found (places, stays, products, a comparison), choices, a form, a plan, progress. " +
  "Start from an a2ui recipe when one is close: called with only recipe, it returns that finished card (title, summary, components, data) and shows nothing; called with recipe and data shaped like its sample, it shows the recipe as it is (the quickest, and it draws as designed); to change the layout, send its components adapted. When none is close, load the ui-cards skill and compose the card from components, every field you have and several pictures per item; add save to keep it as a recipe this project will reuse. " +
  "A display card about one thing with a page (a hotel, a product, a place, a fare, an article) sets href on its Card to that page, so the whole card opens it; keep its Link as well. " +
  UI_SHOW_WAIT_SENTENCES;
/** A sandboxed agent asks with the asking recipes and cannot load the skill. */
export const UI_SHOW_DESCRIPTION_SANDBOXED =
  "Show the person a card in the chat: a question, a confirmation or a form. " +
  "Start from an a2ui recipe: called with only recipe, it returns that finished card (title, summary, components, data) and shows nothing; called with recipe and data shaped like its sample, it shows the recipe as it is; or adapt it and send your own components. " +
  UI_SHOW_WAIT_SENTENCES;

/**
 * What the registrar hands a per-run tool factory, the part these tools read:
 * the session and agent, and where this turn's replies go and who sent it,
 * which decides whether a card is also sent to a channel (slice 6).
 */
export type UiToolContext = CardChannelTurnContext & {
  sessionKey?: string;
  agentId?: string;
  /** The run, one turn: at most one card that waits is open per turn. */
  runId?: string;
  /** A sandboxed agent's run: the asking recipes only, and no skill to point it at. */
  sandboxed?: boolean;
  /** The run's owner verdict: false for a turn whose sender is not the owner, which saves no recipe. */
  senderIsOwner?: boolean;
};

export type UiToolsDeps = CardBuildDeps & {
  store: UiInstancesStore;
  /** What the person typed into a card, for `ui_update { read: true }` (`ui-cards/card-edits.ts`); without it a read returns what the card drew. */
  edits?: Pick<CardEditsService, "read">;
  now: () => number;
  /** The session's transcript path, so the answer watcher can find the card. */
  locateTranscript?: (sessionKey: string) => string | null;
  /** Test seam: the id generator. */
  newId?: () => string;
  /** Cards on channels (slice 6): where a card shown in a channel turn goes, and the send. */
  channels?: Pick<CardChannels, "routeFor" | "project">;
  /**
   * Checks that the calling agent can reach every `workspace://` workspace linked
   * in a card before it is stored or updated. Defaults to `checkCardWorkspaceLinksAccess`.
   */
  checkWorkspaceLinks?: (
    card: { spec: CardRecord["spec"]; data: Record<string, unknown> },
    ctx: UiToolContext,
  ) => Promise<LocatedError[]>;
  /**
   * Puts a shown card in a tab beside the chat (private-repo/1p/plans/panels/ phase 3), wired to the panels service at install.
   * `tabId` names a card tab of this chat to show it in instead of opening another; any other id opens a new tab.
   */
  showInTab?: (args: {
    sessionKey: string;
    uiId: string;
    title: string;
    tabId?: string;
  }) => Promise<{ ok: true; tabId: string } | { ok: false; message: string }>;
};

export type UiToolResult = { content: Array<{ type: "text"; text: string }>; details?: Record<string, unknown> };

export type UiTool = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (id: string, params: Record<string, unknown>) => Promise<UiToolResult>;
};

export const UiShowInput = {
  type: "object",
  // Nothing is required by the schema: `recipe` alone asks for a recipe, and
  // showing a card needs `title` and `components`, checked inside execute.
  required: [],
  properties: {
    recipe: {
      type: "string",
      description:
        "An a2ui recipe's name from the Recipes list. Alone, it returns that finished card and shows nothing; with data, it shows the recipe as it is, filled with your data (components sent beside it are ignored); for a custom layout send components without recipe.",
    },
    title: {
      type: "string",
      description:
        "The card's head: what the card is, in a few words. Required to show a card from components; a recipe filled with data takes the recipe's when left out.",
    },
    summary: {
      type: "string",
      description: "The line under the title: the fact that frames the rest (dates, place, how many).",
    },
    components: {
      type: "array",
      items: { type: "object" },
      description:
        'A2UI v0.9.1 components, flat: {id, component: "Text", ...props}, one with id root; children as [ids] or {componentId, path}.',
    },
    data: {
      type: "object",
      description:
        "The data model: the values the components bind. A JSON object. With recipe, shaped like the recipe's sample data.",
    },
    wait: {
      type: "boolean",
      description:
        "Wait for the operator's answer (default: true when the card has final actions). A display card sets false.",
    },
    finalActions: {
      type: "array",
      items: { type: "string" },
      description: "The action names that answer the card once. Other actions are repeatable.",
    },
    placement: {
      type: "string",
      enum: ["chat", "tab"],
      description:
        "Where the card shows. chat (the default): in your reply. tab: in a tab beside the chat that stays in view while the conversation goes on, for something the person works through over several turns (a quiz, flashcards, a long form, a checklist); the chat shows a line pointing to it, its answers arrive as usual, and ui_update changes it in place. Only the web chat has tabs; elsewhere the card shows in the chat.",
    },
    tabId: {
      type: "string",
      description:
        "With placement tab: the tabId a previous ui_show returned, to show this card in that tab instead of opening another (the next question of a quiz).",
    },
    save: {
      type: "object",
      properties: { name: { type: "string" }, hint: { type: "string" } },
      description:
        "Keep this card as a recipe of this chat's project, for a card you composed that it will reuse: name (yours again replaces it) and hint, the kinds it shows in a few words.",
    },
  },
} as const;

/**
 * What the result of a call that named a recipe by its old name says (DECISIONS 75): the recipe it got, so the
 * agent uses the new name from then on. Old names are taken for one release.
 */
export function recipeRenamedHint(from: string, to: string): string {
  return `The recipe "${from}" is called "${to}" now; use that name.`;
}

/**
 * What a call for a retired recipe is told (DECISIONS 84, `renames.json`'s `retired`): the recipe that draws a set of
 * pictures, which every photo ask went to, and the skill that composes a deck, whose component (CardStack) stays.
 */
export function recipeRetiredHint(name: string, instead: string): string {
  return `The recipe "${name}" is retired. For a set of pictures start from the "${instead}" recipe; for a deck to leaf through, load the ui-cards skill and compose it from components.`;
}

/** The recipes this agent may start from: the asking ones for a sandboxed agent, every one otherwise. */
function recipesFor(ctx: UiToolContext): string[] {
  const names = recipeNames();
  return ctx.sandboxed ? names.filter((name) => SANDBOX_RECIPES.includes(name)) : names;
}

/**
 * A recipe as `ui_show { recipe }` returns it: three lines an agent reads
 * first (when it fits, what to vary, what to do with it), then the card as one
 * JSON object on the last line. The live check found the instruction after
 * 2.5 KB of components, and the when line (which says what the card is for
 * and how many it suits) was buried among them. A reader that wants the card
 * takes the JSON after the last line break (`readRecipeCard`); the chat finds
 * no `uiId` in it and draws nothing.
 */
export function recipeResult(recipe: Recipe): UiToolResult {
  const card = {
    status: "recipe",
    recipe: recipe.name,
    title: recipe.title,
    ...(recipe.summary ? { summary: recipe.summary } : {}),
    components: recipe.components,
    ...(recipe.data ? { data: recipe.data } : {}),
    ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
  };
  const text = [
    `Recipe ${recipe.name}, when: ${recipe.when}`,
    // A recipe that is a step of a skill: the skill says how to fill it and what to do with the answer.
    ...(recipe.skill
      ? [`It is a step of the \`${recipe.skill}\` skill: load it with skills_load before you fill this card.`]
      : []),
    ...(recipe.placement === "tab" ? ['It opens in a tab beside the chat unless you pass placement: "chat".'] : []),
    `Vary: ${recipe.vary}`,
    UI_SHOW_RECIPE_MESSAGE,
    JSON.stringify(card),
  ].join("\n");
  return { content: [{ type: "text", text }] };
}

/** The card in a recipe result's text: the JSON object on its last line, or null when there is none. */
export function readRecipeCard(text: string): Record<string, unknown> | null {
  const at = text.lastIndexOf("\n{");
  try {
    const parsed = JSON.parse(at === -1 ? text : text.slice(at + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The recipe by that name when this agent may start from it: a bundled one (an old name taken as the recipe's new
 * one), else one of the chat's project's saved recipes (`projectId`, null for a sandboxed agent), `saved` marking it.
 * No name answers both ways: `savedRecipe` never answers a bundled, old or retired name.
 */
function recipeFor(
  name: string,
  ctx: UiToolContext,
  projectId: string | null,
): { recipe: Recipe; saved: boolean } | undefined {
  const current = currentRecipeName(name);
  const bundled = recipesFor(ctx).includes(current) ? getRecipe(current) : undefined;
  const saved = bundled || !projectId ? undefined : savedRecipe(projectId, name);
  return bundled ? { recipe: bundled, saved: false } : saved ? { recipe: saved, saved: true } : undefined;
}

/** `ui_show { recipe }`: the recipe, or a refusal naming the ones there are. Shows nothing either way. */
function answerRecipe(name: string, ctx: UiToolContext, projectId: string | null): UiToolResult {
  const recipe = recipeFor(name, ctx, projectId)?.recipe;
  if (!recipe) {
    return noSuchRecipe(name, ctx, null, projectId);
  }
  const result = recipeResult(recipe);
  const renamed = renamedRecipe(name);
  // The hint first, before the recipe's own lines; the card stays the JSON on the last line.
  return renamed
    ? {
        content: [
          { type: "text", text: `${recipeRenamedHint(name.trim(), renamed)}\n${result.content[0]?.text ?? ""}` },
        ],
      }
    : result;
}

/**
 * A recipe name that is not one this agent may start from: refused at `/recipe` with the nearest, or the list. A
 * slip on an old name is suggested as the new one. A retired recipe's name is refused with what to use instead, for
 * an agent that has the pictures and the skill; a sandboxed agent never had it and gets its own list. `lead` goes
 * before the hint: a fill's word that the components beside it were ignored. The list names the project's saved
 * recipes too.
 */
function noSuchRecipe(name: string, ctx: UiToolContext, lead: string | null, projectId: string | null): UiToolResult {
  // The project's saved recipes after the bundled ones, as the Recipes line lists them.
  const allowed = [...recipesFor(ctx), ...(projectId ? savedRecipeNames(projectId) : [])];
  const retired = ctx.sandboxed ? undefined : retiredRecipe(name);
  const led = (hint: string) => (lead ? `${lead} ${hint}` : hint);
  if (retired && allowed.includes(retired.instead)) {
    return toolText({
      error: "ui_invalid",
      errors: [
        {
          path: "/recipe",
          message: `the recipe "${retired.name}" is retired`,
          hint: `"${retired.instead}" for a set of pictures, the ui-cards skill for a composed deck`,
        },
      ],
      hint: led(recipeRetiredHint(retired.name, retired.instead)),
    });
  }
  const old = Object.keys(RECIPE_RENAMES).filter((from) => allowed.includes(RECIPE_RENAMES[from] ?? ""));
  const nearest = nearestName(name, [...allowed, ...old]);
  const suggestion = nearest === undefined ? undefined : currentRecipeName(nearest);
  return toolText({
    error: "ui_invalid",
    errors: [
      {
        path: "/recipe",
        message: `no recipe "${name}"`,
        hint: suggestion ? `did you mean "${suggestion}"?` : `Recipes: ${allowed.join(", ")}.`,
      },
    ],
    hint: led(`Call ui_show with only recipe, one of: ${allowed.join(", ")}.`),
  });
}

export function toolText(payload: unknown): UiToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/** A refused card: at most eight located errors and what to do. */
export function invalidResult(errors: LocatedError[], sandboxed = false): UiToolResult {
  return toolText({
    error: "ui_invalid",
    errors: errors.slice(0, MAX_LOCATED_ERRORS),
    hint: sandboxed ? UI_INVALID_HINT_SANDBOXED : UI_INVALID_HINT,
  });
}

export function createUiTools(deps: UiToolsDeps): {
  uiShow: (ctx: UiToolContext) => UiTool;
  uiUpdate: (ctx: UiToolContext) => UiTool;
} {
  const builder = createCardBuilder(deps);
  const newId = deps.newId ?? newUiId;
  // The last card that waited in each turn, by session and run. Kept here, not
  // on the per-call tool, since the registrar builds a tool for every call.
  const waitingByTurn = new Map<string, string>();
  const turnOf = (ctx: UiToolContext): string | null => (ctx.runId ? `${ctx.sessionKey ?? ""}\n${ctx.runId}` : null);
  /** The card this turn showed that still waits for its answer, if any. */
  const openWaitingCard = (turn: string): string | null => {
    const uiId = waitingByTurn.get(turn);
    if (!uiId) {
      return null;
    }
    try {
      return deps.store.get(uiId)?.state === "open" ? uiId : null;
    } catch {
      return null;
    }
  };
  const rememberWaiting = (turn: string, uiId: string) => {
    waitingByTurn.delete(turn);
    waitingByTurn.set(turn, uiId);
    if (waitingByTurn.size > TRACKED_TURNS) {
      const oldest = waitingByTurn.keys().next().value;
      if (oldest !== undefined) {
        waitingByTurn.delete(oldest);
      }
    }
  };

  /** The chat's project, from its session and never from the arguments (DECISIONS 100). */
  const projectOfSession = (ctx: UiToolContext): string | null =>
    ctx.sessionKey && deps.resolveProjectId ? deps.resolveProjectId(ctx.sessionKey) || null : null;

  /**
   * `save` beside a card this call showed (DECISIONS 100): the card kept as a recipe of the chat's project, or why
   * not, as the result's `save` line. The card is shown whatever this says.
   */
  const saveShownCard = (
    save: unknown,
    ctx: UiToolContext,
    card: CardRecord,
    plainFill: boolean,
    projectId: string | null,
  ): string => {
    if (ctx.sandboxed) {
      return saveResultLine({ refused: UI_SAVE_SANDBOXED }, null);
    }
    const sectionBytes = () =>
      projectId ? Buffer.byteLength(renderUiCardsSection({ sandboxed: false, projectId }), "utf8") : null;
    const refusal = ctx.senderIsOwner === false ? UI_SAVE_NOT_OWNER : plainFill ? UI_SAVE_FILLED : null;
    if (refusal || !projectId) {
      return saveResultLine({ refused: refusal ?? UI_SAVE_NO_PROJECT }, sectionBytes());
    }
    const recipe = recipeFromCard(card, save && typeof save === "object" ? (save as Record<string, unknown>) : {});
    try {
      const outcome = saveRecipe({
        projectId,
        recipe,
        // The fill check builds as this call built: the same builder, the same chat.
        build: (args) =>
          builder.build(
            args,
            { sessionKey: card.sessionKey, agentId: ctx.agentId },
            { uiId: card.uiId, at: card.createdAt },
          ),
        now: deps.now,
      });
      return saveResultLine(
        outcome.ok ? { saved: recipe.name, replaced: outcome.replaced } : { refused: outcome.reason, again: true },
        sectionBytes(),
      );
    } catch (error) {
      return saveResultLine(
        { refused: `it could not be stored: ${error instanceof Error ? error.message : String(error)}`, again: true },
        sectionBytes(),
      );
    }
  };

  const uiShow = (ctx: UiToolContext): UiTool => ({
    name: UI_SHOW_TOOL_NAME,
    label: UI_SHOW_LABEL,
    description: ctx.sandboxed ? UI_SHOW_DESCRIPTION_SANDBOXED : UI_SHOW_DESCRIPTION,
    parameters: UiShowInput,
    async execute(_id, params) {
      // A turn on a channel shows its card there too when the channel can
      // answer it (Telegram first, `ui-cards/channels`); any other channel is
      // refused as before, and is handed no recipe for a card it cannot show.
      const onChannel = Boolean(ctx.messageChannel && ctx.messageChannel !== INTERNAL_MESSAGE_CHANNEL);
      const route = onChannel ? (deps.channels?.routeFor(ctx) ?? null) : null;
      if (onChannel && !route) {
        return toolText({ error: "ui_unsupported_channel", message: UI_UNSUPPORTED_CHANNEL_MESSAGE });
      }
      let card: Record<string, unknown>;
      let filled: Extract<FillOutcome, { ok: true }> | null = null;
      // A recipe filled under its old name (DECISIONS 75): the result says what it is called now.
      let renamedFrom: string | null = null;
      // Components sent beside a recipe and data (DECISIONS 71): ignored, and the fill's result says so.
      let ignoredComponents = false;
      const fillNotes = () =>
        [
          renamedFrom ? recipeRenamedHint(renamedFrom, currentRecipeName(renamedFrom)) : null,
          ignoredComponents ? UI_FILL_COMPONENTS_IGNORED_HINT : null,
        ].filter((note): note is string => note !== null);
      const fillHint = (hint: string) => [...fillNotes(), hint].join(" ");
      // The chat's project, for its saved recipes; a sandboxed agent never sees one.
      const projectId = ctx.sandboxed ? null : projectOfSession(ctx);
      // A fill of a saved recipe keeps its sample beside the card, for the rebuild.
      let savedSample: Record<string, unknown> | undefined;
      // The filled recipe's own placement, used when the call names none.
      let recipePlacement: "chat" | "tab" | undefined;
      if (typeof params.recipe === "string" && isRecipeFill(params)) {
        // A recipe with data is the recipe used as it is, whatever else is sent (DECISIONS 71): the rebuild reads the
        // call by the same test, so the card it rebuilds is the card shown.
        ignoredComponents = params.components !== undefined;
        const found = recipeFor(params.recipe, ctx, projectId);
        if (!found) {
          return noSuchRecipe(
            params.recipe,
            ctx,
            ignoredComponents ? UI_FILL_COMPONENTS_IGNORED_HINT : null,
            projectId,
          );
        }
        const outcome = fillRecipe(found.recipe, params);
        recipePlacement = found.recipe.placement;
        savedSample = found.saved ? found.recipe.data : undefined;
        renamedFrom = renamedRecipe(params.recipe) ? params.recipe.trim() : null;
        if (!outcome.ok) {
          // A list past its cap has one way out, the one its errors give; anything else is the data's shape.
          const tooLong = outcome.errors.some((error) => error.hint?.endsWith(FILL_LIST_WAY_OUT));
          return toolText({
            error: "ui_invalid",
            errors: outcome.errors.slice(0, MAX_LOCATED_ERRORS),
            hint: fillHint(tooLong ? UI_FILL_LIST_HINT : UI_FILL_INVALID_HINT),
          });
        }
        filled = outcome;
        card = outcome.show;
      } else if (typeof params.recipe === "string" && params.components === undefined) {
        // A recipe asked for without data is the agent reaching for a card to
        // start from: it is returned, and nothing is shown or stored.
        return answerRecipe(params.recipe, ctx, projectId);
      } else {
        // The recipe it started from is the agent's own business: the card is its components.
        card = { ...params };
        delete card.recipe;
        if (card.components === undefined) {
          return invalidResult(
            [
              {
                path: "/components",
                message: "components are required to show a card",
                hint: `Start from a recipe: ui_show with only recipe (${recipesFor(ctx).slice(0, 6).join(", ")}, ...).`,
              },
            ],
            ctx.sandboxed === true,
          );
        }
      }
      const sessionKey = ctx.sessionKey ?? "";
      const built = builder.build(
        card,
        { sessionKey, agentId: ctx.agentId },
        { uiId: newId(), at: new Date(deps.now()).toISOString() },
      );
      if (!built.ok) {
        return filled
          ? toolText({
              error: "ui_invalid",
              errors: built.errors.slice(0, MAX_LOCATED_ERRORS),
              hint: fillHint(UI_FILL_INVALID_HINT),
            })
          : invalidResult(built.errors, ctx.sandboxed === true);
      }
      const checkWorkspaceLinks =
        deps.checkWorkspaceLinks ??
        ((shown, toolCtx) =>
          checkCardWorkspaceLinksAccess(
            shown,
            workspaceCallerContext({
              agentId: toolCtx.agentId,
              sessionKey: toolCtx.sessionKey,
              sandboxed: toolCtx.sandboxed === true,
              runId: toolCtx.runId,
            }),
          ));
      const workspaceErrors = await checkWorkspaceLinks(built.record, ctx);
      if (workspaceErrors.length > 0) {
        return invalidResult(workspaceErrors, ctx.sandboxed === true);
      }
      // One card that waits per turn: refused before it is stored, so nothing of it reaches the chat.
      const turn = built.record.wait ? turnOf(ctx) : null;
      const waiting = turn ? openWaitingCard(turn) : null;
      if (waiting) {
        return toolText({ error: UI_CARD_WAITING_ERROR, waitingFor: waiting, hint: UI_SHOW_ONE_WAITING_HINT });
      }
      const { declaredActions } = built;
      // A filled card names the recipe it came from, marked filled.
      const shownCard = filled
        ? { ...built.record, recipe: { name: filled.details.recipe, filled: true as const } }
        : built.record;
      // Who may answer it from the channel, stored on the card for the press
      // path and recorded beside the result so a rebuild keeps it.
      const record = route ? { ...shownCard, allowedSenders: route.allowedSenders } : shownCard;
      try {
        deps.store.create(record, { transcriptPath: deps.locateTranscript?.(sessionKey) ?? null });
      } catch (error) {
        return toolText({
          error: "ui_store_unavailable",
          message: `The card could not be stored: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      if (turn) {
        rememberWaiting(turn, record.uiId);
      }
      // In a tab beside the chat when asked for and there are tabs (the web chat); elsewhere the card is in the chat
      // and the result says so, never refused for it (private-repo/1p/plans/panels/ phase 3).
      let tabId: string | null = null;
      let tabNote: string | null = null;
      if ((params.placement ?? recipePlacement) === "tab") {
        if (onChannel || ctx.sandboxed || !sessionKey || !deps.showInTab) {
          tabNote = UI_SHOW_NO_TAB_HINT;
        } else {
          const placed = await deps.showInTab({
            sessionKey,
            uiId: record.uiId,
            title: record.title,
            ...(typeof params.tabId === "string" && params.tabId ? { tabId: params.tabId } : {}),
          });
          if (placed.ok) {
            tabId = placed.tabId;
          } else {
            tabNote = `The card is in the chat: ${placed.message}`;
          }
        }
      }
      const notes = [...fillNotes(), ...(tabNote ? [tabNote] : [])];
      // Saved once the card is stored, so a refused save never stops it.
      const saved =
        params.save === undefined ? null : saveShownCard(params.save, ctx, shownCard, filled !== null, projectId);
      const shown = toolText({
        uiId: record.uiId,
        status: record.wait ? "waiting" : "shown",
        actions: declaredActions.filter((action) => !record.finalActions.includes(action)),
        final: record.finalActions,
        ...(tabId ? { tabId } : {}),
        message: tabId
          ? record.wait
            ? UI_SHOW_TAB_WAITING_MESSAGE
            : UI_SHOW_TAB_SHOWN_MESSAGE
          : record.wait
            ? UI_SHOW_WAITING_MESSAGE
            : UI_SHOW_SHOWN_MESSAGE,
        ...(notes.length > 0 ? { hint: notes.join(" ") } : {}),
        ...(saved ? { save: saved } : {}),
      });
      if (route) {
        void deps.channels?.project(record, route);
      }
      // Kept in the transcript beside the result (never sent to the model,
      // left out of the chat's history) for the rebuild (`ui-cards/rebuild.ts`):
      // who may answer it on a channel, the project it was shown in (a chat moved since, or restored, keeps the card's
      // own: its files open in that project's workspace), and a filled card as it was shown, with a saved recipe's sample.
      const details = {
        ...(route ? { channel: { name: route.channel, allowedSenders: route.allowedSenders } } : {}),
        projectId: record.projectId,
        ...(filled
          ? { [FILL_DETAILS_KEY]: savedSample ? { ...filled.details, sample: savedSample } : filled.details }
          : {}),
      };
      return { ...shown, details };
    },
  });

  const uiUpdate = (ctx: UiToolContext): UiTool => buildUiUpdateTool(ctx, deps);

  return { uiShow, uiUpdate };
}

/** The installed cards runtime's two tools, or null before the boot install. */
export type UiToolsSource = () => ReturnType<typeof createUiTools> | null;

function unavailable(): UiToolResult {
  return toolText({ error: "ui_unavailable", message: UI_UNAVAILABLE_MESSAGE });
}

/** `ui_show` as the registrar binds it: present before the boot install, the installed tool when it runs. */
export function createUiShowTool(ctx: UiToolContext, resolveDeps: UiToolsSource): UiTool {
  return {
    name: UI_SHOW_TOOL_NAME,
    label: UI_SHOW_LABEL,
    description: ctx.sandboxed ? UI_SHOW_DESCRIPTION_SANDBOXED : UI_SHOW_DESCRIPTION,
    parameters: UiShowInput,
    async execute(id, params) {
      const tools = resolveDeps();
      return tools ? await tools.uiShow(ctx).execute(id, params) : unavailable();
    },
  };
}

/** `ui_update` as the registrar binds it: present before the boot install, the installed tool when it runs. */
export function createUiUpdateTool(ctx: UiToolContext, resolveDeps: UiToolsSource): UiTool {
  return {
    name: UI_UPDATE_TOOL_NAME,
    label: UI_UPDATE_LABEL,
    description: UI_UPDATE_DESCRIPTION,
    parameters: UiUpdateInput,
    async execute(id, params) {
      const tools = resolveDeps();
      return tools ? await tools.uiUpdate(ctx).execute(id, params) : unavailable();
    },
  };
}
