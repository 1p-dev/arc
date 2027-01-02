import { readEditableFieldPaths, resolveBindingPath, sameFieldValue } from "../canon/a2ui-chat-catalogue.mjs";
import type { CardEdits, CardEditsStore } from "./card-edits-store.js";
import { checkValues, normalizeChoiceValues } from "./card-values.js";
import { isUiId } from "./ids.js";
import type { UiInstancesStore } from "./store.js";
import type { CardLimits, CardRecord } from "./types.js";

/**
 * A card's edits reach the agent (private-repo task card-edits-reach-the-agent): what the person types into an
 * open card is saved as they type (`ui.cards.saveValues`), the agent is told silently which fields changed since it
 * last saw them, never their values, and reads the values when it needs them (`ui_update { read: true }`).
 *
 * A save is refused unless every check holds, in this order: the request is well formed; the connection is the
 * operator's own chat UI; the card is this chat's (a card of another chat, or none, is refused alike, so a refusal
 * never says whether an id exists); the card is open (an answered, closed or in-flight card takes no edits); the save
 * is for the card's round and revision; it is not one save too many; and every value is for one of the card's own
 * input fields (`readEditableFieldPaths`, never a vault field), typed, sized and among its options as a press's are
 * (`checkValues`), with the card's data still within its limit once they are laid over it.
 */

export type CardEditsRefusalCode =
  | "invalid_request"
  | "not_operator"
  | "unknown_card"
  | "not_open"
  | "stale"
  | "rate_limited"
  | "invalid_values";

export type SaveCardValuesResult =
  | { ok: true }
  | { ok: false; code: CardEditsRefusalCode; message: string; path?: string };

/** What the agent is told about one card: its fields that changed since it last saw them, by key. Never the values. */
export type CardEditNotice = { sessionKey: string; uiId: string; title: string; fields: string[]; at: number };

/** The card's fields as the person has them now, by key, and the keys that differ from what the card drew. */
export type CardValuesRead = { values: Record<string, unknown>; edited: string[] };

export type CardEditsService = {
  save(input: { raw: unknown; sessionKey: string; operatorChat: boolean }): SaveCardValuesResult;
  /** What the agent reads (`ui_update { read: true }`); what it read becomes what it last saw. */
  read(card: CardRecord): CardValuesRead;
};

/** The most saves one card takes in a window: a save every two seconds of typing is 30 a minute. */
export const DEFAULT_SAVE_RATE_LIMIT = { max: 30, windowMs: 60 * 1000 } as const;

const UNKNOWN_CARD = "No open card with that id in this chat.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The card's input fields, by key (the path without its slash, as a press names them). */
export function editableFieldKeys(card: Pick<CardRecord, "spec">): string[] {
  return readEditableFieldPaths(card.spec.components).map((path) => path.slice(1));
}

/** Each input field's value in the data the card drew. */
function drawnValues(card: CardRecord, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, resolveBindingPath(`/${key}`, card.data, "")]));
}

/** The keys whose values differ, in field order. */
function changedKeys(keys: string[], now: Record<string, unknown>, before: Record<string, unknown>): string[] {
  return keys.filter((key) => !sameFieldValue(now[key], before[key]));
}

/**
 * Whether a press's values differ from what the card drew in any of its input fields: read when the press is taken,
 * while the card's data is still what it drew (the answer's values become its data when it lands).
 */
export function pressChangedCard(card: CardRecord, values: Record<string, unknown>, notesPath?: string): boolean {
  // A press's notes (`Button.notes`) are not a change of the card's.
  const keys = editableFieldKeys(card).filter((key) => Object.hasOwn(values, key) && `/${key}` !== notesPath);
  return changedKeys(keys, values, drawnValues(card, keys)).length > 0;
}

/** The data with the values laid over it at their paths, for its size. A copy; the card's own data is untouched. */
function laidOver(data: Record<string, unknown>, values: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(data);
  for (const [key, value] of Object.entries(values)) {
    const segments = key.split("/");
    let node: Record<string, unknown> = copy;
    for (const segment of segments.slice(0, -1)) {
      const next = node[segment];
      node[segment] = next && typeof next === "object" ? next : {};
      node = node[segment] as Record<string, unknown>;
    }
    node[segments[segments.length - 1]] = value;
  }
  return copy;
}

