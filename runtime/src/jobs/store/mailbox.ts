/**
 * The messages table: the per-job mailbox agents and the operator share.
 *
 * Append is ON CONFLICT DO NOTHING, so a redelivered message keeps the row it
 * already has -- and with it the read receipts collected against that id.
 */

import { getOrchestrationDb } from "../../easy-db/orchestration-store.js";
import { emitMailboxUpdated } from "../../infra/domain-events/publishers.js";
import type { MailboxMessage } from "../../orchestration/types.js";
import { rowToMessage, sql } from "./rows.js";

// ---------------------------------------------------------------------------
// Mailbox
// ---------------------------------------------------------------------------

export async function listMessages(jobId: string, _base?: string): Promise<MailboxMessage[]> {
  const db = getOrchestrationDb();
  const rows = db
    .prepare("SELECT * FROM messages WHERE jobId = ? ORDER BY sentAt ASC")
    .all(jobId) as Record<string, unknown>[];
  return rows.map(rowToMessage);
}

export async function appendMessage(jobId: string, message: MailboxMessage): Promise<void> {
  const db = getOrchestrationDb();
  db.prepare(
    `INSERT INTO messages (
      id, jobId, taskId, fromAgentId, toAgentId, inputNeeded, alertKind,
      subject, body, sentAt, readBy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`,
  ).run(
    sql(message.id),
    sql(message.jobId || jobId),
    sql(message.taskId),
    sql(message.fromAgentId),
    sql(message.toAgentId),
    message.inputNeeded ? 1 : 0,
    sql(message.alertKind),
    sql(message.subject),
    sql(message.body),
    sql(message.sentAt),
    JSON.stringify(message.readBy ?? []),
  );
  emitMailboxUpdated(jobId);
}

export async function markMessagesRead(
  jobId: string,
  messageIds: string[],
  agentId: string,
): Promise<void> {
  if (messageIds.length === 0) {
    return;
  }
  const db = getOrchestrationDb();
  const statement = db.prepare(
    `UPDATE messages
     SET readBy = CASE
       WHEN EXISTS (SELECT 1 FROM json_each(COALESCE(messages.readBy, '[]')) WHERE value = ?)
         THEN COALESCE(messages.readBy, '[]')
       ELSE json_insert(COALESCE(messages.readBy, '[]'), '$[#]', ?)
     END
     WHERE jobId = ? AND id = ?`,
  );
  db.exec("BEGIN");
  try {
    for (const messageId of messageIds) {
      statement.run(agentId, agentId, jobId, messageId);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitMailboxUpdated(jobId);
}

export async function saveMessages(
  jobId: string,
  msgs: MailboxMessage[],
  _base?: string,
): Promise<void> {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM messages WHERE jobId = ?").run(jobId);

    const stmt = db.prepare(
      `INSERT INTO messages (id, jobId, taskId, fromAgentId, toAgentId, inputNeeded, alertKind, subject, body, sentAt, readBy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const m of msgs) {
      stmt.run(
        sql(m.id),
        sql(m.jobId || jobId),
        sql(m.taskId),
        sql(m.fromAgentId),
        sql(m.toAgentId),
        m.inputNeeded ? 1 : 0,
        sql(m.alertKind),
        sql(m.subject),
        sql(m.body),
        sql(m.sentAt),
        JSON.stringify(m.readBy ?? []),
      );
    }

    db.exec("COMMIT");
    emitMailboxUpdated(jobId);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
