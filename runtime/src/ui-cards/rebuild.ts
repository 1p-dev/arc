import { readCarriedToolCall } from "../canon/tools-load-call.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import { isMidTurnMessageCustomType } from "../sessions/transcript-records.js";
import {
  answerData,
  type CardBuildDeps,
  createCardBuilder,
  planCardUpdate,
  reopenedNumbers,
  startOverData,
} from "./build.js";
import { parseUiResponseMarkers } from "./compose.js";
import { FILL_DETAILS_KEY, fillRecipe, isRecipeFill, withNeutralLabels, withoutAnswers } from "./recipes/fill.js";
import { getRecipe, type RecipeComponent } from "./recipes/index.js";
import { currentRecipeName } from "./recipes/renames.js";
import { readUiResponseStamp, type UiResponseStamp } from "./stamp.js";
import { type CardRecord, DISMISS_ACTION, REOPEN_ACTION } from "./types.js";

/**
 * Rebuild a session's cards from its transcript (seam S2: the transcript is
 * the truth, the table is a cache). Replays every `ui_show` tool call through
 * the same builder the tool ran, every `ui_update` through the same plan, and
 * every answering user entry through the same marker parser, in transcript
 * order along the active branch.
 *
 * A `ui_show` call that filled a recipe (`recipe` and `data`, DECISIONS 68;
 * components sent beside them were ignored, as the live call ignored them,
 * DECISIONS 71, `isRecipeFill`) is built from the card its result's details kept (`fill`:
 * the recipe's components, the head and the final actions as they were shown)
 * and the call's own data, so a recipe changed by a later release never
 * redraws an older card; a result with no such details is filled again from
 * the recipe as it ships, and left out when that recipe is gone. Either way
 * the card carries its recipe's name, marked filled, as the live call stored
 * it (a name from before the recipes were named by their shape read as the
 * one it has now, DECISIONS 75, `recipes/renames.ts`), and is a card like any
 * other after that: updates and answers replay. A call whose arguments do not
 * build is left out, and its updates and answers with it: among them a call
 * from the template phase, which sent no components (DECISIONS 76: never
 * released, nothing carried). An answer writes its values into the data
 * model and a reopen opens an answered card at the next round and revision,
 * through the same helpers the live path uses (`build.ts`). Deterministic: the same transcript gives the
 * same rows, timestamps taken from the entries.
 *
 * Who may answer here: a user entry that the operator's own chat wrote
 * (`external_user` on the webchat, or an old row with no provenance), and the
 * drained copy of a mid-turn steer. A marker typed through any other door
 * (a peer, a channel, a harness, the platform) never flips a card; the
 * neutraliser in `compose.ts` escapes it for the model as well.
 */

export const UI_SHOW_TOOL = "ui_show";
export const UI_UPDATE_TOOL = "ui_update";

export type TranscriptEntry = {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  message?: Record<string, unknown>;
  customType?: string;
  content?: unknown;
  details?: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The entries on the current branch, root first: walk the parent chain back from the last entry. */
export function activeBranch(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  const byId = new Map<string, TranscriptEntry>();
  for (const entry of entries) {
    if (typeof entry.id === "string") {
      byId.set(entry.id, entry);
    }
  }
  let leaf: TranscriptEntry | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (typeof entries[i]?.id === "string") {
      leaf = entries[i];
      break;
    }
  }
  const branch: TranscriptEntry[] = [];
  const seen = new Set<string>();
  let cursor: TranscriptEntry | undefined = leaf;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    branch.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return branch.toReversed();
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block) => isPlainObject(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => (block as { text: string }).text)
    .join("\n");
}

function operatorWroteIt(message: Record<string, unknown>): boolean {
  const provenance = normalizeInputProvenance(message.provenance);
  if (!provenance) {
    return true;
  }
  return (
    provenance.kind === "external_user" &&
    (provenance.sourceChannel === undefined || provenance.sourceChannel === "webchat")
  );
}

type ToolCallBlock = { id: string; name: string; args: Record<string, unknown> };

/**
 * The assistant's tool calls as they ran. A `tools_load` that carried a call ran that tool with those arguments
 * (`readCarriedToolCall`, the canon's one verdict), and is read as that call under the same id: since agents start without the
 * card tools, the progressive guard writes most `ui_show` and `ui_update` calls in that shape, and a rebuild that
 * read only the outer name dropped every such card from the store.
 */