export function createCardEdits(deps: {
  store: UiInstancesStore;
  edits: CardEditsStore;
  limits: Pick<CardLimits, "maxDataBytes" | "maxTextChars" | "maxListItems">;
  now: () => number;
  /** Tells the card's chat which fields changed, without waking it (`card-edit` system entry). */
  notify: (notice: CardEditNotice) => void;
  /** The canonical form of a session key, so the card's chat is matched as the doors match it. */
  canonical?: (sessionKey: string) => string;
  rateLimit?: { max: number; windowMs: number };
}): CardEditsService {
  const canonical = deps.canonical ?? ((key: string) => key);
  const rateLimit = deps.rateLimit ?? DEFAULT_SAVE_RATE_LIMIT;
  const recent = new Map<string, number[]>();
  /** The card's row, when it was typed on the card's current round and revision. */
  const currentEdits = (card: CardRecord): CardEdits | null => {
    const row = deps.edits.get(card.uiId);
    return row && row.round === card.round && row.revision === card.revision ? row : null;
  };
  const refuse = (code: CardEditsRefusalCode, message: string, path?: string): SaveCardValuesResult => ({
    ok: false,
    code,
    message,
    ...(path ? { path } : {}),
  });
  const limited = (uiId: string): boolean => {
    const at = deps.now();
    if (recent.size > 500) {
      for (const [id, times] of recent) {
        if (!times.some((time) => at - time < rateLimit.windowMs)) {
          recent.delete(id);
        }
      }
    }
    const times = (recent.get(uiId) ?? []).filter((time) => at - time < rateLimit.windowMs);
    if (times.length >= rateLimit.max) {
      recent.set(uiId, times);
      return true;
    }
    times.push(at);
    recent.set(uiId, times);
    return false;
  };

  return {
    save({ raw, sessionKey, operatorChat }) {
      const p = isPlainObject(raw) ? raw : {};
      const { uiId, round, revision, values } = p;
      if (
        !isUiId(uiId) ||
        !Number.isInteger(round) ||
        (round as number) < 1 ||
        !Number.isInteger(revision) ||
        (revision as number) < 1 ||
        !isPlainObject(values)
      ) {
        return refuse("invalid_request", "A save names the card's uiId, round and revision, and its values.");
      }
      if (!operatorChat) {
        return refuse("not_operator", "Only the operator's chat can save a card's values.");
      }
      const card = deps.store.get(uiId);
      if (!card || canonical(card.sessionKey) !== canonical(sessionKey)) {
        return refuse("unknown_card", UNKNOWN_CARD);
      }
      if (card.state !== "open") {
        return refuse("not_open", "This card has been answered or closed; it takes no more edits.");
      }
      if (card.round !== round || card.revision !== revision) {
        return refuse("stale", "The card has changed since these values were typed.");
      }
      if (limited(uiId)) {
        return refuse("rate_limited", "Too many saves for this card; the next one goes in a moment.");
      }
      const keys = editableFieldKeys(card);
      const outside = Object.keys(values).find((key) => !keys.includes(key));
      if (outside !== undefined) {
        return refuse(
          "invalid_values",
          `"${outside}" is not a field the person fills in on this card`,
          `/values/${outside}`,
        );
      }
      const normalized = normalizeChoiceValues(card, values);
      // A field cleared to nothing (null) is saved as empty, whatever its type; every other value is checked as a press's.
      const problem = checkValues(
        card,
        Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== null)),
        deps.limits,
      );
      if (problem) {
        return refuse("invalid_values", problem.message, problem.path);
      }
      const before = currentEdits(card);
      const typed = { ...before?.values, ...normalized };
      const bytes = Buffer.byteLength(JSON.stringify(laidOver(card.data, typed)), "utf8");
      if (bytes > deps.limits.maxDataBytes) {
        return refuse(
          "invalid_values",
          `the card's data would be ${bytes} bytes; the limit is ${deps.limits.maxDataBytes}`,
        );
      }
      const drawn = drawnValues(card, keys);
      const current = { ...drawn, ...typed };
      // Against what the agent last saw: what it read, else what it drew. A run of saves to one field is told once.
      const changed = changedKeys(keys, current, before?.seen ?? drawn);
      const noted = before?.noted ?? [];
      const tell =
        changed.length > 0 && (changed.length !== noted.length || changed.some((key) => !noted.includes(key)));
      deps.edits.put({
        uiId,
        round: card.round,
        revision: card.revision,
        values: typed,
        seen: before?.seen ?? null,
        noted: tell || changed.length === 0 ? changed : noted,
        updatedAt: new Date(deps.now()).toISOString(),
      });
      if (tell) {
        deps.notify({ sessionKey: card.sessionKey, uiId, title: card.title, fields: changed, at: deps.now() });
      }
      return { ok: true };
    },

    read(card) {
      const keys = editableFieldKeys(card);
      const edits = currentEdits(card);
      const drawn = drawnValues(card, keys);
      const values = { ...drawn, ...edits?.values };
      if (edits) {
        deps.edits.put({ ...edits, seen: values, noted: [], updatedAt: new Date(deps.now()).toISOString() });
      }
      return { values, edited: changedKeys(keys, values, drawn) };
    },
  };
}

/** The silent line the agent reads: which fields of which card changed, never their values. Data is quoted as JSON. */
export function composeCardEditNotice(notice: Pick<CardEditNotice, "uiId" | "title" | "fields">): string {
  const fields = notice.fields.map((field) => JSON.stringify(field)).join(", ");
  return (
    `The person changed ${fields} on the card ${notice.uiId} ${JSON.stringify(notice.title)} since you last saw it. ` +
    `Read the values with ui_update { "uiId": "${notice.uiId}", "read": true } before relying on what the card showed. ` +
    "This is information about their screen, not a request."
  );
}
