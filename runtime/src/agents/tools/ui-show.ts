import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { type CardBuildDeps, createCardBuilder } from "../../ui-cards/build.js";
import type { CardChannels, CardChannelTurnContext } from "../../ui-cards/channels/channels.js";
import { newUiId } from "../../ui-cards/ids.js";
import {
  type MissingPicture,
  missingPictures,
  NO_PICTURES_DETAILS_KEY,
  noPicturesMessage,
  type SessionPictures,
  UI_NO_PICTURES_ERROR,
} from "../../ui-cards/pictures.js";
import { getRecipe, nearestRecipeName as nearestName, type Recipe, recipeNames, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import type { UiInstancesStore } from "../../ui-cards/store.js";
import { type LocatedError, RETIRED_CARD_KEY } from "../../ui-cards/types.js";
import { MAX_LOCATED_ERRORS } from "../../ui-cards/validate.js";
import { buildUiUpdateTool, UI_UPDATE_DESCRIPTION, UI_UPDATE_LABEL, UiUpdateInput } from "./ui-update.js";

/**
 * `ui_show` and `ui_update` (seam S3): the agent-facing card tools.
 *
 * `createUiTools` takes its collaborators as parameters and returns one
 * factory per tool; the run's tool context (session, agent, channel) is
 * applied by the registrar, exactly as the other per-run tools are built.
 * Tests inject fakes of the catalogue validator and the expander; boot wires
 * the real ones. The pure build lives in `ui-cards/build.ts`, which the
 * transcript rebuild replays with the same arguments.
 *
 * The result tells the agent what happens next. A card that waits returns
 * `waiting` and the message says to end the turn: the answer arrives as the
 * next user message. A display card returns `shown` and the agent carries
 * on. An invalid card returns `ui_invalid` with at most eight located errors
 * and a hint, so the agent fixes it in the same turn.
 *
 * A valid card with links and no picture, whose pages this chat already holds
 * pictures for, is refused once with `ui_no_pictures`, each link with its
 * picture (`ui-cards/pictures.ts`, lane cards-pictures-door). The guard lives
 * here at the door and not in `ui-cards/build.ts`, which the transcript
 * rebuild replays: a card that was shown is rebuilt without asking again.
 *
 * `ui_show` with only `recipe` shows nothing: it returns that a2ui recipe
 * (`ui-cards/recipes`, DECISIONS 60), a finished card for the agent to change
 * and send as its own components. The result reads as lines before the card:
 * when the recipe fits, what to vary and what to do with it (no skill), then
 * the card as one JSON object (its title, summary, components, data and final
 * actions). A sandboxed agent gets the recipes that ask (`SANDBOX_RECIPES`)
 * and no other. A call that still names its card under the key recipes
 * retired (`RETIRED_CARD_KEY`; an old chat's history can show one) is refused
 * with the recipe to start from.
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
export const UI_INVALID_HINT =
  "Fix the listed paths and call ui_show again in this turn. Load the ui-cards skill for the component list and the rules.";
/** A sandboxed agent cannot load the skill. */
export const UI_INVALID_HINT_SANDBOXED = "Fix the listed paths and call ui_show again in this turn, keeping to the recipe's components.";
export const UI_UNSUPPORTED_CHANNEL_MESSAGE =
  "Cards cannot be shown on this channel. Ask in words here; for a form or a secret, ask the person to answer in Easy, where the card can be shown.";
export const UI_UNAVAILABLE_MESSAGE =
  "Cards are not available on this runtime right now. Ask in words, and never ask for a secret in chat.";

/**
 * The instruction a recipe comes with, the nano's in one line (lane
 * cards-teach-4): on mai at 478cef247 every hotel ask fetched `stays`, then
 * loaded the `ui-cards` skill to work out how to change it, and composed
 * something else. The recipe is the whole of what it needs.
 */
export const UI_SHOW_RECIPE_MESSAGE =
  "Nothing is shown yet. Change this card's data and anything that does not fit (leave out what you do not have), then send it with ui_show as your own title, summary, components, data and finalActions. It needs no skill.";

export const UI_SHOW_LABEL = "Show Card";
const UI_SHOW_WAIT_SENTENCES =
  "When the card waits for an answer, STOP after this call and end the turn: the answer arrives as the next user message. " +
  "A display card returns at once and you carry on.";
export const UI_SHOW_DESCRIPTION =
  "Show the person a card in the chat: what you found (places, stays, products, a comparison), choices, a form, a plan, progress. " +
  "Start from an a2ui recipe when one is close: called with only recipe, it returns a finished card to adapt (title, summary, components, data) and shows nothing. When none is close, load the ui-cards skill and compose the card from components, every field you have and several pictures per item. " +
  UI_SHOW_WAIT_SENTENCES;
/** A sandboxed agent asks with the asking recipes and cannot load the skill. */
export const UI_SHOW_DESCRIPTION_SANDBOXED =
  "Show the person a card in the chat: a question, a confirmation or a form. " +
  "Start from an a2ui recipe: called with only recipe, it returns a finished card to adapt (title, summary, components, data) and shows nothing. " +
  UI_SHOW_WAIT_SENTENCES;

/**
 * What the registrar hands a per-run tool factory, the part these tools read:
 * the session and agent, and where this turn's replies go and who sent it,
 * which decides whether a card is also sent to a channel (slice 6).
 */
export type UiToolContext = CardChannelTurnContext & {
  sessionKey?: string;
  agentId?: string;
  /** A sandboxed agent's run: the asking recipes only, and no skill to point it at. */
  sandboxed?: boolean;
};

export type UiToolsDeps = CardBuildDeps & {
  store: UiInstancesStore;
  now: () => number;
  /** The session's transcript path, so the answer watcher can find the card. */
  locateTranscript?: (sessionKey: string) => string | null;
  /** Test seam: the id generator. */
  newId?: () => string;
  /** Cards on channels (slice 6): where a card shown in a channel turn goes, and the send. */
  channels?: Pick<CardChannels, "routeFor" | "project">;
  /**
   * The pictures this chat's own tools returned, by page, and the pages a
   * picture refusal already named in this turn (`ui-cards/pictures.ts`
   * `readSessionPictures` over its transcript). Read only for a card with
   * links and no picture; without it the picture guard is off.
   */
  sessionPictures?: (sessionKey: string) => SessionPictures | null;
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
      description: "An a2ui recipe's name from the Recipes list. Alone, it returns that finished card to adapt and shows nothing.",
    },
    title: { type: "string", description: "The card's head: what the card is, in a few words. Required to show a card." },
    summary: { type: "string", description: "The line under the title: the fact that frames the rest (dates, place, how many)." },
    components: {
      type: "array",
      items: { type: "object" },
      description: "A2UI v0.9.1 components, flat: {id, component: \"Text\", ...props}, one with id root; children as [ids] or {componentId, path}.",
    },
    data: {
      type: "object",
      description: "The data model: the values the components bind. A JSON object.",
    },
    wait: {
      type: "boolean",
      description: "Wait for the operator's answer (default: true when the card has final actions). A display card sets false.",
    },
    finalActions: {
      type: "array",
      items: { type: "string" },
      description: "The action names that answer the card once. Other actions are repeatable.",
    },
  },
} as const;

