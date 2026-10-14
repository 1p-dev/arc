/**
 * A receipt arriving from a peer: a delivery fact, and never a turn.
 *
 * WHERE THIS SITS, WHICH IS THE WHOLE DESIGN. The branch runs in the request
 * handler ABOVE `resolveContext` and above the ingress, so a receipt-only
 * message never reaches the decision that would make it input. That placement
 * is what gives it all four of the properties the ruling asks for at once: it
 * opens no task (nothing calls `touchA2aTask`), takes no turn (nothing calls
 * `admitA2aGrantTurn`), spends no causal hop (nothing calls
 * `recordA2aContextChain`) and wakes nothing (nothing calls
 * `deliverSessionInput`). None of those is a check that could be forgotten;
 * they are code that is not on this path.
 *
 * IT ASKS THE ROLE IT EXPECTS, IT DOES NOT INHERIT ONE. `resolveContext`
 * refuses a conversation whose role is not `server`, because a peer must never
 * reach the conversations this instance started (B1). A receipt is the
 * exception that rule was not written about: a file shared from a hosted chat
 * is confirmed on a conversation we HOST, and a file shared from an
 * imported-agent chat would be confirmed on one we are the CLIENT of.
 * So both roles are named here, deliberately, with the authority coming from
 * somewhere else entirely -- the GRANT on the row.
 *
 * WHAT A FORGED RECEIPT REACHES: the row for a file WE shared with THAT PEER,
 * and nothing else. The lookup is (content grant id, sha256, outbound) and the
 * row's own `grantId` is then compared with the authenticated call's. A peer
 * naming another peer's share finds a row whose grant is not its own and
 * changes nothing; a peer naming a digest that is not the share's finds no row
 * at all. Both get the same answer a good receipt gets, which is the property
 * that stops this being an oracle.
 *
 * STRANGERS SEND NO RECEIPTS. An open publication's grant is refused here by
 * its grantee (`@open`), on this module's own authority. The open route already
 * strips `player-one.a2a` from the body before it dispatches, so nothing should ever
 * reach this check -- and that is exactly why the check is here: a rule that
 * depends on another lane remembering a strip is a rule with one owner too few.
 * Under an open grant one publication is one grant shared by every visitor
 * (`{02er}`'s E9), so grant-scoping separates nobody and the comparison above
 * would be worth nothing.
 *
 * IDEMPOTENT ON (CONTENT GRANT ID, SHA256), which is the ruling's own pair.
 * `claimA2aFileTransferReceipt` is a write-once conditional UPDATE whose row is
 * read back and compared, so the second delivery of a receipt that was SETTLED
 * moves nothing, says nothing new and is answered exactly as the first was. Two
 * things a later receipt may do, and no others: finish a first that died between
 * its claim and its settle, because the far end sends at least once and a
 * receipt claimed and never settled would otherwise never reach this chat; and
 * say the file ARRIVED after an earlier one said it had not. Success supersedes
 * failure once, and nothing ever moves a row that says the file arrived.
 *
 * THE CHAT IS TOLD HERE, through `transfer-notice.ts`'s one door, because this
 * is the only place on the sending instance that learns a file arrived.
 *
 * REUSE. `readPlayerOneWireEnvelope` / `readPlayerOneWireReceipt` (the wire),
 * `findA2aFileTransferByContent` / `claimA2aFileTransferReceipt` /
 * `markA2aFileTransfer{Received,Failed}` (the transfer row),
 * `noteA2aTransferState` (what the chat is told), `findA2aContext` (the
 * conversation), `getA2aGrant` and `isA2aGrantUsable` (01's authority),
 * `isA2aOpenGranteePeerId` (08's marker). New mechanism count: zero.
 */

import { isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isKeyableSegment } from "../conversation/correlation.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { findA2aContext } from "../store/contexts.js";
import {
  claimA2aFileTransferReceipt,
  findA2aFileTransferByContent,
  getA2aFileTransfer,
  markA2aFileTransferFailed,
  markA2aFileTransferReceived,
  type A2aFileTransfer,
} from "../store/file-transfers.js";
import { getA2aGrant } from "../store/grants.js";
import { readPlayerOneWireEnvelope, readPlayerOneWireReceipt } from "../wire/envelope.js";
import { A2A_TRANSFER_REFUSALS, a2aTransferTag } from "./transfer-contract.js";
import { noteA2aTransferState } from "./transfer-notice.js";