function toolCalls(message: Record<string, unknown>): ToolCallBlock[] {
  if (!Array.isArray(message.content)) {
    return [];
  }
  const calls: ToolCallBlock[] = [];
  for (const block of message.content) {
    if (
      !isPlainObject(block) ||
      block.type !== "toolCall" ||
      typeof block.id !== "string" ||
      typeof block.name !== "string"
    ) {
      continue;
    }
    const raw = block.arguments ?? block.args ?? block.input;
    const carried = readCarriedToolCall(block.name, raw);
    if (carried) {
      calls.push({ id: block.id, name: carried.name, args: carried.args });
      continue;
    }
    calls.push({ id: block.id, name: block.name, args: isPlainObject(raw) ? raw : {} });
  }
  return calls;
}

/**
 * Who may answer a card from a channel, as its `ui_show` result recorded it
 * (`details.channel.allowedSenders`, slice 6). Null for a card shown only in
 * the web chat, and for transcripts written before it was recorded.
 */
function shownAllowedSenders(message: Record<string, unknown>): string[] | null {
  const details = message.details;
  const channel = isPlainObject(details) ? details.channel : undefined;
  const senders = isPlainObject(channel) ? channel.allowedSenders : undefined;
  if (
    !Array.isArray(senders) ||
    senders.length === 0 ||
    !senders.every((sender) => typeof sender === "string" && sender !== "")
  ) {
    return null;
  }
  return senders as string[];
}

/**
 * The project a card was shown in, as its `ui_show` result recorded it (`details.projectId`): a project's id, or null
 * for a chat with no project. Undefined for a transcript written before it was recorded, which the build reads from
 * the chat as it is now.
 */
function shownProjectId(message: Record<string, unknown>): string | null | undefined {
  const details = message.details;
  if (!isPlainObject(details) || !Object.hasOwn(details, "projectId")) {
    return undefined;
  }
  const projectId = details.projectId;
  return typeof projectId === "string" && projectId ? projectId : null;
}

