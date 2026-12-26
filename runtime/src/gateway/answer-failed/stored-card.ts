/**
 * What the transcript says about a card that offers to answer a failed message: the step the person pressed, the
 * message that waits, and whether the chat has gone on since. Everything is read from the stored entry; the request
 * names only the entry and the button.
 */

import type { NoAnswerBill } from "../../agents/no-answer/types.js";
import { isFailedAssistantMessage } from "../../agents/session-transcript-repair.js";
import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";
import type { TranscriptEntry } from "../../ui-cards/rebuild.js";
import { isFailureNotice, isOwnRunNotice, isPassiveNotice, isSummaryStatus } from "./notices.js";

export const ANSWER_CHOICES = ["use", "paid", "again"] as const;
export type AnswerChoice = (typeof ANSWER_CHOICES)[number];

/** What a card knew of an account's bill when it was made, the one that can cost most last. */
const BILL_ORDER: readonly NoAnswerBill[] = ["cannot_bill", "may_bill", "plan_credits", "bills"];
export type CardBill = NoAnswerBill;

/** Whether `now` can cost the person more than the card said. */
export function costsMoreThanSaid(now: CardBill, said: CardBill): boolean {
  return BILL_ORDER.indexOf(now) > BILL_ORDER.indexOf(said);
}

/** One step of the card: one model on one account. */
export type CardStep = {
  provider: string;
  model: string;
  /** The model's and the account's names, as the card shows them. */
  name: string;
  account: string;
  profileId: string;
  bill: CardBill;
};

/** The press, kept on the card itself, so every window and every later press reads the same one. */
export type CardPress = {
  choice: AnswerChoice;
  name: string;
  account: string;
  at: number;
  /** The run that answers the message. Absent when the press only switched the chat. */
  runId?: string;
  /**
   * The run ended and no request had left, so the message was not sent. `open`: it still waits, and the card can be
   * pressed again. `closed`: the chat has gone on. Absent when it was sent, or when nobody can be sure that it wasn't.
   */
  notSent?: "open" | "closed";
};

