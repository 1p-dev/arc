/**
 * What the person who sent a message is told about it, when the answer is not
 * simply the reply arriving.
 *
 * TWO STATES, AND SILENCE IS THE THIRD. A message whose exchange is still
 * running on the other instance says NOTHING: the peer has it, a long turn is
 * ordinary, and the reply arrives when it is ready, on the stream or after a
 * poke (`reply-poke.ts`). The chat is told only what it could not otherwise
 * know:
 *
 *   `failed`   it did not arrive, or the other instance ended the exchange
 *              without an answer
 *   `unknown`  nothing could be established: the peer never named a task, or it
 *              could not be asked
 *
 * THERE WERE FOUR. `pending` ("has not been confirmed yet") and `recovered`
 * ("did reach the other instance after all") bracketed every slow answer with
 * two notices about nothing, and `unknown` was also written for "has it, still
 * working". They went when late replies came back by webhook (operator ruling,
 * 2026-09-21). ROWS ALREADY ON DISK KEEP THEIR STATE: a transcript written
 * before this still carries `a2aDelivery: "pending"` or `"recovered"`, the entry
 * type is unchanged, and the chat renders it as the generic system entry it
 * always was. `system-entries.test.ts` pins that.
 *
 * ONE TYPED ENTRY. `a2a-delivery-failed` is the type the seam proposal ruled for
 * this fact and it is written into durable transcripts, so it keeps its name
 * and carries the state in `data`.
 *
 * PASSIVE, ALWAYS. Appended, never delivered. An entry that woke the agent
 * would be inviting it to retry a send the runtime has already asked after.
 */

import { appendSystemEntry } from "../../gateway/system-entry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("a2a-conversation");

/** What the chat may be told about one message this instance sent. See the header. */
export type A2aDeliveryState = "unknown" | "failed";

const SENTENCE: Record<A2aDeliveryState, (detail: string) => string> = {
  unknown: (detail) => `Whether that message arrived cannot be established: ${detail}`,
  // Kept word for word. It is the sentence a person has seen since chunk B and
  // the one the paired continuity scenario reads for.
  failed: (detail) => `That message did not reach the other instance: ${detail}`,
};

/**
 * Say what is known about one outbound message, once per state.
 *
 * The idempotency key carries the STATE as well as the message, so two attempts
 * at the same state are one row, which is what makes a repeated pull safe.
 *
 * Best effort: a chat that cannot take the notice has a bigger problem than the
 * notice, and the send's own outcome must not depend on it.
 */
export function noteA2aDeliveryState(params: {
  sessionKey: string;
  /** The idempotency key of the message this is about. */
  idempotencyKey: string;
  state: A2aDeliveryState;
  detail: string;
}): void {
  const written = appendSystemEntry({
    sessionKey: params.sessionKey,
    type: "a2a-delivery-failed",
    text: SENTENCE[params.state](params.detail),
    severity: "warn",
    data: { a2aDelivery: params.state },
    idempotencyKey: `a2a-delivery:${params.state}:${params.idempotencyKey}`,
  });
  if (!written.ok) {
    log.warn(
      `evt=a2a_delivery_notice_failed session=${params.sessionKey} state=${params.state}` +
        ` detail=${JSON.stringify(written.error ?? "")}`,
    );
  }
}