function toolResultPayload(message: Record<string, unknown>): Record<string, unknown> | null {
  const text = textOf(message.content);
  if (!text.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The arguments a filled card was built from: the card its result's details kept, with the call's data and wait,
 * else the recipe filled again as it ships; null when neither can be had.
 */
function filledShowArgs(
  args: Record<string, unknown>,
  details: unknown,
): { name: string; show: Record<string, unknown> } | null {
  const kept = isPlainObject(details) ? details[FILL_DETAILS_KEY] : undefined;
  if (
    isPlainObject(kept) &&
    typeof kept.recipe === "string" &&
    typeof kept.title === "string" &&
    Array.isArray(kept.components)
  ) {
    const { recipe: name, sample, ...card } = kept;
    // The fill took out the person's answers the agent seeded (`withoutAnswers`, against the recipe's sample), gave a
    // page link with no words "See the page" and a row's disclosure with something to open and no words "Details"
    // (`withNeutralLabels`); the call's data says none of it. A saved recipe's sample is kept beside the card
    // (DECISIONS 100), so a recipe the project replaced since does not change the card; a bundled one's is the set's.
    const components = card.components as RecipeComponent[];
    const recipeSample = isPlainObject(sample) ? sample : getRecipe(currentRecipeName(name))?.data;
    const data = withNeutralLabels(components, withoutAnswers(recipeSample, components, args.data));
    return {
      name: currentRecipeName(name),
      show: { ...card, data, ...(args.wait !== undefined ? { wait: args.wait } : {}) },
    };
  }
  const recipe = typeof args.recipe === "string" ? getRecipe(currentRecipeName(args.recipe)) : undefined;
  const filled = recipe ? fillRecipe(recipe, args) : null;
  return recipe && filled?.ok ? { name: recipe.name, show: filled.show } : null;
}

export function rebuildSessionCards(params: {
  entries: readonly TranscriptEntry[];
  sessionKey: string;
  agentId?: string;
  deps: CardBuildDeps;
}): CardRecord[] {
  const builder = createCardBuilder(params.deps);
  const cards = new Map<string, CardRecord>();
  const shows = new Map<string, { args: Record<string, unknown> }>();
  const updates = new Map<string, { uiId: string; args: Record<string, unknown> }>();

  const settle = (press: UiResponseStamp, values: Record<string, unknown>, entryId: string, at: string): void => {
    const card = cards.get(press.uiId);
    if (!card || press.round !== card.round || press.revision !== card.revision) {
      return;
    }
    if (press.action === REOPEN_ACTION) {
      if (card.state === "answered") {
        // A deck's Start over clears its marks as the door did; any other reopen keeps the answer chosen.
        cards.set(card.uiId, {
          ...card,
          state: "open",
          ...reopenedNumbers(card),
          data: startOverData(card, values) ?? card.data,
          answeredEntryId: null,
          updatedAt: at,
        });
      }
      return;
    }
    if (card.state !== "open") {
      return;
    }
    if (press.action === DISMISS_ACTION) {
      cards.set(card.uiId, { ...card, state: "closed", updatedAt: at });
    } else if (card.finalActions.includes(press.action)) {
      cards.set(card.uiId, {
        ...card,
        state: "answered",
        data: answerData(card.data, values),
        answeredEntryId: entryId,
        updatedAt: at,
      });
    }
  };
  // The metadata the door stamped is the first word; the marker in the text
  // is the second, for rows written before the stamp existed. Both agree on a
  // press, so the card settles once. The stamp carries no values: they are in
  // the press's own marker, the one with the stamp's card, round and revision.
  const answer = (text: string, entryId: string, at: string, stamp?: UiResponseStamp): void => {
    const markers = parseUiResponseMarkers(text);
    if (stamp) {
      const own = markers.find(
        (marker) =>
          marker.uiId === stamp.uiId &&
          marker.body.action === stamp.action &&
          marker.body.round === stamp.round &&
          marker.body.revision === stamp.revision,
      );
      settle(stamp, own?.body.values ?? {}, entryId, at);
    }
    for (const marker of markers) {
      settle({ uiId: marker.uiId, ...marker.body }, marker.body.values, entryId, at);
    }
  };

  for (const entry of activeBranch(params.entries)) {
    if (entry.type === "custom_message" && isMidTurnMessageCustomType(entry.customType)) {
      const details = isPlainObject(entry.details) ? entry.details : {};
      const display = typeof details.displayText === "string" ? details.displayText : textOf(entry.content);
      answer(display, entry.id, entry.timestamp, readUiResponseStamp({ uiResponse: details.uiResponse }));
      continue;
    }
    if (entry.type !== "message" || !isPlainObject(entry.message)) {
      continue;
    }
    const message = entry.message;
    if (message.role === "assistant") {
      for (const call of toolCalls(message)) {
        if (call.name === UI_SHOW_TOOL) {
          shows.set(call.id, { args: call.args });
        } else if (call.name === UI_UPDATE_TOOL && typeof call.args.uiId === "string") {
          updates.set(call.id, { uiId: call.args.uiId, args: call.args });
        }
      }
      continue;
    }
    if (message.role === "toolResult") {
      const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
      const show = shows.get(toolCallId);
      if (show) {
        shows.delete(toolCallId);
        // Read only for a card's own result: a long chat holds tens of megabytes of other tools' JSON.
        const payload = toolResultPayload(message);
        const uiId = payload && typeof payload.uiId === "string" ? payload.uiId : null;
        if (!uiId || (payload && typeof payload.error === "string")) {
          continue;
        }
        const filled = isRecipeFill(show.args) ? filledShowArgs(show.args, message.details) : null;
        if (isRecipeFill(show.args) && !filled) {
          continue;
        }
        const projectId = shownProjectId(message);
        const built = builder.build(
          filled ? filled.show : show.args,
          { sessionKey: params.sessionKey, agentId: params.agentId, ...(projectId !== undefined ? { projectId } : {}) },
          { uiId, at: entry.timestamp },
        );
        if (built.ok) {
          const allowedSenders = shownAllowedSenders(message);
          const record = filled
            ? { ...built.record, recipe: { name: filled.name, filled: true as const } }
            : built.record;
          cards.set(uiId, allowedSenders ? { ...record, allowedSenders } : record);
        }
        continue;
      }
      const update = updates.get(toolCallId);
      if (update) {
        updates.delete(toolCallId);
        const payload = toolResultPayload(message);
        const card = cards.get(update.uiId);
        if (!card || !payload || typeof payload.error === "string") {
          continue;
        }
        const plan = planCardUpdate(card, update.args, { limits: params.deps.limits });
        if (!plan.ok || plan.unchanged) {
          continue;
        }
        cards.set(card.uiId, {
          ...card,
          data: plan.data,
          state: plan.state,
          round: plan.round,
          revision: plan.revision,
          updatedAt: entry.timestamp,
          ...(plan.reset ? { answeredEntryId: null } : {}),
        });
      }
      continue;
    }
    if (message.role === "user" && operatorWroteIt(message)) {
      answer(textOf(message.content), entry.id, entry.timestamp, readUiResponseStamp(message));
    }
  }
  return [...cards.values()];
}
