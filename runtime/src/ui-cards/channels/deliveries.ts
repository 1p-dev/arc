import type { DatabaseSync } from "node:sqlite";

/**
 * Where a card was projected: one row per channel message a card became
 * (slice 6), as `operator_request_deliveries` records an operator question's.
 *
 * The row is what lets the card and its message agree. A press must come from
 * a message (or, where the channel names no message, a chat) the card was
 * delivered to; the message is edited in place when the card changes while
 * open, and settled (its buttons gone, a mark added) once the card is
 * answered or closed, from whichever surface. `target` is the address the
 * message was sent to, which is where the reply to a press goes.
 *
 * `settled` is the one-writer flag between the press path and the change
 * listener: whoever moves it from 0 to 1 edits the message, so a message is
 * settled once. `revision` is the card revision the message shows.
 *
 * In easy.db beside `ui_instances`. Not carried by a backup (census `leave`):
 * a restored card answers in its web card, and its old messages stay as they
 * were.
 */

export const UI_CARD_DELIVERIES_TABLE = "ui_card_deliveries";

/** Every column, in table order; the migration's `verify` reads this list. */
export const UI_CARD_DELIVERIES_COLUMNS = [
  "ui_id",
  "channel",
  "account_id",
  "conversation_id",
  "message_id",
  "target",
  "thread_id",
  "revision",
  "settled",
  "answer_label",
  "created_at",
] as const;

export const UI_CARD_DELIVERIES_DDL = `
  CREATE TABLE IF NOT EXISTS ${UI_CARD_DELIVERIES_TABLE} (
    ui_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    target TEXT NOT NULL,
    thread_id TEXT,
    revision INTEGER NOT NULL,
    settled INTEGER NOT NULL DEFAULT 0,
    answer_label TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (ui_id, channel, account_id, conversation_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ui_card_deliveries_message
    ON ${UI_CARD_DELIVERIES_TABLE}(channel, account_id, conversation_id, message_id);
`;

export function ensureUiCardDeliveriesTable(db: DatabaseSync): void {
  db.exec(UI_CARD_DELIVERIES_DDL);
}

/** Does the table exist with every column this module reads? Answered from the schema. */
export function uiCardDeliveriesTableMatches(db: DatabaseSync): boolean {
  const rows = db.prepare(`PRAGMA table_info(${UI_CARD_DELIVERIES_TABLE})`).all() as Array<{ name: string }>;
  if (rows.length === 0) {
    return false;
  }
  const present = new Set(rows.map((row) => row.name));
  return UI_CARD_DELIVERIES_COLUMNS.every((column) => present.has(column));
}

export type CardDelivery = {
  uiId: string;
  channel: string;
  /** Lower-cased; empty for the channel's default account. */
  accountId: string;
  conversationId: string;
  messageId: string;
  target: string;
  threadId?: string;
  revision: number;
  settled: boolean;
  answerLabel?: string;
  createdAt: string;
};

type Row = {
  ui_id: string;
  channel: string;
  account_id: string;
  conversation_id: string;
  message_id: string;
  target: string;
  thread_id: string | null;
  revision: number;
  settled: number;
  answer_label: string | null;
  created_at: string;
};

function toDelivery(row: Row): CardDelivery {
  return {
    uiId: row.ui_id,
    channel: row.channel,
    accountId: row.account_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    target: row.target,
    ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
    revision: row.revision,
    settled: row.settled === 1,
    ...(row.answer_label !== null ? { answerLabel: row.answer_label } : {}),
    createdAt: row.created_at,
  };
}

/** One spelling for an account on the way in and on the way out. */
export function normaliseDeliveryAccount(accountId: string | undefined | null): string {
  const trimmed = (accountId ?? "").trim().toLowerCase();
  return trimmed === "default" ? "" : trimmed;
}

export type UiCardDeliveriesStore = {
  record(delivery: Omit<CardDelivery, "settled" | "createdAt" | "answerLabel">): void;
  forCard(uiId: string): CardDelivery[];
  /**
   * Settle one delivery: 0 -> 1 in one statement, so of the press path and the
   * change listener exactly one edits the message. False when it was settled.
   */
  settle(delivery: CardDelivery): boolean;
  /** The message shows this revision again, with its buttons. */
  reopen(delivery: CardDelivery, revision: number): void;
  /** The words the answer reads as, on the card's messages not yet settled. */
  noteAnswer(uiId: string, label: string): void;
  /** Drop rows older than this; returns how many. */
  prune(beforeIso: string): number;
};

export function createUiCardDeliveriesStore(params: { db: DatabaseSync; now: () => number }): UiCardDeliveriesStore {
  const { db, now } = params;
  ensureUiCardDeliveriesTable(db);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO ${UI_CARD_DELIVERIES_TABLE}
       (ui_id, channel, account_id, conversation_id, message_id, target, thread_id, revision, settled, answer_label, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
  );
  const selectCard = db.prepare(
    `SELECT * FROM ${UI_CARD_DELIVERIES_TABLE} WHERE ui_id = ? ORDER BY created_at ASC, message_id ASC`,
  );
  const settleRow = db.prepare(
    `UPDATE ${UI_CARD_DELIVERIES_TABLE} SET settled = 1
      WHERE ui_id = ? AND channel = ? AND account_id = ? AND conversation_id = ? AND message_id = ? AND settled = 0`,
  );
  const reopenRow = db.prepare(
    `UPDATE ${UI_CARD_DELIVERIES_TABLE} SET settled = 0, revision = ?, answer_label = NULL
      WHERE ui_id = ? AND channel = ? AND account_id = ? AND conversation_id = ? AND message_id = ?`,
  );
  const noteRow = db.prepare(`UPDATE ${UI_CARD_DELIVERIES_TABLE} SET answer_label = ? WHERE ui_id = ? AND settled = 0`);
  const pruneRows = db.prepare(`DELETE FROM ${UI_CARD_DELIVERIES_TABLE} WHERE created_at < ?`);
  const key = (delivery: CardDelivery) =>
    [delivery.uiId, delivery.channel, delivery.accountId, delivery.conversationId, delivery.messageId] as const;
  return {
    record(delivery) {
      insert.run(
        delivery.uiId,
        delivery.channel.trim().toLowerCase(),
        normaliseDeliveryAccount(delivery.accountId),
        delivery.conversationId.trim(),
        delivery.messageId.trim(),
        delivery.target.trim(),
        delivery.threadId ?? null,
        delivery.revision,
        new Date(now()).toISOString(),
      );
    },
    forCard(uiId) {
      return (selectCard.all(uiId) as Row[]).map(toDelivery);
    },
    settle(delivery) {
      return Number(settleRow.run(...key(delivery)).changes) === 1;
    },
    reopen(delivery, revision) {
      reopenRow.run(revision, ...key(delivery));
    },
    noteAnswer(uiId, label) {
      noteRow.run(label, uiId);
    },
    prune(beforeIso) {
      return Number(pruneRows.run(beforeIso).changes);
    },
  };
}
