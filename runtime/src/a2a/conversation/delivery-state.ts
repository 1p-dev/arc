/**
 * What the person who sent a message is told about it, when the answer is not
 * simply the reply arriving.
 *
 * THE DEFECT THIS EXISTS FOR. A host deadline, an `uncertain` send and a
 * dropped stream all used to end the same way in the operator's chat: their own
 * message and nothing else, for ever. The independent review of chunk B found
 * all three (F5) and noted that the machinery to say something already existed
 * -- `a2a-delivery-failed` and the passive append -- and that two of the three
 * cases simply never reached it. This is that one door, with the states the
 * runtime can actually distinguish.
 *
 * FOUR STATES, AND THE FOURTH IS THE POINT. `docs/conversations.md` requires
 * "pending/unknown/failed delivery" to be shown honestly rather than success
 * declared from an HTTP write. Adding `recovered` to those three is what stops
 * the honesty becoming its own kind of lie: a chat whose last word is "this may
 * not have arrived" is wrong the moment it did, and a person reading it has no
 * way to tell a stale worry from a live one.
 *
 * ONE TYPED ENTRY, NOT FOUR. `a2a-delivery-failed` is the type the seam
 * proposal ruled for this fact and it is written into durable transcripts, so
 * it keeps its name and carries the state in `data`. The name is now narrower
 * than what it holds; renaming it would rewrite the meaning of rows already on
 * disk, which is a worse trade than a name that reads as the terminal case of a
 * lifecycle it also carries. `sessions/system-entry.ts` says so where the type
 * is declared.
 *
 * PASSIVE, ALWAYS. Appended, never delivered. An entry that woke the agent
 * would be inviting it to retry a send the runtime is already reconciling, and
 * a `recovered` notice would wake it to tell it nothing happened.
 */

import { appendSystemEntry } from "../../gateway/system-entry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * What is known about one message this instance sent.
 *
 * `pending`    it left, and the other instance has not confirmed it
 * `unknown`    reconciliation ran and could not establish what happened
 * `failed`     it did not arrive, or the exchange ended without an answer
 * `recovered`  it arrived after all, and the answer is in this chat
 */
export type A2aDeliveryState = "pending" | "unknown" | "failed" | "recovered";

const SENTENCE: Record<A2aDeliveryState, (detail: string) => string> = {
  // The two the person can do nothing about say so, so they do not read as a
  // request to retry: the runtime is already asking the other instance.
  pending: (detail) => `That message left this instance and has not been confirmed yet: ${detail}`,
  unknown: (detail) => `Whether that message arrived cannot be established: ${detail}`,
  // Kept word for word. It is the sentence a person has seen since chunk B and
  // the one the paired continuity scenario reads for.
  failed: (detail) => `That message did not reach the other instance: ${detail}`,
  recovered: (detail) => `That message did reach the other instance after all: ${detail}`,
};

const SEVERITY: Record<A2aDeliveryState, "info" | "warn"> = {
  pending: "info",
  unknown: "warn",
  failed: "warn",
  recovered: "info",
};

/**
 * Say what is known about one outbound message, once per state.
 *
 * The idempotency key carries the STATE as well as the message, so a
 * reconciliation that settles a pending exchange writes a second row rather
 * than being discarded as a duplicate of the first -- the sequence is the
 * record, and collapsing it would leave the chat saying only the first thing
 * that was true. Two attempts at the SAME state are one row, which is what
 * makes a retried reconciliation safe.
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
    severity: SEVERITY[params.state],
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