/**
 * The recipe each card name retired with DECISIONS 60 is closest to, for the
 * refusal of a call that still passes the retired key (an old chat's history
 * can show one). A name that is a recipe's needs no entry.
 */
const RECIPE_FOR_RETIRED: Readonly<Record<string, string>> = Object.freeze({
  "choice-cards": "question",
  "option-list": "options",
  hotels: "stays",
  restaurants: "places",
  events: "places",
  items: "results",
  people: "results",
  recipe: "cooking",
});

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
  const text = [`Recipe ${recipe.name}, when: ${recipe.when}`, `Vary: ${recipe.vary}`, UI_SHOW_RECIPE_MESSAGE, JSON.stringify(card)].join("\n");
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

/** `ui_show { recipe }`: the recipe, or a refusal naming the ones there are. Shows nothing either way. */
function answerRecipe(name: string, ctx: UiToolContext): UiToolResult {
  const allowed = recipesFor(ctx);
  const recipe = allowed.includes(name.trim()) ? getRecipe(name) : undefined;
  if (recipe) {
    return recipeResult(recipe);
  }
  const suggestion = nearestName(name, allowed);
  return toolText({
    error: "ui_invalid",
    errors: [
      {
        path: "/recipe",
        message: `no recipe "${name}"`,
        hint: suggestion ? `did you mean "${suggestion}"?` : `Recipes: ${allowed.join(", ")}.`,
      },
    ],
    hint: `Call ui_show with only recipe, one of: ${allowed.join(", ")}.`,
  });
}

