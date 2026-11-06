import { UI_ID_PATTERN } from "../ids.js";

/**
 * The `crd` interactive namespace: what a card's button carries on a channel
 * (private-repo/1p/plans/ui-cards/details/channel-projection-study.md, DECISIONS 40), beside the operator
 * channel's `opr` and the exec approvals' `exa`.
 *
 * `crd:<uiId>:<revision>:<index>` names the card, the revision the presser
 * saw, and which of the projected buttons was pressed. Never option text: the
 * runtime maps the index back to the card's own action and value when the
 * press arrives, from the card as it is stored at that revision
 * (`projection.ts`), so nothing the button carries is taken as an answer.
 *
 * ASCII by construction and checked in BYTES against 64, Telegram's
 * `callback_data` limit and the tightest of the channels with buttons
 * (Discord's `custom_id` is 100, Slack's `value` 2000). The agent-facing
 * button validator in the Telegram extension counts characters; a card value
 * is checked here, where it is made.
 */

export const CARD_CHOICE_PREFIX = "crd";

/** Telegram's `callback_data` cap, in bytes. */
export const CARD_CHOICE_VALUE_MAX_BYTES = 64;

/** Revisions and indexes as written: plain decimal, no sign, bounded. */
const MAX_REVISION = 999_999_999;
const MAX_INDEX = 99;

const VALUE_RE = /^crd:(ui_[a-z2-7]{20}):([1-9]\d{0,8}):(\d{1,2})$/;

export type CardChoice = { uiId: string; revision: number; index: number };

/** The button value for one projected button, or null when it would not fit a channel's button. */
export function cardChoiceValue(uiId: string, revision: number, index: number): string | null {
  if (!UI_ID_PATTERN.test(uiId)) {
    return null;
  }
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > MAX_REVISION) {
    return null;
  }
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_INDEX) {
    return null;
  }
  const value = `${CARD_CHOICE_PREFIX}:${uiId}:${revision}:${index}`;
  return Buffer.byteLength(value, "utf8") <= CARD_CHOICE_VALUE_MAX_BYTES ? value : null;
}

/** A pressed card button's value, or null for anything else. */
export function parseCardChoiceValue(text: string | undefined): CardChoice | null {
  const trimmed = (text ?? "").trim();
  if (Buffer.byteLength(trimmed, "utf8") > CARD_CHOICE_VALUE_MAX_BYTES) {
    return null;
  }
  const match = VALUE_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  return { uiId: match[1], revision: Number(match[2]), index: Number(match[3]) };
}

/**
 * How a projected message ends, and what a press is told, in symbols rather
 * than words so they read the same in every language, as the operator
 * channel's and the exec approvals' marks do.
 */
export const CARD_MARKS = {
  answered: "✅",
  /** Closed without an answer, or a button that no longer answers (an older revision, a card gone). */
  closed: "⌛",
  /** Being answered already. */
  pending: "⏳",
  /** The presser may not answer this card. */
  refused: "⛔",
  /** A secret: only the web card captures it. */
  secret: "🔐",
  /** A form: answered in the web card. */
  form: "✍️",
} as const;