export type StoredCard = {
  steps: Partial<Record<AnswerChoice, CardStep>>;
  /** Unknown counts as true: the message is not run again. */
  mayHaveActed: boolean;
  /** Unknown counts as false: the message is not answered. */
  ownMessage: boolean;
  pressed?: CardPress;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function isAnswerChoice(value: unknown): value is AnswerChoice {
  return ANSWER_CHOICES.some((choice) => choice === value);
}

function readStep(value: unknown): CardStep | undefined {
  const step = record(value);
  const ref = text(step?.ref);
  const slash = ref?.indexOf("/") ?? -1;
  const profileId = text(step?.profileId);
  const bill = BILL_ORDER.find((known) => known === step?.bill);
  if (!ref || slash < 1 || slash === ref.length - 1 || !profileId || !bill) {
    return undefined;
  }
  const model = ref.slice(slash + 1);
  return {
    provider: ref.slice(0, slash),
    model,
    name: text(step?.name) ?? model,
    account: text(step?.account) ?? "the account",
    profileId,
    bill,
  };
}

export function readPress(value: unknown): CardPress | undefined {
  const press = record(value);
  if (!press || !isAnswerChoice(press.choice) || typeof press.at !== "number") {
    return undefined;
  }
  const runId = text(press.runId);
  return {
    choice: press.choice,
    name: text(press.name) ?? "",
    account: text(press.account) ?? "",
    at: press.at,
    ...(runId ? { runId } : {}),
    ...(press.notSent === "open" || press.notSent === "closed" ? { notSent: press.notSent } : {}),
  };
}

/** The part of a transcript message that holds the card, or undefined when the message is no such card. */
export function cardDataOf(message: unknown): Record<string, unknown> | undefined {
  const meta = normalizeSystemEntryMeta(record(message)?.playerOneSystem);
  return record(record(meta?.data?.modelFailure)?.noAnswer);
}

export function readStoredCard(entry: TranscriptEntry | undefined): StoredCard | undefined {
  const data = entry?.type === "message" ? cardDataOf(entry.message) : undefined;
  if (!data) {
    return undefined;
  }
  const steps: StoredCard["steps"] = {};
  for (const choice of ANSWER_CHOICES) {
    const step = readStep(data[choice]);
    if (step) {
      steps[choice] = step;
    }
  }
  const pressed = readPress(data.pressed);
  return {
    steps,
    mayHaveActed: data.mayHaveActed !== false,
    ownMessage: data.ownMessage === true,
    ...(pressed ? { pressed } : {}),
  };
}

/** Entries that record a setting and say nothing in the conversation. */
const SETTING_ENTRIES: ReadonlySet<string> = new Set([
  "model_change",
  "thinking_level_change",
  "label",
  "session_info",
  "custom",
]);

/** The runs that were started for this card: the one of its press, and those of earlier presses that sent nothing. */
function runsOf(card: Record<string, unknown> | undefined): ReadonlySet<string> {
  const unsent = Array.isArray(card?.unsentRuns) ? card.unsentRuns : [];
  return new Set([record(card?.pressed)?.runId, ...unsent].flatMap((runId) => text(runId) ?? []));
}

/** Notes on the card's stored data that this run sent nothing, so its notices don't count against the next press. */
export function addUnsentRun(card: Record<string, unknown>, runId: string): void {
  card.unsentRuns = [...runsOf({ unsentRuns: card.unsentRuns }), runId];
}

function leavesCardLast(entry: TranscriptEntry, runs: ReadonlySet<string>, ownSummary: boolean): boolean {
  if (entry.type !== "message") {
    return SETTING_ENTRIES.has(entry.type) || (ownSummary && entry.type === "compaction");
  }
  const meta = normalizeSystemEntryMeta(entry.message?.playerOneSystem);
  // A newer card always takes the older one's place, whichever run left it.
  if (!meta || cardDataOf(entry.message)) {
    return false;
  }
  return isPassiveNotice(meta) || isOwnRunNotice(meta, runs) || (ownSummary && isSummaryStatus(meta));
}

/**
 * Whether anything was said, answered, summarized or refused in the chat after this card. What the card's own runs
 * wrote about themselves doesn't count. `ownSummary`: nor does the summary that the message's own run has made.
 */
export function chatWentOnAfter(entries: readonly TranscriptEntry[], entryId: string, ownSummary = false): boolean {
  const at = entries.findIndex((entry) => entry.id === entryId);
  if (at < 0) {
    return true;
  }
  const runs = runsOf(cardDataOf(entries[at]?.message));
  return !entries.slice(at + 1).every((entry) => leavesCardLast(entry, runs, ownSummary));
}

function blocks(content: unknown): Array<Record<string, unknown>> {
  return Array.isArray(content)
    ? content.flatMap((block) => {
        const item = record(block);
        return item ? [item] : [];
      })
    : [];
}

function callsATool(message: Record<string, unknown>): boolean {
  return blocks(message.content).some((block) => ["toolCall", "toolUse", "tool_use"].includes(String(block.type)));
}

export type WaitingMessage =
  | { kind: "found"; text: string; fromOwner: boolean }
  /** A tool was called after the message, so running it again could do the same thing twice. */
  | { kind: "acted" }
  | { kind: "none" };

/** Only what the message's own record says: with no record, it isn't taken for the owner's. */
function isFromOwner(message: Record<string, unknown>): boolean {
  const provenance = record(message.provenance);
  if (provenance?.kind !== "external_user") {
    return false;
  }
  return provenance.origin === undefined ? provenance.sourceChannel === "webchat" : provenance.origin === "operator";
}

/**
 * The message the card is about: the last one a person wrote before it, with no finished reply in between. Failures of
 * earlier tries stand between them, the cards above this one included.
 */
export function waitingMessageOf(entries: readonly TranscriptEntry[], entryId: string): WaitingMessage {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let cursor = byId.get(byId.get(entryId)?.parentId ?? "");
  for (let left = entries.length; cursor && left > 0; left -= 1) {
    const message = cursor.message;
    if (cursor.type === "message" && message) {
      if (message.role === "toolResult" || (message.role === "assistant" && callsATool(message))) {
        return { kind: "acted" };
      }
      if (message.role === "assistant" && !isFailedAssistantMessage(message)) {
        return { kind: "none" };
      }
      if (message.role === "user") {
        const sysMeta = normalizeSystemEntryMeta(message.playerOneSystem);
        if (sysMeta) {
          const earlierCard = cardDataOf(message);
          if (earlierCard && earlierCard.mayHaveActed !== false) {
            return { kind: "acted" };
          }
          const standsBetween =
            isPassiveNotice(sysMeta) ||
            isFailureNotice(sysMeta) ||
            isSummaryStatus(sysMeta) ||
            sysMeta.type === "inbound-media";
          if (!standsBetween) {
            return { kind: "none" };
          }
        } else {
          const words =
            typeof message.content === "string"
              ? message.content
              : blocks(message.content)
                  .flatMap((block) => (typeof block.text === "string" ? [block.text] : []))
                  .join("\n");
          return { kind: "found", text: words.trim(), fromOwner: isFromOwner(message) };
        }
      }
    } else if (!SETTING_ENTRIES.has(cursor.type)) {
      return { kind: "none" };
    }
    cursor = byId.get(cursor.parentId ?? "");
  }
  return { kind: "none" };
}
