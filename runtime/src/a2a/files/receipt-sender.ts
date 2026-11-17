/**
 * The receiver of a file telling the sender it has it, once.
 *
 * THE RULING THIS IMPLEMENTS (`{a80}`, 2026-09-21). A receipt is a typed notice
 * riding the EXISTING conversation exchange in the Player One envelope, naming the
 * content grant id, the sha256 and whether the whole file verified. It is sent
 * only AFTER verification and publication, never inferred from an HTTP transfer
 * finishing, there is no route of its own, and it is idempotent on (content
 * grant id, sha256).
 *
 * WHY NOT `sendA2aConversationMessage`. That function is the operator pressing
 * send: it writes their turn into the transcript, takes a causal hop against the
 * conversation row, runs the text through the projection and streams the peer's
 * answer back into the chat. A receipt is none of those things -- it opens no
 * task, takes no turn, spends no per-grant budget and no hop, and there is
 * nothing for the peer to answer. So this composes the envelope itself and calls
 * the bound transport, which is the narrow shape the ruling describes.
 *
 * THE OUTBOUND POLICY IS THE CONVERSATION PATH'S, UNCHANGED. The transport is
 * the one bound at boot, so every request goes through `createA2aSignedFetch`
 * over `createA2aGuardedFetch` against the destination the transport derives
 * from `publication.cardUrl` -- the origin a person typed at pairing. Nothing
 * here supplies a destination and nothing peer-supplied is ever reached: a
 * receipt names a share the peer minted and this module never resolves it to an
 * address.
 *
 * NO TEXT, EVER. `wire/receipt.ts` carries a token from a closed vocabulary, so
 * a filesystem path cannot ride it and each chat renders its own sentence. That
 * is also why the message is empty, and `a2aOutboundMessageIsEmpty` is the rule
 * that says an empty one may cross only because it carries a receipt.
 *
 * EXACTLY ONE RECEIPT, AND WHERE THE "EXACTLY" COMES FROM. Two facts, in this
 * order:
 *
 *   in process   `receiptSends` serialises on the transfer key, so the two arms
 *                that can finish one transfer (a live download and the boot
 *                sweep) cannot both be inside this function at once, and the
 *                second reads the row AFTER the first has written to it;
 *   across a
 *   restart      `claimA2aFileTransferReceipt` is a write-once conditional
 *                UPDATE and the row is read back and compared, so a receipt
 *                already recorded is never sent again.
 *
 * THE CLAIM IS TAKEN AFTER THE PEER ACCEPTS, AND THAT ORDERING IS DELIBERATE.
 * Claiming first would make a receipt that failed to leave unsendable for ever:
 * the row would say a receipt had gone and nothing would ever try again, and
 * `docs/files.md` requires these notifications to be retried and deduplicated
 * across disconnects and restarts. Claiming after means the one window that can
 * produce two is a crash between the peer accepting and this instance writing
 * the row -- and a second receipt for one (share, digest) changes nothing and
 * says nothing at the far end, because that side is idempotent on the same
 * pair. A lost confirmation is the worse of the two failures: the sender's chat
 * would say "not confirmed" for ever about a file that arrived.
 *
 * AND THE RETRY IS BOUNDED ON THE ROW, WHICH IS THE OTHER HALF OF THAT TRADE.
 * At-least-once is only safe if "least" has a ceiling: a peer that is down must
 * not be asked once per boot for ever. `a2aTransferMayBeAttempted` is read
 * before anything leaves and `deferA2aFileTransferAttempt` writes the wait
 * afterwards, so the bound lives on the row rather than in whichever loop
 * happens to be running, and it survives a restart. That is R8's "cap attempts
 * per (share, digest), back off, before anything retries at all", applied to
 * the half of the transfer R8 could not yet see.
 *
 * REUSE. `getA2aFileTransfer` / `claimA2aFileTransferReceipt` /
 * `deferA2aFileTransferAttempt` (the transfer row), `getA2aContext` (the
 * conversation), `getA2aTransport` (the bound transport), `KeyedAsyncQueue`
 * (the same serialiser the partial uses), `A2A_TRANSFER_REFUSALS` and the retry
 * bound (`transfer-contract.ts`). New mechanism count: zero.
 */

import { randomUUID } from "node:crypto";
import { PRODUCT_NAME } from "../../canon/product-name.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { getA2aContext } from "../store/contexts.js";
import {
  claimA2aFileTransferReceipt,
  deferA2aFileTransferAttempt,
  getA2aFileTransfer,
  type A2aFileTransfer,
} from "../store/file-transfers.js";
import { a2aOutboundMessageIsEmpty, getA2aTransport, type A2aTransport } from "../transport/types.js";
import type { A2aWireAuthor } from "../wire/envelope.js";
import type { A2aWireReceipt } from "../wire/receipt.js";
import { A2A_CONTENT_VERSION } from "./content-contract.js";
import {
  A2A_TRANSFER_MAX_ATTEMPTS,
  A2A_TRANSFER_REFUSALS,
  a2aTransferMayBeAttempted,
  a2aTransferNextAttemptAt,
  a2aTransferTag,
  type A2aTransferRefusal,
} from "./transfer-contract.js";