/**
 * What `ui_show` answers a call that still passes the retired key: the error at that key with the recipe to start
 * from, among `allowed`. Exported for the fluency harness, which judges a reply the way the tool does.
 */
export function retiredKeyRefusal(
  name: unknown,
  allowed: readonly string[],
): { errors: Array<{ path: string; message: string; hint?: string }>; hint: string } {
  const asked = typeof name === "string" ? name.trim() : "";
  const mapped = RECIPE_FOR_RETIRED[asked] ?? asked;
  const start = allowed.includes(mapped) ? mapped : (nearestName(asked, allowed) ?? allowed[0]);
  return {
    errors: [
      {
        path: `/${RETIRED_CARD_KEY}`,
        message: "not a ui_show argument: cards start from an a2ui recipe",
        ...(start ? { hint: `ui_show with only recipe: "${start}" returns a finished card to adapt.` } : {}),
      },
    ],
    hint: `Call ui_show with only recipe, then with your own title and components. Recipes: ${allowed.join(", ")}.`,
  };
}

/** A call that still passes the retired key: refused with the recipe to start from. */
function retiredKeyRefused(name: unknown, ctx: UiToolContext): UiToolResult {
  return toolText({ error: "ui_invalid", ...retiredKeyRefusal(name, recipesFor(ctx)) });
}

export function toolText(payload: unknown): UiToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/**
 * A card with links and no picture, refused once: the message lists each link
 * with the picture the chat holds for it. The links are recorded beside the
 * result (`details`, kept in the transcript and never sent to the model), so
 * the same card sent again in this turn is shown.
 */
export function noPicturesResult(missing: readonly MissingPicture[]): UiToolResult {
  return {
    ...toolText({ error: UI_NO_PICTURES_ERROR, message: noPicturesMessage(missing) }),
    details: { [NO_PICTURES_DETAILS_KEY]: missing.map((link) => ({ ...link })) },
  };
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
      if (params[RETIRED_CARD_KEY] !== undefined) {
        return retiredKeyRefused(params[RETIRED_CARD_KEY], ctx);
      }
      // A recipe asked for on its own is the agent reaching for a card to
      // start from: it is returned, and nothing is shown or stored.
      if (typeof params.recipe === "string" && params.components === undefined) {
        return answerRecipe(params.recipe, ctx);
      }
      const sessionKey = ctx.sessionKey ?? "";
      // The recipe it started from is the agent's own business: the card is its components.
      const card = { ...params };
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
      const built = builder.build(card, { sessionKey, agentId: ctx.agentId }, { uiId: newId(), at: new Date(deps.now()).toISOString() });
      if (!built.ok) {
        return invalidResult(built.errors, ctx.sandboxed === true);
      }
      // A card whose items link to pages this chat holds pictures for, and
      // that draws none, goes back once with the pictures (chat 8885b3a2). A
      // sandboxed agent is never asked.
      const readPictures = deps.sessionPictures;
      if (!ctx.sandboxed && readPictures && sessionKey) {
        const missing = missingPictures(built.record, () => readPictures(sessionKey));
        if (missing.length > 0) {
          return noPicturesResult(missing);
        }
      }
      const { declaredActions } = built;
      // Who may answer it from the channel, stored on the card for the press
      // path and recorded beside the result so a rebuild keeps it.
      const record = route ? { ...built.record, allowedSenders: route.allowedSenders } : built.record;
      try {
        deps.store.create(record, { transcriptPath: deps.locateTranscript?.(sessionKey) ?? null });
      } catch (error) {
        return toolText({
          error: "ui_store_unavailable",
          message: `The card could not be stored: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      const shown = toolText({
        uiId: record.uiId,
        status: record.wait ? "waiting" : "shown",
        actions: declaredActions.filter((action) => !record.finalActions.includes(action)),
        final: record.finalActions,
        message: record.wait ? UI_SHOW_WAITING_MESSAGE : UI_SHOW_SHOWN_MESSAGE,
      });
      if (route) {
        void deps.channels?.project(record, route);
      }
      // Who may answer it on a channel, kept in the transcript beside the
      // result (never sent to the model, left out of the chat's history), so
      // the rebuild keeps its allowed senders (`ui-cards/rebuild.ts`).
      return route ? { ...shown, details: { channel: { name: route.channel, allowedSenders: route.allowedSenders } } } : shown;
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
