import { cardAnswerLabel } from "./channels/projection.js";
import { FORM_SKIPPED_KEY } from "./spec-fields.js";
import type { UiInstancesStore } from "./store.js";
import { type CardRecord, REOPEN_ACTION, type UiResponse } from "./types.js";
import { isVaultValueKey } from "./vault-fields.js";

/**
 * What the person is told when a press that waited in the chat's queue was refused by its card in the end, and so never
 * reached the agent: which card, why, and what to do now.
 *
 * `answer` is what they had pressed and typed, whole, so that no typed text is lost. It is for the person alone: the
 * notice carries it in its data, which the agent's history leaves out (`agents/system-message-context.ts`), since an
 * answer the card refused is not the agent's to act on. A secret field is never in it: no press holds its value, and
 * its ticket is left out here.
 */
export type UndeliveredPress = { text: string; answer: string };

type Why = { because: string; now: string };

function whyRefused(card: CardRecord | null, response: UiResponse, holdsLock: boolean, what: string): Why {
  if (!card) {
    return { because: "the card is no longer in this chat", now: "Write your answer in a message." };
  }
  if (card.state === "closed") {
    return {
      because: `the card was closed while ${what} was waiting`,
      now: "If it still matters, write it in a message.",
    };
  }
  const answeredElsewhere =
    (card.state === "answered" && response.action !== REOPEN_ACTION) || (card.state === "pending" && !holdsLock);
  if (answeredElsewhere) {
    return {
      because: "the card had been answered already",
      now: "If your answer was different, write it in a message.",
    };
  }
  if (card.round !== response.round || card.revision !== response.revision) {
    return { because: `the card was changed while ${what} was waiting`, now: "Check the card and answer again." };
  }
  return { because: "the card could not take it any more", now: "Check the card and answer again." };
}

/** A value as it was typed: line breaks and all. */
function typed(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(typed).join(", ");
  }
  return value === null || value === undefined ? "" : JSON.stringify(value);
}

/** The words the card puts beside the field bound to this key, or the key. */
function fieldName(card: CardRecord | null, key: string): string {
  const field = card?.spec.components.find(
    (component) => (component.value as { path?: unknown } | null | undefined)?.path === `/${key}`,
  );
  return typeof field?.label === "string" && field.label.trim() ? field.label.trim() : key;
}

export function describeUndeliveredPress(store: UiInstancesStore, response: UiResponse): UndeliveredPress {
  const card = store.get(response.uiId);
  const isAnswer = !card || card.finalActions.includes(response.action);
  const holdsLock = store.lockInfo(response.uiId)?.pressKey === response.idempotencyKey;
  const { because, now } = whyRefused(card, response, holdsLock, isAnswer ? "your answer" : "it");
  const values = Object.fromEntries(
    Object.entries(response.values ?? {}).filter(([key]) => !isVaultValueKey(key) && key !== FORM_SKIPPED_KEY),
  );
  // The button's own words; a form's submit has none here, and the action's name would mean nothing to the person.
  const pressed = card ? cardAnswerLabel(card, { action: response.action, values }) : undefined;
  return {
    text:
      `The agent didn't get ${isAnswer ? "your answer to" : "what you pressed on"} ` +
      `${card ? `“${card.title}”` : "a card"}: ${because}. ${now}`,
    answer: [
      ...(pressed ? [`You pressed: ${pressed}`] : []),
      ...Object.entries(values).map(([key, value]) => `${fieldName(card, key)}: ${typed(value)}`),
    ].join("\n"),
  };
}