const log = createSubsystemLogger("a2a-files");

/** See the header: one arm at a time per transfer, across the whole process. */
const receiptSends = new KeyedAsyncQueue();

const KNOWN_REFUSALS: ReadonlySet<string> = new Set<string>(Object.values(A2A_TRANSFER_REFUSALS));

/**
 * Who a receipt says said it, which is nobody.
 *
 * The envelope needs an author or it cannot be read at all, and a receipt is the
 * runtime confirming a transfer: no person composed it and no agent chose to
 * send it. So it carries one fixed agent label rather than the operator's name
 * -- which would credit a person with something they did not say -- or a local
 * agent id, which would put an identifier of ours on the wire for no reader. The
 * far side branches a receipt before attribution is ever asked, so this reaches
 * a person only on a build that does not know what a receipt is. The label is
 * the product's name, and nothing on either side compares it.
 */
const A2A_RECEIPT_AUTHOR: A2aWireAuthor = { kind: "agent", displayName: PRODUCT_NAME };

export type A2aFileReceiptResult =
  /** It left and the peer took it. The row now records that. */
  | { status: "sent" }
  /** The row already carried a receipt. Nothing was sent, and that is correct. */
  | { status: "already_sent" }
  /**
   * Nothing is owed yet or ever.
   *
   * `no_transfer`     no row, or an outbound row: a receipt is what the side
   *                   that RECEIVED a file says, and the sender's own half of a
   *                   transfer has nothing to confirm to itself
   * `not_settled`     the transfer is still `offered` or `downloading`, so
   *                   there is no outcome to report
   * `no_conversation` the conversation the transfer belongs to is gone or ended
   * `not_our_send`    we host that conversation, and a host cannot begin a
   *                   message on one: it speaks only in answer to its peer
   */
  | { status: "not_owed"; reason: "no_transfer" | "not_settled" | "no_conversation" | "not_our_send" }
  /** There is nothing bound to carry it. A later boot can try again. */
  | { status: "no_transport" }
  /**
   * It is not this transfer's turn yet, or it never will be again.
   *
   * `backoff`  a failed attempt is still inside its wait
   * `gave_up`  the attempt budget is spent, and nothing will ask again
   *
   * R8's bound, read from the row rather than from a loop, so it holds whichever
   * arm is asking and survives a restart.
   */
  | { status: "not_yet"; reason: "backoff" | "gave_up" }
  /**
   * It did not reach the peer, and the row's STATE is unchanged so a later arm
   * may try; only the two retry numbers moved.
   *
   * Including `uncertain`, where the request left and the answer was lost: a
   * duplicate receipt changes nothing at the far end and an unsent one leaves
   * the other chat wrong for ever, so the retryable reading is the honest one.
   *
   * `retryAtMs` absent means this was the last attempt.
   */
  | { status: "not_delivered"; detail: string; retryAtMs?: number };

/**
 * What this transfer's row says, as a receipt.
 *
 * `verified` is `state === "received"` and nothing else: the row reaches that
 * state only after the whole file hashed to what was pinned and was published,
 * which is the ruling's own definition. A failure carries its TOKEN if the
 * vocabulary knows it and no reason at all if it does not -- a word the far end
 * could not render is worse than none, and `verified: false` is the load-bearing
 * half either way.
 */
export function a2aReceiptForTransfer(transfer: A2aFileTransfer): A2aWireReceipt | null {
  if (transfer.state === "received") {
    return {
      contentGrantId: transfer.contentGrantId,
      sha256: transfer.sha256,
      verified: true,
      contentVersion: A2A_CONTENT_VERSION,
    };
  }
  if (transfer.state !== "failed") {
    return null;
  }
  const reason =
    transfer.failureReason && KNOWN_REFUSALS.has(transfer.failureReason)
      ? (transfer.failureReason as A2aTransferRefusal)
      : undefined;
  return {
    contentGrantId: transfer.contentGrantId,
    sha256: transfer.sha256,
    verified: false,
    ...(reason ? { reason } : {}),
    contentVersion: A2A_CONTENT_VERSION,
  };
}

export type A2aFileReceiptParams = {
  /** The inbound transfer row this receipt is about. */
  transferKey: string;
  /** Defaults to the transport bound at boot. Null means none is. */
  transport?: A2aTransport | null;
  now?: () => number;
};