const log = createSubsystemLogger("a2a-files");

/**
 * What the handler does next.
 *
 * `handled: false` is the ordinary path: this message is not a delivery fact
 * and the conversation machinery takes it exactly as it always has.
 *
 * `handled: true` means the peer is answered with an acknowledgement and
 * NOTHING ELSE RUNS. The `effect` is for a log line and for a test; it never
 * reaches the peer, because a receipt that changed something and one that
 * changed nothing must be indistinguishable from the outside.
 */
export type A2aInboundReceiptOutcome =
  | { handled: false }
  | { handled: true; effect: "recorded" | "already_known" | "ignored"; transfer?: A2aFileTransfer };

export type A2aInboundReceiptParams = {
  /** The grant the authenticated request came in on. Ours, never the peer's. */
  grantId: string;
  /** The context id as the peer spelled it, when it sent one. */
  peerContextId?: string;
  /** The message's metadata bag, exactly as the peer sent it. */
  metadata: unknown;
  /** The message's text, as the transport read it. */
  text: string;
  now?: () => number;
};

/** Say nothing about what changed, and log which it was. */
function settle(
  effect: "recorded" | "already_known" | "ignored",
  why: string,
  contentGrantId?: string,
  transfer?: A2aFileTransfer,
): A2aInboundReceiptOutcome {
  log.info(
    `evt=a2a_receipt_received effect=${effect} why=${why}` +
      (contentGrantId ? ` transfer=${a2aTransferTag(contentGrantId)}` : ""),
  );
  return { handled: true, effect, ...(transfer ? { transfer } : {}) };
}

/**
 * Take one receipt, or say this message is not one.
 *
 * Never throws: a delivery fact must not be able to fail an exchange, and the
 * caller answers the peer the same way whatever happened here.
 */
