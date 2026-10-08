import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { answerData, type CardBuildDeps, createCardBuilder, planCardUpdate, reopenedNumbers } from "./build.js";
import { parseUiResponseMarkers } from "./compose.js";
import { picturesFromFills, readPictureFills } from "./pictures.js";
import { readUiResponseStamp, type UiResponseStamp } from "./stamp.js";
import { type CardRecord, DISMISS_ACTION, REOPEN_ACTION } from "./types.js";

/**
 * Rebuild a session's cards from its transcript (seam S2: the transcript is
 * the truth, the table is a cache). Replays every `ui_show` tool call through
 * the same builder the tool ran, every `ui_update` through the same plan, and
 * every answering user entry through the same marker parser, in transcript
 * order along the active branch. An answer writes its values into the data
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
  return provenance.kind === "external_user" && (provenance.sourceChannel === undefined || provenance.sourceChannel === "webchat");
}

type ToolCallBlock = { id: string; name: string; args: Record<string, unknown> };

function toolCalls(message: Record<string, unknown>): ToolCallBlock[] {
  if (!Array.isArray(message.content)) {
    return [];
  }
  const calls: ToolCallBlock[] = [];
  for (const block of message.content) {
    if (!isPlainObject(block) || block.type !== "toolCall" || typeof block.id !== "string" || typeof block.name !== "string") {
      continue;
    }
    const raw = block.arguments ?? block.args ?? block.input;
    calls.push({ id: block.id, name: block.name, args: isPlainObject(raw) ? raw : {} });
  }
  return calls;
}

/**
 * The template version a `ui_show` result says its card was drawn from
 * (`details.template`, written by the tool beside the result), when it names
 * the template the call asked for. Absent in transcripts written before it
 * was recorded, which rebuild at the current version as they always did.
 */
function shownTemplateVersion(message: Record<string, unknown>, args: Record<string, unknown>): number | undefined {
  const details = message.details;
  const template = isPlainObject(details) ? details.template : undefined;
  if (!isPlainObject(template) || typeof args.template !== "string") {
    return undefined;
  }
  const version = template.version;
  return template.name === args.template.trim() && Number.isSafeInteger(version) && (version as number) >= 1
    ? (version as number)
    : undefined;
}

/**
 * Whether a `ui_show` result says its card was drawn from the built-in
 * templates alone (`details.template.builtin`, a sandboxed agent's card), so
 * the rebuild never draws it from a project's template or a saved view.
 */
function shownBuiltinOnly(message: Record<string, unknown>): boolean {
  const details = message.details;
  const template = isPlainObject(details) ? details.template : undefined;
  return isPlainObject(template) && template.builtin === true;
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
  if (!Array.isArray(senders) || senders.length === 0 || !senders.every((sender) => typeof sender === "string" && sender !== "")) {
    return null;
  }
  return senders as string[];
}

/**
 * The pictures a `ui_show` or `ui_update` result says it filled in from the
 * session's pages (`details.filled`), as a lookup the build fills from again:
 * the rebuild draws the same pictures without reading anything but this entry.
 * Undefined when it filled none, or for a transcript written before.
 */
function shownPictures(message: Record<string, unknown>) {
  const details = message.details;
  const fills = readPictureFills(isPlainObject(details) ? details.filled : undefined);
  return fills.length > 0 ? picturesFromFills(fills) : undefined;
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
        cards.set(card.uiId, { ...card, state: "open", ...reopenedNumbers(card), answeredEntryId: null, updatedAt: at });
      }
      return;
    }
    if (card.state !== "open") {
      return;
    }
    if (press.action === DISMISS_ACTION) {
      cards.set(card.uiId, { ...card, state: "closed", updatedAt: at });
    } else if (card.finalActions.includes(press.action)) {
      cards.set(card.uiId, { ...card, state: "answered", data: answerData(card.data, values), answeredEntryId: entryId, updatedAt: at });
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
    if (entry.type === "custom_message" && entry.customType === MID_TURN_MESSAGE_CUSTOM_TYPE) {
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
      const payload = toolResultPayload(message);
      const show = shows.get(toolCallId);
      if (show) {
        shows.delete(toolCallId);
        const uiId = payload && typeof payload.uiId === "string" ? payload.uiId : null;
        if (!uiId || (payload && typeof payload.error === "string")) {
          continue;
        }
        const templateVersion = shownTemplateVersion(message, show.args);
        const pictures = shownPictures(message);
        const built = builder.build(
          show.args,
          {
            sessionKey: params.sessionKey,
            agentId: params.agentId,
            ...(templateVersion !== undefined ? { templateVersion } : {}),
            ...(shownBuiltinOnly(message) ? { builtinTemplatesOnly: true } : {}),
            ...(pictures ? { pictures } : {}),
          },
          { uiId, at: entry.timestamp },
        );
        if (built.ok) {
          const allowedSenders = shownAllowedSenders(message);
          cards.set(uiId, allowedSenders ? { ...built.record, allowedSenders } : built.record);
        }
        continue;
      }
      const update = updates.get(toolCallId);
      if (update) {
        updates.delete(toolCallId);
        const card = cards.get(update.uiId);
        if (!card || !payload || typeof payload.error === "string") {
          continue;
        }
        const pictures = shownPictures(message);
        const plan = planCardUpdate(card, update.args, {
          limits: params.deps.limits,
          refill: (target, templateData) => builder.refill(target, templateData, pictures),
        });
        if (!plan.ok || plan.unchanged) {
          continue;
        }
        cards.set(card.uiId, {
          ...card,
          data: plan.data,
          ...(plan.refilled ? { spec: plan.refilled.spec, template: plan.refilled.template } : {}),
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