/**
 * Tell the other instance what happened to the file it shared.
 *
 * Never throws: a receipt is a courtesy owed to another chat, and a transfer
 * that succeeded must not be reported as having failed because the confirmation
 * could not be sent.
 */
export async function sendA2aFileReceipt(params: A2aFileReceiptParams): Promise<A2aFileReceiptResult> {
  return await receiptSends.enqueue(params.transferKey, async () => {
    // INSIDE THE QUEUE, so the second arm reads what the first wrote rather
    // than the snapshot it started with.
    const transfer = getA2aFileTransfer(params.transferKey);
    if (!transfer || transfer.direction !== "inbound") {
      return { status: "not_owed", reason: "no_transfer" };
    }
    if (transfer.receiptAtMs !== undefined) {
      return { status: "already_sent" };
    }
    const receipt = a2aReceiptForTransfer(transfer);
    if (!receipt) {
      return { status: "not_owed", reason: "not_settled" };
    }
    // R8's BOUND, ASKED BEFORE ANYTHING LEAVES. A sweep that asked only "is a
    // receipt owed" would send one per boot for ever at a peer that is down.
    const at = (params.now ?? Date.now)();
    if (
      !a2aTransferMayBeAttempted({ attempts: transfer.attempts, nextAttemptAtMs: transfer.nextAttemptAtMs, now: at })
    ) {
      return {
        status: "not_yet",
        reason: transfer.attempts >= A2A_TRANSFER_MAX_ATTEMPTS ? "gave_up" : "backoff",
      };
    }

    const context = getA2aContext(transfer.contextKey);
    if (!context || context.state !== "active") {
      return { status: "not_owed", reason: "no_conversation" };
    }
    if (context.role !== "client") {
      // WE HOST IT, SO WE CANNOT BEGIN A MESSAGE ON IT. A hosting instance
      // speaks only in answer to the peer; the arm that would have let it begin
      // one was cut from this round. Said as its own reason rather than
      // collapsed into "no conversation", because the conversation is perfectly
      // alive and the way out is what is missing.
      return { status: "not_owed", reason: "not_our_send" };
    }

    const transport = params.transport === undefined ? getA2aTransport() : params.transport;
    if (!transport) {
      return { status: "no_transport" };
    }

    const message = {
      correlation: {
        // The conversation's own kind for a message this instance begins. A
        // receipt is not a turn, and the ingress on the other side never sees
        // this kind: it branches the receipt above the decision that would.
        kind: "initiating_request" as const,
        grantId: context.grantId,
        peerContextId: context.peerContextId,
        messageId: randomUUID(),
      },
      // NO TEXT, NO TASK, NO CHAIN. A receipt joins no task so it cannot be
      // mistaken for work, and it advances no chain so it cannot spend a hop the
      // conversation still needs. Each absence is the ruling, not an omission.
      text: "",
      author: A2A_RECEIPT_AUTHOR,
      receipt,
    };
    if (a2aOutboundMessageIsEmpty(message)) {
      // Unreachable while a receipt is present, and asked anyway: this is the
      // one send site in the runtime that relies on the empty-message exception,
      // so the rule is consulted where it is used rather than assumed.
      return { status: "not_owed", reason: "not_settled" };
    }

    /** Back off, or stop, and say which. The state and the reason never move. */
    const defer = async (detail: string): Promise<A2aFileReceiptResult> => {
      const nextAttemptAtMs = a2aTransferNextAttemptAt({ attempts: transfer.attempts + 1, now: at });
      await deferA2aFileTransferAttempt({
        transferKey: transfer.transferKey,
        nextAttemptAtMs,
        ...(params.now ? { now: params.now } : {}),
      });
      return { status: "not_delivered", detail, ...(nextAttemptAtMs === null ? {} : { retryAtMs: nextAttemptAtMs }) };
    };

    let result;
    try {
      result = await transport.send(message);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // THE TAG, NEVER THE KEY. The transfer key is built from the content grant
      // id, which is a capability and stays out of every log line
      // (`a2aTransferTag`); this line used to write the whole key out in clear.
      log.warn(
        `evt=a2a_receipt_send_threw transfer=${a2aTransferTag(transfer.contentGrantId)} detail=${JSON.stringify(detail)}`,
      );
      return await defer(detail);
    }
    if (result.status !== "accepted") {
      return await defer(result.status === "uncertain" ? result.detail : (result.detail ?? result.reason));
    }

    // THE PEER HAS IT. Only now is the row told, which is what makes a failed
    // send retryable and a successful one final. A null here means another arm
    // claimed it between the read above and this write, which the queue makes
    // impossible in one process and which is still the safe answer: the receipt
    // went, and the row says so.
    await claimA2aFileTransferReceipt({
      transferKey: transfer.transferKey,
      ...(params.now ? { now: params.now } : {}),
    });
    return { status: "sent" };
  });
}