export async function acceptA2aFileReceipt(params: A2aInboundReceiptParams): Promise<A2aInboundReceiptOutcome> {
  // AN UNREADABLE ENVELOPE IS AN ORDINARY MESSAGE, not a receipt this build
  // could not read. `readPlayerOneWireReceipt` answers `malformed` for both, so the
  // envelope is read first: without this, every peer whose envelope broke would
  // have its messages swallowed as delivery facts and never delivered at all.
  if (!readPlayerOneWireEnvelope(params.metadata).ok) {
    return { handled: false };
  }
  const read = readPlayerOneWireReceipt(params.metadata);
  if (!read.ok && read.reason === "absent") {
    return { handled: false };
  }

  // ONE MESSAGE IS ONE THING. A message carrying words as well as a receipt is
  // asking to be a turn and a delivery fact at once, and the turn is the half
  // that spends the host's money. It stays an ordinary message and the receipt
  // on it is not acted on -- said in the log rather than silently, because a
  // peer that meant it should be able to find out why nothing happened.
  if (params.text.trim().length > 0) {
    log.info("evt=a2a_receipt_ignored why=message_carries_text");
    return { handled: false };
  }

  // From here the message is a DELIVERY FACT and the answer is the same
  // whatever follows.
  if (!read.ok) {
    return settle("ignored", `unreadable_${read.reason}`);
  }
  const receipt = read.receipt;

  const grant = getA2aGrant(params.grantId);
  if (!grant || !isA2aGrantUsable(grant.state)) {
    return settle("ignored", "grant_not_usable", receipt.contentGrantId);
  }
  if (isA2aOpenGranteePeerId(grant.granteePeerId)) {
    // See the header: one open publication is one grant shared by every
    // visitor, so the grant comparison below would separate nobody.
    return settle("ignored", "open_publication", receipt.contentGrantId);
  }

  const peerContextId = params.peerContextId;
  if (peerContextId === undefined || !isKeyableSegment(peerContextId)) {
    // The key grammar's own question, asked before a key is built from a
    // peer-chosen id rather than letting the builder throw at the handler.
    return settle("ignored", "unusable_context_id", receipt.contentGrantId);
  }
  // NEVER OPENS ONE. A receipt is about a file this instance already shared, so
  // the conversation it names exists or the receipt is about nothing.
  const context = findA2aContext({ grantId: params.grantId, peerContextId });
  if (!context || context.state !== "active") {
    return settle("ignored", "no_conversation", receipt.contentGrantId);
  }
  // BOTH ROLES, NAMED. `server` is a file shared out of a chat this instance
  // hosts, which is the only shape that exists today; `client` is a file shared
  // out of an imported-agent chat, which nothing can confirm today because a
  // host cannot begin a message. Neither is inherited from `resolveContext`, whose
  // refusal is about a peer reaching our conversations to SPEND something.
  if (context.role !== "server" && context.role !== "client") {
    return settle("ignored", "unexpected_role", receipt.contentGrantId);
  }

  const transfer = findA2aFileTransferByContent({
    contentGrantId: receipt.contentGrantId,
    sha256: receipt.sha256,
    direction: "outbound",
  });
  if (!transfer) {
    return settle("ignored", "no_transfer", receipt.contentGrantId);
  }
  if (transfer.grantId !== params.grantId) {
    // A receipt for somebody else's share. The same answer a good one gets.
    return settle("ignored", "wrong_connection", receipt.contentGrantId);
  }

  const claimed = await claimA2aFileTransferReceipt({
    transferKey: transfer.transferKey,
    ...(params.now ? { now: params.now } : {}),
  });
  // The row as it stands NOW, not as it stood before the claim: the claim's own
  // read-back, or for a second delivery the row an earlier one left behind.
  const current = claimed ?? getA2aFileTransfer(transfer.transferKey) ?? transfer;

  // THREE WRITES, SO THREE PLACES TO DIE. The claim, the settle and the notice
  // are separate statements, and the far end sends at least once: it claims its
  // own side only after this instance has ACCEPTED, so a process that stopped
  // after the claim and before the answer is sent the same receipt again. If
  // that second delivery only ever said "already known", a receipt claimed and
  // never settled would leave the row `offered` for ever and this chat never
  // told -- the one fact a receipt exists to deliver. So a receipt no delivery
  // has SETTLED is finished by whichever delivery finds it.
  const unsettled = current.state === "offered" || current.state === "downloading";
  // SUCCESS SUPERSEDES FAILURE, ONCE, AND NEVER THE REVERSE (`{a80}`'s ruling).
  // A receipt is owed for a failure too -- `docs/files.md` requires a receiving
  // side's failure, storage refusal included, to reach this chat -- so a
  // transfer that failed, was reported, and was then fetched successfully sends
  // a second receipt, and a row that could never move again would leave this
  // chat saying the file did not arrive, for ever, about a file that did. So a
  // `verified: true` receipt may move a row an earlier receipt settled as
  // `failed`; the chat is told `recovered`. NOTHING moves a `received` row: a
  // file that arrived has arrived, and `markA2aFileTransferFailed` refuses it
  // in its own WHERE as well. Only the peer this share was made for can send
  // either, about its own download, which it could have said the first time.
  const supersedes = receipt.verified && current.state === "failed";
  if (!claimed && !unsettled && !supersedes) {
    // THE SECOND DELIVERY OF ONE RECEIPT. Nothing moves. The notice is asked
    // again because it may be the step the first delivery never reached; it
    // says nothing a chat has already been told.
    await noteA2aTransferState({ transfer: current, ...(params.now ? { now: params.now } : {}) });
    return settle("already_known", "receipt_already_recorded", receipt.contentGrantId, current);
  }

  const settled = receipt.verified
    ? await markA2aFileTransferReceived({
        transferKey: transfer.transferKey,
        ...(params.now ? { now: params.now } : {}),
      })
    : await markA2aFileTransferFailed({
        transferKey: transfer.transferKey,
        // The peer's own token, or the one word that is true when it gave none.
        reason: receipt.reason ?? A2A_TRANSFER_REFUSALS.peerDidNotSay,
        ...(params.now ? { now: params.now } : {}),
      });

  // AND THE SENDER'S CHAT IS TOLD, which is the whole reason a receipt exists:
  // `docs/files.md` forbids a sender showing an attachment as received merely
  // because it published a URL or finished serving bytes. This is the only
  // thing on this instance that can say otherwise. Awaited rather than fired
  // off, so the notice is written before the peer is answered; it answers
  // rather than throws, so a chat that cannot take it costs the peer nothing,
  // and a notice that was not taken is asked again by the next delivery.
  if (settled) {
    await noteA2aTransferState({ transfer: settled, ...(params.now ? { now: params.now } : {}) });
  }

  return settle(
    "recorded",
    supersedes
      ? "arrived_after_a_reported_failure"
      : claimed
        ? receipt.verified
          ? "verified"
          : "not_verified"
        : "completed_after_an_interrupted_delivery",
    receipt.contentGrantId,
    settled ?? current,
  );
}
