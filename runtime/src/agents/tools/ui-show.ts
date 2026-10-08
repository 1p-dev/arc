import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { type CardBuildDeps, createCardBuilder } from "../../ui-cards/build.js";
import type { CardChannels, CardChannelTurnContext } from "../../ui-cards/channels/channels.js";
import { newUiId } from "../../ui-cards/ids.js";
import { lazyPictures, type PictureLookup } from "../../ui-cards/pictures.js";
import type { TemplateGuideView } from "../../ui-cards/registry/guide.js";
import type { UiInstancesStore } from "../../ui-cards/store.js";
import type { LocatedError, PictureFill } from "../../ui-cards/types.js";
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
 * What the registrar binds is `createUiShowTool` and `createUiUpdateTool`:
 * the tools exist before the boot install (the registrar probes every factory
 * for its name, and `tools_search` lists what it finds) and resolve the
 * installed runtime's tools when they run, refusing by name before it, the
 * way `ui_templates` resolves the registry.
 */

export const UI_SHOW_TOOL_NAME = "ui_show";
export const UI_UPDATE_TOOL_NAME = "ui_update";

export const UI_SHOW_WAITING_MESSAGE = "Card shown. The answer arrives as the next user message. End your turn now.";
export const UI_SHOW_SHOWN_MESSAGE = "Card shown. Carry on.";
export const UI_INVALID_HINT =
  "Fix the listed paths and call ui_show again in this turn. Load the ui-cards skill for the component list and the rules.";
export const UI_INVALID_TEMPLATE_HINT =
  "Fix the listed paths against the template's fields below and call ui_show again in this turn.";
export const UI_UNSUPPORTED_CHANNEL_MESSAGE =
  "Cards cannot be shown on this channel. Ask in words here; for a form or a secret, ask the person to answer in Easy, where the card can be shown.";
export const UI_UNAVAILABLE_MESSAGE =
  "Cards are not available on this runtime right now. Ask in words, and never ask for a secret in chat.";

export const UI_SHOW_GUIDE_MESSAGE =
  "Nothing is shown yet: this is how to fill the template. Call ui_show again with template, title and data in this shape, filled with what you found.";

export const UI_SHOW_LABEL = "Show Card";
export const UI_SHOW_DESCRIPTION =
  "Show the operator a card in the chat: what you found (places, stays, products, a comparison), choices, a form, a plan, progress. " +
  "With a lot to show, compose it from components to fit the data (the ui-cards skill), every field you have and several pictures per item. For a simple shape use a template: called with only the template, it returns its fields, what to show and an example; then call it with data. " +
  "When the card waits for an answer, STOP after this call and end the turn: the answer arrives as the next user message. " +
  "A display card returns at once and you carry on.";

/**
 * What the registrar hands a per-run tool factory, the part these tools read:
 * the session and agent, and where this turn's replies go and who sent it,
 * which decides whether a card is also sent to a channel (slice 6).
 */
