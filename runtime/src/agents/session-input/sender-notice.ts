/**
 * The word a teammate's sender gets when its message was finally dropped (T-1206).
 *
 * A teammate message the target could not take (every model failing, past the outage retries in `outage-retry.ts`,
 * or any other failure past its attempts) was dropped with a notice in the TARGET's chat only. The sender had been
 * told "accepted" and carried on, so a worker's result or a lead's instruction was lost unless someone noticed (6 Dec
 * 2026). The sender now gets a `team-chat-undelivered` input in its own chat: which message, to whom, why, and that it
 * may send it again. It starts a turn with the sender's ordinary tools, so it can.
 *
 * It carries no team-chat record of its own, so its own failure can never send another notice: nothing loops. Its
 * idempotency key is the dropped delivery's, so a retried drop says it once.
 */

import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

export const SENDER_NOTICE_ENTRY_TYPE = "team-chat-undelivered" as const;
const MAX_ERROR_CHARS = 300;

/** The session to tell and the input to deliver to it, or null when the dropped item has no teammate sender. */
export function senderNoticeFor(item: QueuedSessionInput, attempts: number): DeliverSessionInputParams | null {
  const input = item.payload.input;
  if (input.kind !== "user") {
    return null;
  }
  const record = input.teamChat?.record;
  const sender = record?.fromSessionKey?.trim();
  if (!record || !sender || sender === item.sessionKey) {
    return null;
  }
  const which = record.headline ? `"${record.headline}"` : record.replyId ? `reply id ${record.replyId}` : "a message";
  const why = (item.lastError ?? "").replaceAll(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
  return {
    sessionKey: sender,
    idempotencyKey: `${item.deliveryId}:sender-undelivered`,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text:
        `Your message ${which} to ${record.toAgentId} (session ${item.sessionKey}) was not delivered: ` +
        `its turn failed ${attempts} time${attempts === 1 ? "" : "s"} and the message was dropped` +
        `${why ? ` (last error: ${why})` : ""}. Send it again if it is still needed.`,
      data: {
        source: "session-input",
        deliveryId: item.deliveryId,
        toSessionKey: item.sessionKey,
        toAgentId: record.toAgentId,
        ...(record.replyId ? { replyId: record.replyId } : {}),
        attempts,
      },
    },
  };
}
