/**
 * The receiver saying it has the file, exactly once, against the real 1p.db.
 *
 * WHAT THESE CASES ARE FOR. The receipt is the only thing on either side that
 * turns "HTTP finished" into "the other instance has it", so the properties
 * worth pinning are the ones that decide whether a chat is told the truth: one
 * receipt however many arms finish the transfer, a send that did NOT leave
 * staying retryable, no task, no hop, no text, and the empty-message rule being
 * the reason an empty message may cross at all.
 *
 * THE TRANSPORT IS A DOUBLE HERE AND A REAL ONE LATER. What is being pinned is
 * the composition and the ordering of the two writes, which are this module's,
 * and a double records exactly what was handed to the transport. The paired
 * journey proves the same receipt over two real instances.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { markA2aContextDeleted, openA2aContext } from "../store/contexts.js";
import {
  a2aFileTransferKey,
  getA2aFileTransfer,
  markA2aFileTransferFailed,
  markA2aFileTransferReceived,
  recordA2aFileTransferOffer,
  startA2aFileTransferAttempt,
  type A2aFileTransferDirection,
} from "../store/file-transfers.js";
import type { A2aOutboundMessage, A2aSendResult, A2aTransport } from "../transport/types.js";
import { a2aOutboundMessageIsEmpty } from "../transport/types.js";
import { A2A_CONTENT_VERSION } from "./content-contract.js";
import { sendA2aFileReceipt } from "./receipt-sender.js";
import {
  A2A_TRANSFER_MAX_ATTEMPTS,
  A2A_TRANSFER_REFUSALS,
  A2A_TRANSFER_RETRY_BACKOFF_MS,
} from "./transfer-contract.js";

let env: A2aTestEnvironment;

const GRANT = "a2a_grant_receipt";
const SHARE = "a2a_share_receipt";
const DIGEST = "b".repeat(64);
const PEER_CONTEXT = "ctx-peer-1";
const CONTEXT_KEY = `${GRANT}:${PEER_CONTEXT}`;
const SESSION = "agent:general";

type Recorder = A2aTransport & { sent: A2aOutboundMessage[] };

function recordingTransport(answer: A2aSendResult = { status: "accepted", peerMessageId: "m-1" }): Recorder {
  const sent: A2aOutboundMessage[] = [];
  return {
    sent,
    carriesFiles: true,
    async send(message) {
      sent.push(message);
      return answer;
    },
    async stream() {
      throw new Error("a receipt never streams");
    },
    async resubscribe() {
      throw new Error("a receipt never resubscribes");
    },
    async cancel() {
      throw new Error("a receipt never cancels");
    },
    async fetchTask() {
      throw new Error("a receipt never fetches a task");
    },
  };
}

async function openConversation(role: "client" | "server" = "client"): Promise<void> {
  await openA2aContext({
    grantId: GRANT,
    role,
    peerContextId: PEER_CONTEXT,
    localSessionKey: SESSION,
    localAgentId: "general",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    now: () => 1_000,
  });
}

async function offerTransfer(direction: A2aFileTransferDirection = "inbound"): Promise<string> {
  const row = await recordA2aFileTransferOffer({
    grantId: GRANT,
    contextKey: CONTEXT_KEY,
    localSessionKey: SESSION,
    direction,
    contentGrantId: SHARE,
    sha256: DIGEST,
    lengthBytes: 2048,
    fileName: "q3.csv",
    noticeKey: "notice-1",
    now: () => 1_000,
  });
  return row.transferKey;
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-receipt-sender-");
  getPlayerOneDb();
});

afterEach(() => {
  env.dispose();
});

describe("the receipt a receiver sends", () => {
  it("carries the share, the digest and verified, and nothing else at all", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, publishedPath: "inbox/q3.csv", now: () => 2_000 });
    const transport = recordingTransport();

    const result = await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 });

    expect(result).toEqual({ status: "sent" });
    expect(transport.sent).toHaveLength(1);
    const message = transport.sent[0];
    expect(message.receipt).toEqual({
      contentGrantId: SHARE,
      sha256: DIGEST,
      verified: true,
      contentVersion: A2A_CONTENT_VERSION,
    });
    // THE THREE ABSENCES ARE THE RULING. No text to read, no task to join, no
    // chain to advance: a delivery fact opens nothing and spends nothing.
    expect(message.text).toBe("");
    expect(message.peerTaskId).toBeUndefined();
    expect(message.chain).toBeUndefined();
    expect(message.files).toBeUndefined();
    expect(message.correlation.grantId).toBe(GRANT);
    expect(message.correlation.peerContextId).toBe(PEER_CONTEXT);
  });

  it("is signed by the product, Arc, as an agent, and by no person or agent id", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, publishedPath: "inbox/q3.csv", now: () => 2_000 });
    const transport = recordingTransport();

    await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 });

    expect(transport.sent[0].author).toEqual({ kind: "agent", displayName: "Arc" });
  });

  it("is why an empty message may cross, and an empty one without it may not", () => {
    // The pair, so neither an always-lenient nor an always-strict rule passes.
    expect(a2aOutboundMessageIsEmpty({ text: "   " })).toBe(true);
    expect(
      a2aOutboundMessageIsEmpty({
        text: "",
        receipt: { contentGrantId: SHARE, sha256: DIGEST, verified: true, contentVersion: A2A_CONTENT_VERSION },
      }),
    ).toBe(false);
    expect(a2aOutboundMessageIsEmpty({ text: "hello" })).toBe(false);
  });

  it("records the claim only after the peer has taken it", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });

    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBeUndefined();
    await sendA2aFileReceipt({ transferKey, transport: recordingTransport(), now: () => 3_000 });
    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBe(3_000);
  });

  it("sends one receipt however many arms finish the same transfer", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    const transport = recordingTransport();

    // Both started before either finished, which is the live download and the
    // boot sweep meeting: the serialiser is what makes the second read the row
    // the first wrote rather than the snapshot it began with.
    const [first, second] = await Promise.all([
      sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 }),
      sendA2aFileReceipt({ transferKey, transport, now: () => 4_000 }),
    ]);

    expect(transport.sent).toHaveLength(1);
    expect([first.status, second.status].toSorted()).toEqual(["already_sent", "sent"]);
  });

  it("says nothing a second time after a restart", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    await sendA2aFileReceipt({ transferKey, transport: recordingTransport(), now: () => 3_000 });

    env.restart();
    getPlayerOneDb();
    const afterRestart = recordingTransport();
    const result = await sendA2aFileReceipt({ transferKey, transport: afterRestart, now: () => 5_000 });

    expect(result).toEqual({ status: "already_sent" });
    expect(afterRestart.sent).toHaveLength(0);
  });
});

describe("a receipt that did not leave", () => {
  it("leaves the row untouched when the peer refused, so a later arm may try", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });

    const refusing = recordingTransport({ status: "refused", reason: "peer_unreachable", detail: "no answer" });
    const result = await sendA2aFileReceipt({ transferKey, transport: refusing, now: () => 3_000 });

    expect(result).toEqual({
      status: "not_delivered",
      detail: "no answer",
      retryAtMs: 3_000 + A2A_TRANSFER_RETRY_BACKOFF_MS[0],
    });
    const deferred = getA2aFileTransfer(transferKey);
    expect(deferred?.receiptAtMs).toBeUndefined();
    // The two retry numbers moved and NOTHING else did: a courtesy message that
    // could not be sent says nothing about whether the file arrived.
    expect(deferred?.state).toBe("received");
    expect(deferred?.failureReason).toBeUndefined();
    expect(deferred?.attempts).toBe(1);

    // THE RETRY IS THE POINT. `docs/files.md` requires these notifications to be
    // retried across disconnects; a claim taken before the send would have made
    // this transfer unconfirmable for ever.
    const later = recordingTransport();
    const after = 3_000 + A2A_TRANSFER_RETRY_BACKOFF_MS[0];
    expect((await sendA2aFileReceipt({ transferKey, transport: later, now: () => after })).status).toBe("sent");
    expect(later.sent).toHaveLength(1);
  });

  it("waits out its backoff rather than asking a peer that has just refused", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    const refusing = recordingTransport({ status: "refused", reason: "peer_unreachable", detail: "no answer" });
    await sendA2aFileReceipt({ transferKey, transport: refusing, now: () => 3_000 });

    // The inversion of the case above: one second before the wait is up, the
    // same call sends nothing at all. Without the pair, a rule that always
    // waited and a rule that never waited would both pass.
    const tooSoon = recordingTransport();
    expect(
      await sendA2aFileReceipt({
        transferKey,
        transport: tooSoon,
        now: () => 3_000 + A2A_TRANSFER_RETRY_BACKOFF_MS[0] - 1,
      }),
    ).toEqual({ status: "not_yet", reason: "backoff" });
    expect(tooSoon.sent).toHaveLength(0);
  });

  it("backs off and then STOPS, so a peer that is down is not asked for ever", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    const down = recordingTransport({ status: "refused", reason: "peer_unreachable", detail: "no answer" });

    let at = 3_000;
    for (let attempt = 0; attempt < A2A_TRANSFER_MAX_ATTEMPTS - 1; attempt += 1) {
      const result = await sendA2aFileReceipt({ transferKey, transport: down, now: () => at });
      expect(result.status, `attempt ${attempt + 1}`).toBe("not_delivered");
      at = (result as { retryAtMs: number }).retryAtMs;
    }
    // The last attempt is the one that gives up: it still asks, and it records
    // no next attempt.
    const last = await sendA2aFileReceipt({ transferKey, transport: down, now: () => at });
    expect(last).toEqual({ status: "not_delivered", detail: "no answer" });
    expect(down.sent).toHaveLength(A2A_TRANSFER_MAX_ATTEMPTS);
    expect(getA2aFileTransfer(transferKey)?.attempts).toBe(A2A_TRANSFER_MAX_ATTEMPTS);

    // And from here nothing asks again, however long anybody waits.
    const muchLater = recordingTransport();
    expect(await sendA2aFileReceipt({ transferKey, transport: muchLater, now: () => at + 86_400_000 })).toEqual({
      status: "not_yet",
      reason: "gave_up",
    });
    expect(muchLater.sent).toHaveLength(0);
  });

  it("gives a transfer that arrived a full budget for saying so", async () => {
    // `attempts` bounds how many times one peer is asked about one file, and
    // both halves draw on it. A download that took three goes must not leave the
    // receipt with almost none, and `received` is the one state where the
    // download can provably never be claimed again.
    await openConversation();
    const transferKey = await offerTransfer();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await startA2aFileTransferAttempt({ transferKey, now: () => 1_100 + attempt });
      await markA2aFileTransferFailed({
        transferKey,
        reason: A2A_TRANSFER_REFUSALS.peerUnreachable,
        now: () => 1_200 + attempt,
      });
    }
    expect(getA2aFileTransfer(transferKey)?.attempts).toBe(3);

    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });

    expect(getA2aFileTransfer(transferKey)?.attempts).toBe(0);
    expect(getA2aFileTransfer(transferKey)?.nextAttemptAtMs).toBeUndefined();
  });

  it("keeps the attempts a failed transfer has already spent against the same peer", async () => {
    // The inversion: `failed` does NOT reset, because a download retry and a
    // receipt retry are both this instance asking the same unreachable peer
    // about the same file.
    await openConversation();
    const transferKey = await offerTransfer();
    await startA2aFileTransferAttempt({ transferKey, now: () => 1_100 });
    await markA2aFileTransferFailed({
      transferKey,
      reason: A2A_TRANSFER_REFUSALS.contentChanged,
      now: () => 1_200,
    });

    expect(getA2aFileTransfer(transferKey)?.attempts).toBe(1);
  });

  it("treats an uncertain send as not delivered, because a second receipt costs nothing", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });

    const uncertain = recordingTransport({ status: "uncertain", detail: "the answer was lost" });
    const result = await sendA2aFileReceipt({ transferKey, transport: uncertain, now: () => 3_000 });

    expect(result).toEqual({
      status: "not_delivered",
      detail: "the answer was lost",
      retryAtMs: 3_000 + A2A_TRANSFER_RETRY_BACKOFF_MS[0],
    });
    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBeUndefined();
  });

  it("does not let a transport that threw be reported as a failed transfer", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    const throwing = recordingTransport();
    throwing.send = async () => {
      throw new Error("socket hang up");
    };

    const result = await sendA2aFileReceipt({ transferKey, transport: throwing, now: () => 3_000 });

    expect(result.status).toBe("not_delivered");
    expect(getA2aFileTransfer(transferKey)?.state).toBe("received");
  });

  it("answers no_transport when nothing is bound, and writes nothing", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });

    expect(await sendA2aFileReceipt({ transferKey, transport: null, now: () => 3_000 })).toEqual({
      status: "no_transport",
    });
    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBeUndefined();
  });
});

describe("what is not owed a receipt", () => {
  it("reports a failure with the token the vocabulary knows", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferFailed({
      transferKey,
      reason: A2A_TRANSFER_REFUSALS.storageRefused,
      now: () => 2_000,
    });
    const transport = recordingTransport();

    expect((await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 })).status).toBe("sent");
    expect(transport.sent[0]?.receipt).toEqual({
      contentGrantId: SHARE,
      sha256: DIGEST,
      verified: false,
      reason: A2A_TRANSFER_REFUSALS.storageRefused,
      contentVersion: A2A_CONTENT_VERSION,
    });
  });

  it("drops a failure reason the vocabulary does not know rather than putting it on the wire", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    // A token from a build that knows a word this one does not. `verified:
    // false` is the load-bearing half and it still crosses.
    await markA2aFileTransferFailed({ transferKey, reason: "a_word_from_the_future", now: () => 2_000 });
    const transport = recordingTransport();

    await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 });

    expect(transport.sent[0]?.receipt?.verified).toBe(false);
    expect(transport.sent[0]?.receipt?.reason).toBeUndefined();
  });

  it("says nothing about a transfer that is still running", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    const transport = recordingTransport();

    expect(await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 })).toEqual({
      status: "not_owed",
      reason: "not_settled",
    });
    expect(transport.sent).toHaveLength(0);
  });

  it("never confirms this instance's own outgoing half to itself", async () => {
    await openConversation();
    const outboundKey = a2aFileTransferKey({
      direction: "outbound",
      grantId: GRANT,
      contentGrantId: SHARE,
      sha256: DIGEST,
    });
    await offerTransfer("outbound");
    await markA2aFileTransferReceived({ transferKey: outboundKey, now: () => 2_000 });
    const transport = recordingTransport();

    expect(await sendA2aFileReceipt({ transferKey: outboundKey, transport, now: () => 3_000 })).toEqual({
      status: "not_owed",
      reason: "no_transfer",
    });
    expect(transport.sent).toHaveLength(0);
  });

  it("does not begin a message on a conversation this instance hosts", async () => {
    // The receipt arrives on a conversation we host; it is SENT on one we are
    // the client of. A hosting instance has no way to speak first yet, and
    // saying so is not the same as saying the conversation is gone.
    await openConversation("server");
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    const transport = recordingTransport();

    expect(await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 })).toEqual({
      status: "not_owed",
      reason: "not_our_send",
    });
    expect(transport.sent).toHaveLength(0);
  });

  it("says nothing into a conversation that has been deleted", async () => {
    await openConversation();
    const transferKey = await offerTransfer();
    await markA2aFileTransferReceived({ transferKey, now: () => 2_000 });
    await markA2aContextDeleted(CONTEXT_KEY, () => 2_500);
    const transport = recordingTransport();

    expect(await sendA2aFileReceipt({ transferKey, transport, now: () => 3_000 })).toEqual({
      status: "not_owed",
      reason: "no_conversation",
    });
    expect(transport.sent).toHaveLength(0);
  });

  it("says nothing about a transfer that has no row at all", async () => {
    const transport = recordingTransport();
    expect(await sendA2aFileReceipt({ transferKey: "inbound:nope:nope:nope", transport })).toEqual({
      status: "not_owed",
      reason: "no_transfer",
    });
    expect(transport.sent).toHaveLength(0);
  });
});