export type UiToolContext = CardChannelTurnContext & {
  sessionKey?: string;
  agentId?: string;
  /**
   * A sandboxed agent's run: its cards draw built-in templates only, never a
   * project's own template or a saved view (`ExpandContext.builtinOnly`).
   */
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
   * A template as the chat's project resolves it, taught (`ui-cards/registry/guide.ts`); null for an unknown name.
   * `builtinOnly` for a sandboxed agent: the built-ins alone.
   */
  templateGuide?: (name: string, sessionKey: string, options?: { builtinOnly?: boolean }) => TemplateGuideView | null;
  /**
   * The pictures this chat's own tools returned, by page (`ui-cards/pictures.ts`
   * `readSessionPictures` over its transcript), for the items of a template
   * card that name a page and have no picture. Read only when a card has one.
   */
  sessionPictures?: (sessionKey: string) => PictureLookup;
  /** Told when filled pictures were left out because the filled card did not build. */
  onPicturesDropped?: (info: { sessionKey: string; tool: string; dropped: PictureFill[] }) => void;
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
  required: ["title"],
  properties: {
    title: { type: "string", description: "The card's head: what the card is, in a few words." },
    summary: { type: "string", description: "The line under the title: the fact that frames the rest (dates, place, how many)." },
    template: {
      type: "string",
      description: "A template name from the quick list (confirm, choice-cards, form, ...). Exactly one of template or components.",
    },
    data: {
      type: "object",
      description: "The data model: the template's input, or the values the components bind. A JSON object.",
    },
    components: {
      type: "array",
      items: { type: "object" },
      description: "A2UI v0.9.1 components, flat: {id, component: \"Text\", ...props}, one with id root; children as [ids] or {componentId, path}. Exactly one of template or components.",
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

/** A `ui_show` that names a template and passes no data, or an empty object. */
function templateAskedWithoutData(params: Record<string, unknown>): boolean {
  if (typeof params.template !== "string" || !params.template.trim() || params.components !== undefined) {
    return false;
  }
  const data = params.data;
  return data === undefined || data === null || (typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0);
}

export function toolText(payload: unknown): UiToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/** Where the filled pictures sit, as the agent addresses its own data (`/data/hotels/0/image`). */
export function filledPaths(filled: readonly PictureFill[] | undefined): string[] {
  return (filled ?? []).map((fill) => `/data${fill.path}`);
}

/**
 * A refused card: at most eight located errors and what to do. A refused
 * template fill carries the template taught (its fields, what to show and an
 * example), so the next call is made knowing the shape rather than guessing
 * it again (DECISIONS 49: the teaching arrives at the moment of use).
 */
export function invalidResult(errors: LocatedError[], guide?: TemplateGuideView | null): UiToolResult {
  return toolText({
    error: "ui_invalid",
    errors: errors.slice(0, MAX_LOCATED_ERRORS),
    hint: guide ? UI_INVALID_TEMPLATE_HINT : UI_INVALID_HINT,
    ...(guide ? { guide } : {}),
  });
}

export function createUiTools(deps: UiToolsDeps): {
  uiShow: (ctx: UiToolContext) => UiTool;
  uiUpdate: (ctx: UiToolContext) => UiTool;
} {
  const builder = createCardBuilder(deps);
  const newId = deps.newId ?? newUiId;
  const picturesFor = (sessionKey: string): PictureLookup | undefined => {
    const read = deps.sessionPictures;
    return read && sessionKey ? lazyPictures(() => read(sessionKey)) : undefined;
  };

  const uiShow = (ctx: UiToolContext): UiTool => ({
    name: UI_SHOW_TOOL_NAME,
    label: UI_SHOW_LABEL,
    description: UI_SHOW_DESCRIPTION,
    parameters: UiShowInput,
    async execute(_id, params) {
      // A turn on a channel shows its card there too when the channel can
      // answer it (Telegram first, `ui-cards/channels`); any other channel is
      // refused as before.
      const onChannel = Boolean(ctx.messageChannel && ctx.messageChannel !== INTERNAL_MESSAGE_CHANNEL);
      const route = onChannel ? (deps.channels?.routeFor(ctx) ?? null) : null;
      if (onChannel && !route) {
        return toolText({ error: "ui_unsupported_channel", message: UI_UNSUPPORTED_CHANNEL_MESSAGE });
      }
      const sessionKey = ctx.sessionKey ?? "";
      const builtinTemplatesOnly = ctx.sandboxed === true;
      const pictures = picturesFor(sessionKey);
      const built = builder.build(
        params,
        {
          sessionKey,
          agentId: ctx.agentId,
          ...(builtinTemplatesOnly ? { builtinTemplatesOnly } : {}),
          ...(pictures ? { pictures } : {}),
        },
        { uiId: newId(), at: new Date(deps.now()).toISOString() },
      );
      if (!built.ok) {
        // A template asked for with no data is the agent reaching for it before
        // it knows it (DECISIONS 49): the template taught, in place of the
        // refusal. A template that needs no data was shown above.
        const templateName = typeof params.template === "string" ? params.template.trim() : "";
        const guide =
          templateName && params.components === undefined
            ? (deps.templateGuide?.(templateName, sessionKey, builtinTemplatesOnly ? { builtinOnly: true } : undefined) ?? null)
            : null;
        if (guide && templateAskedWithoutData(params)) {
          return toolText({ status: "guide", ...guide, message: UI_SHOW_GUIDE_MESSAGE });
        }
        return invalidResult(built.errors, guide);
      }
      const { declaredActions } = built;
      if (built.droppedPictures) {
        deps.onPicturesDropped?.({ sessionKey, tool: UI_SHOW_TOOL_NAME, dropped: built.droppedPictures });
      }
      const filled = built.record.template?.filled ?? [];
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
        // The pictures put in from pages this chat fetched or searched, so the
        // agent does not go and find them again.
        ...(filled.length > 0 ? { filled: filledPaths(filled) } : {}),
        message: record.wait ? UI_SHOW_WAITING_MESSAGE : UI_SHOW_SHOWN_MESSAGE,
      });
      if (route) {
        void deps.channels?.project(record, route);
      }
      // The template version this card was drawn from (and that it was drawn
      // from the built-ins alone), who may answer it on a channel, and the
      // pictures filled in, kept in the transcript beside the result (never
      // sent to the model, left out of the chat's history), so the rebuild
      // draws the same card and not one saved since, keeps its allowed senders
      // and fills the same pictures without reading anything else
      // (`ui-cards/rebuild.ts`).
      const details = {
        ...(record.template
          ? {
              template: {
                name: record.template.name,
                version: record.template.version,
                ...(builtinTemplatesOnly ? { builtin: true } : {}),
              },
            }
          : {}),
        ...(route ? { channel: { name: route.channel, allowedSenders: route.allowedSenders } } : {}),
        ...(filled.length > 0 ? { filled } : {}),
      };
      return Object.keys(details).length > 0 ? { ...shown, details } : shown;
    },
  });

  const uiUpdate = (ctx: UiToolContext): UiTool => {
    const pictures = picturesFor(ctx.sessionKey ?? "");
    return buildUiUpdateTool(ctx, {
      ...deps,
      refill: (card, templateData) => {
        const built = builder.refill(card, templateData, pictures);
        if (built.ok && built.droppedPictures) {
          deps.onPicturesDropped?.({ sessionKey: card.sessionKey, tool: UI_UPDATE_TOOL_NAME, dropped: built.droppedPictures });
        }
        return built;
      },
    });
  };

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
    description: UI_SHOW_DESCRIPTION,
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
