/**
 * A receipt arriving at the instance that shared the file.
 *
 * WHY THESE CASES GO THROUGH THE REAL REQUEST HANDLER. The branch's whole
 * design is WHERE IT SITS: above `resolveContext`, above the turn budget, above
 * the ingress. A test that called `acceptA2aFileReceipt` directly would pin what
 * the function does and say nothing about the four things that make it a
 * delivery fact rather than a turn, all of which are facts about the path. So
 * the handler is built here with the real ingress spied, the real store, the
 * real wire reader and the real grant budget, and the cases assert what was NOT
 * reached.
 *
 * THE FORGERIES ARE THE OTHER HALF. A receipt for another peer's share, one
 * with the wrong digest, one on an open publication's grant, and the same
 * receipt delivered twice all have to be answered exactly as a good one is --
 * otherwise the surface is an oracle for which shares exist -- while changing
 * nothing at all.
 */

import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../open/types.js";
import { openA2aContext } from "../store/contexts.js";
import {
  claimA2aFileTransferReceipt,
  getA2aFileTransfer,
  markA2aFileTransferReceived,
  recordA2aFileTransferOffer,
  type A2aFileTransferDirection,
} from "../store/file-transfers.js";
import { createA2aGrant } from "../store/grants.js";
import { buildA2aAgentCard } from "../transport/card.js";
import { admitA2aGrantTurn, A2A_GRANT_BUDGET, resetA2aGrantBudgetForTests } from "../transport/grant-budget.js";
import { loadA2aSdk, type A2aSdk } from "../transport/sdk-load.js";
import {
  A2A_CALL_STATE_KEY,
  createPlayerOneA2aRequestHandler,
  readA2aReceiptEffect,
  type A2aAuthorizedCall,
} from "../transport/server-handler.js";
import { A2A_PLAYER_ONE_METADATA_KEY, A2A_PLAYER_ONE_WIRE_VERSION } from "../wire/envelope.js";
import { A2A_CONTENT_VERSION } from "./content-contract.js";
import { A2A_TRANSFER_REFUSALS } from "./transfer-contract.js";
import { ensureA2aTransferTestChat, readA2aTransferNotices } from "./transfer-notice.test-helpers.js";

let env: A2aTestEnvironment;
let sdk: A2aSdk;

const PUBLICATION = "pub-1";
const SHARE = "a2a_share_outbound";
const DIGEST = "c".repeat(64);
const PEER_CONTEXT = "ctx-peer-1";
const SESSION = "agent:general:main";

let grantId = "";
let otherGrantId = "";

const callFor = (grant: string): A2aAuthorizedCall => ({
  grantId: grant,
  localAgentId: "general",
  publishedAgentName: "General",
  peerId: "peer-1",
});

function contextFor(call: A2aAuthorizedCall): ServerCallContext {
  return new sdk.ServerCallContext({
    user: { isAuthenticated: true, userName: call.peerId },
    requestedVersion: "1.0",
    state: new Map<string, unknown>([[A2A_CALL_STATE_KEY, call]]),
  });
}

/** The bag a peer's receipt rides in, built the way a peer would build it. */
function receiptMetadata(
  overrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    [A2A_PLAYER_ONE_METADATA_KEY]: {
      v: A2A_PLAYER_ONE_WIRE_VERSION,
      author: { kind: "agent", displayName: "Peer" },
      contextId: PEER_CONTEXT,
      receipt: {
        cv: A2A_CONTENT_VERSION,
        contentGrantId: SHARE,
        sha256: DIGEST,
        verified: true,
        ...overrides,
      },
      ...envelopeOverrides,
    },
  };
}

type Built = { handler: A2ARequestHandler; ingress: ReturnType<typeof vi.fn> };

function handlerWith(): Built {
  const ingress = vi.fn(async () => {
    throw new Error("the ingress must never see a delivery fact");
  });
  const handler = createPlayerOneA2aRequestHandler({
    sdk,
    card: (id) => buildA2aAgentCard({ endpointUrl: "http://127.0.0.1/x", requestedAgentId: id }),
    markLeaf: () => "entry-0",
    admitContext: async () => {
      throw new Error("a receipt must never open a conversation");
    },
    receiveMessage: ingress as never,
  });
  return { handler, ingress };
}

function sendParams(metadata: unknown, text = ""): ReturnType<A2aSdk["SendMessageRequest"]["fromJSON"]> {
  return sdk.SendMessageRequest.fromJSON({
    message: {
      messageId: "m-1",
      contextId: PEER_CONTEXT,
      role: "ROLE_USER",
      parts: [{ text }],
      metadata,
    },
  });
}

async function offerOutbound(overrides: { grantId?: string; contextKey?: string } = {}): Promise<string> {
  const row = await recordA2aFileTransferOffer({
    grantId: overrides.grantId ?? grantId,
    contextKey: overrides.contextKey ?? `${overrides.grantId ?? grantId}:${PEER_CONTEXT}`,
    localSessionKey: SESSION,
    direction: "outbound" as A2aFileTransferDirection,
    contentGrantId: SHARE,
    sha256: DIGEST,
    lengthBytes: 2048,
    fileName: "q3.csv",
    noticeKey: "notice-1",
    now: () => 1_000,
  });
  return row.transferKey;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-receipt-inbound-");
  getPlayerOneDb();
  resetA2aGrantBudgetForTests();
  sdk = await loadA2aSdk();
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: "peer-1",
    publicationId: PUBLICATION,
    state: "active",
    now: () => 900,
  });
  grantId = grant.grantId;
  const other = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: "peer-2",
    publicationId: "pub-2",
    state: "active",
    now: () => 900,
  });
  otherGrantId = other.grantId;
  await openA2aContext({
    grantId,
    role: "server",
    peerContextId: PEER_CONTEXT,
    localSessionKey: SESSION,
    localAgentId: "general",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    now: () => 1_000,
  });
});

afterEach(() => {
  resetA2aGrantBudgetForTests();
  env.dispose();
});

describe("a receipt reaching the instance that shared the file", () => {
  it("records that the file arrived, and reaches neither the ingress nor a task", async () => {
    const transferKey = await offerOutbound();
    const { handler, ingress } = handlerWith();

    const answer = await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));

    // A MESSAGE, NOT A TASK. A task would claim this instance had started work
    // over a fact it merely recorded.
    expect("messageId" in answer && answer.messageId).toBeTruthy();
    expect("status" in answer).toBe(false);
    expect(ingress).not.toHaveBeenCalled();
    expect(getA2aFileTransfer(transferKey)?.state).toBe("received");
    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBeDefined();
  });

  it("spends no turn, so a peer's whole allowance is still there afterwards", async () => {
    // {a80}'s condition, measured rather than asserted from the code: the branch
    // sits above `admitA2aGrantTurn`, so the grant's minute of turns is
    // untouched by any number of receipts. Driven through the only exported
    // door there is -- spend the budget afterwards and count what it gives.
    await offerOutbound();
    const { handler } = handlerWith();
    for (let repeat = 0; repeat < 3; repeat += 1) {
      await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));
    }

    let admitted = 0;
    while (admitA2aGrantTurn(grantId).ok) {
      admitted += 1;
    }
    expect(admitted).toBe(A2A_GRANT_BUDGET.turnsPerMinute);
  });

  it("answers the second delivery of one receipt exactly as the first, and moves nothing", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();
    const call = contextFor(callFor(grantId));

    const first = await handler.sendMessage(sendParams(receiptMetadata()), call);
    const firstRow = getA2aFileTransfer(transferKey);
    const second = await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));
    const secondRow = getA2aFileTransfer(transferKey);

    // The same SHAPE of answer: a message with no parts, and no task.
    expect("messageId" in second && second.messageId).toBeTruthy();
    expect("status" in second).toBe(false);
    expect("parts" in second && second.parts).toEqual("parts" in first && first.parts);
    // And the row did not move: same state, same receipt stamp, same updated_at.
    expect(secondRow).toEqual(firstRow);
  });

  it("records a failure with the peer's own token", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();

    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.storageRefused })),
      contextFor(callFor(grantId)),
    );

    const row = getA2aFileTransfer(transferKey);
    expect(row?.state).toBe("failed");
    expect(row?.failureReason).toBe(A2A_TRANSFER_REFUSALS.storageRefused);
  });

  it("says the other end did not say why, rather than inventing a cause", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();

    await handler.sendMessage(
      // A word from a build this one does not know. `wire/receipt.ts` degrades
      // the reason and keeps `verified: false`, which is the load-bearing half.
      sendParams(receiptMetadata({ verified: false, reason: "a_word_from_the_future" })),
      contextFor(callFor(grantId)),
    );

    const row = getA2aFileTransfer(transferKey);
    expect(row?.state).toBe("failed");
    expect(row?.failureReason).toBe(A2A_TRANSFER_REFUSALS.peerDidNotSay);
  });
});

describe("a receipt that is not this peer's to send", () => {
  /** Every forgery answers like a good receipt and changes nothing. */
  async function expectNothingChanged(metadata: unknown, transferKey: string, call = callFor(grantId)): Promise<void> {
    const before = getA2aFileTransfer(transferKey);
    const { handler, ingress } = handlerWith();
    const answer = await handler.sendMessage(sendParams(metadata), contextFor(call));
    expect("messageId" in answer && answer.messageId).toBeTruthy();
    expect("status" in answer).toBe(false);
    expect(ingress).not.toHaveBeenCalled();
    expect(getA2aFileTransfer(transferKey)).toEqual(before);
  }

  it("changes nothing when it names a share this peer was never given", async () => {
    const transferKey = await offerOutbound();
    // The share and the digest are right; the CONNECTION it arrives on is not.
    await openA2aContext({
      grantId: otherGrantId,
      role: "server",
      peerContextId: PEER_CONTEXT,
      localSessionKey: SESSION,
      localAgentId: "general",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      now: () => 1_000,
    });
    await expectNothingChanged(receiptMetadata(), transferKey, callFor(otherGrantId));
  });

  it("changes nothing when the digest is not the one that was shared", async () => {
    const transferKey = await offerOutbound();
    await expectNothingChanged(receiptMetadata({ sha256: "d".repeat(64) }), transferKey);
  });

  it("changes nothing when it arrives on an open publication's grant", async () => {
    // Strangers send no receipts. The open route already strips the envelope,
    // and this is the half that does not depend on it remembering.
    const openGrant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
      publicationId: "pub-open",
      state: "active",
      now: () => 900,
    });
    await openA2aContext({
      grantId: openGrant.grantId,
      role: "server",
      peerContextId: PEER_CONTEXT,
      localSessionKey: SESSION,
      localAgentId: "general",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      now: () => 1_000,
    });
    const transferKey = await offerOutbound();
    await expectNothingChanged(receiptMetadata(), transferKey, callFor(openGrant.grantId));
  });

  it("changes nothing when the receipt cannot be read at all", async () => {
    const transferKey = await offerOutbound();
    await expectNothingChanged(receiptMetadata({ verified: "yes" }), transferKey);
  });

  it("changes nothing when the content contract is one this build does not know", async () => {
    const transferKey = await offerOutbound();
    await expectNothingChanged(receiptMetadata({ cv: A2A_CONTENT_VERSION + 9 }), transferKey);
  });

  it("changes nothing when it names a conversation this instance has no row for", async () => {
    const transferKey = await offerOutbound();
    const { handler, ingress } = handlerWith();
    const before = getA2aFileTransfer(transferKey);
    const params = sdk.SendMessageRequest.fromJSON({
      message: {
        messageId: "m-1",
        contextId: "ctx-nobody-has",
        role: "ROLE_USER",
        parts: [{ text: "" }],
        // The envelope has to echo the same id or the two disagree.
        metadata: {
          [A2A_PLAYER_ONE_METADATA_KEY]: {
            ...(receiptMetadata()[A2A_PLAYER_ONE_METADATA_KEY] as object),
            contextId: "ctx-nobody-has",
          },
        },
      },
    });

    const answer = await handler.sendMessage(params, contextFor(callFor(grantId)));

    expect("messageId" in answer && answer.messageId).toBeTruthy();
    expect(ingress).not.toHaveBeenCalled();
    expect(getA2aFileTransfer(transferKey)).toEqual(before);
  });
});

describe("what is not a delivery fact", () => {
  it("leaves an ordinary message to the ordinary path", async () => {
    const { handler, ingress } = handlerWith();
    await expect(
      handler.sendMessage(
        sdk.SendMessageRequest.fromJSON({
          message: { messageId: "m-1", contextId: PEER_CONTEXT, role: "ROLE_USER", parts: [{ text: "hello" }] },
        }),
        contextFor(callFor(grantId)),
      ),
      // The ingress double throws, which is how we know it was reached: the
      // point of this case is that an ordinary message is NOT swallowed.
    ).rejects.toThrow("the ingress must never see a delivery fact");
    expect(ingress).toHaveBeenCalled();
  });

  it("leaves a message whose envelope cannot be read to the ordinary path", async () => {
    // The trap this closes: `readPlayerOneWireReceipt` answers `malformed` both for a
    // broken receipt and for a broken ENVELOPE, so a branch that asked only the
    // first would swallow every message from a peer whose envelope broke.
    const { handler, ingress } = handlerWith();
    await expect(
      handler.sendMessage(
        sendParams({ [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION } }, "hello"),
        contextFor(callFor(grantId)),
      ),
    ).rejects.toThrow("the ingress must never see a delivery fact");
    expect(ingress).toHaveBeenCalled();
  });

  it("will not let one message be a turn and a delivery fact at once", async () => {
    // A message carrying words as well as a receipt stays an ordinary message:
    // the turn is the half that spends the host's money, and the receipt on it
    // is not acted on.
    const transferKey = await offerOutbound();
    const { handler, ingress } = handlerWith();
    await expect(
      handler.sendMessage(sendParams(receiptMetadata(), "and here is a question"), contextFor(callFor(grantId))),
    ).rejects.toThrow("the ingress must never see a delivery fact");
    expect(ingress).toHaveBeenCalled();
    expect(getA2aFileTransfer(transferKey)?.state).toBe("offered");
  });
});

describe("what the chat that shared the file is told", () => {
  // A REAL CHAT, made the way production makes a conversation's chat, and read
  // back off its transcript. The cases above run with no chat at all, which is
  // itself a case: a receipt is recorded whether or not anybody can be told.
  beforeEach(async () => {
    await ensureA2aTransferTestChat({ env, sessionKey: SESSION, agentId: "general" });
  });

  it("says the file reached the other instance, once, however often the receipt arrives", async () => {
    await offerOutbound();
    const { handler } = handlerWith();
    for (let repeat = 0; repeat < 3; repeat += 1) {
      await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));
    }

    const notices = readA2aTransferNotices(SESSION);
    expect(notices.map((notice) => notice.state)).toEqual(["received"]);
    expect(notices[0]?.data.side).toBe("sender");
    expect(notices[0]?.text).toContain('The file "q3.csv" reached the other instance and was verified there.');
  });

  it("says why not, in the other instance's own token", async () => {
    await offerOutbound();
    const { handler } = handlerWith();
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.hashMismatch })),
      contextFor(callFor(grantId)),
    );

    const notices = readA2aTransferNotices(SESSION);
    expect(notices.map((notice) => notice.state)).toEqual(["failed"]);
    expect(notices[0]?.data.reason).toBe(A2A_TRANSFER_REFUSALS.hashMismatch);
  });

  it("says nothing for a forgery", async () => {
    await offerOutbound();
    const { handler } = handlerWith();
    await handler.sendMessage(sendParams(receiptMetadata({ sha256: "d".repeat(64) })), contextFor(callFor(grantId)));
    expect(readA2aTransferNotices(SESSION)).toEqual([]);
  });

  // THE ONE THAT BITES. The far end sends at least once and claims its own side
  // only after this instance has accepted, so a process that died between the
  // claim and the settle is sent the same receipt again -- and an arm that
  // answered "already known" to it left the row `offered` and this chat
  // untold, for ever.
  it("finishes a delivery that died between its claim and its settle", async () => {
    const transferKey = await offerOutbound();
    // Exactly what a process that stopped there leaves behind.
    expect(await claimA2aFileTransferReceipt({ transferKey, now: () => 2_000 })).not.toBeNull();
    expect(getA2aFileTransfer(transferKey)?.state).toBe("offered");

    const { handler } = handlerWith();
    const context = contextFor(callFor(grantId));
    await handler.sendMessage(sendParams(receiptMetadata()), context);

    expect(getA2aFileTransfer(transferKey)?.state).toBe("received");
    expect(readA2aReceiptEffect(context)).toBe("recorded");
    // And the receipt stamp is the FIRST delivery's: the claim stayed write-once.
    expect(getA2aFileTransfer(transferKey)?.receiptAtMs).toBe(2_000);
    expect(readA2aTransferNotices(SESSION).map((notice) => notice.state)).toEqual(["received"]);

    // The delivery after that is an ordinary duplicate again.
    const settledRow = getA2aFileTransfer(transferKey);
    const again = contextFor(callFor(grantId));
    await handler.sendMessage(sendParams(receiptMetadata()), again);
    expect(readA2aReceiptEffect(again)).toBe("already_known");
    expect(getA2aFileTransfer(transferKey)).toEqual(settledRow);
    expect(readA2aTransferNotices(SESSION)).toHaveLength(1);
  });

  it("tells the chat on a second delivery when the first settled the row and never got as far as saying so", async () => {
    const transferKey = await offerOutbound();
    await claimA2aFileTransferReceipt({ transferKey, now: () => 2_000 });
    await markA2aFileTransferReceived({ transferKey, now: () => 2_001 });
    expect(readA2aTransferNotices(SESSION)).toEqual([]);

    const { handler } = handlerWith();
    await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));

    expect(readA2aTransferNotices(SESSION).map((notice) => notice.state)).toEqual(["received"]);
  });

  // SUCCESS SUPERSEDES FAILURE, ONCE. A failure is reported to this chat, so a
  // transfer that failed and was then fetched successfully sends a second
  // receipt, and a row that could never move again would leave this chat saying
  // the file did not arrive about a file that did.
  it("says the file arrived after all when a success follows a reported failure", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.storageRefused })),
      contextFor(callFor(grantId)),
    );
    expect(getA2aFileTransfer(transferKey)?.state).toBe("failed");

    const context = contextFor(callFor(grantId));
    await handler.sendMessage(sendParams(receiptMetadata()), context);

    expect(readA2aReceiptEffect(context)).toBe("recorded");
    const row = getA2aFileTransfer(transferKey);
    expect(row?.state).toBe("received");
    expect(row?.failureReason).toBeUndefined();
    expect(readA2aTransferNotices(SESSION).map((notice) => notice.state)).toEqual(["failed", "recovered"]);

    // ONCE. The success is final: neither a repeat of it nor a failure after it
    // moves the row or says anything.
    const settledRow = getA2aFileTransfer(transferKey);
    await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.hashMismatch })),
      contextFor(callFor(grantId)),
    );
    expect(getA2aFileTransfer(transferKey)).toEqual(settledRow);
    expect(readA2aTransferNotices(SESSION)).toHaveLength(2);
  });

  it("changes nothing when a second failure follows a first", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.storageRefused })),
      contextFor(callFor(grantId)),
    );
    const settledRow = getA2aFileTransfer(transferKey);

    const context = contextFor(callFor(grantId));
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.hashMismatch })),
      context,
    );

    expect(readA2aReceiptEffect(context)).toBe("already_known");
    expect(getA2aFileTransfer(transferKey)).toEqual(settledRow);
    expect(readA2aTransferNotices(SESSION).map((notice) => notice.state)).toEqual(["failed"]);
  });

  // NEVER THE REVERSE.
  it("changes nothing when a second receipt contradicts one that settled", async () => {
    const transferKey = await offerOutbound();
    const { handler } = handlerWith();
    await handler.sendMessage(sendParams(receiptMetadata()), contextFor(callFor(grantId)));
    const settledRow = getA2aFileTransfer(transferKey);

    const context = contextFor(callFor(grantId));
    await handler.sendMessage(
      sendParams(receiptMetadata({ verified: false, reason: A2A_TRANSFER_REFUSALS.hashMismatch })),
      context,
    );

    expect(readA2aReceiptEffect(context)).toBe("already_known");
    expect(getA2aFileTransfer(transferKey)).toEqual(settledRow);
    expect(readA2aTransferNotices(SESSION).map((notice) => notice.state)).toEqual(["received"]);
  });
});

describe("what the route is told, and the peer is not", () => {
  /** The answer with the one member that is random by design taken out. */
  function comparable(answer: unknown): unknown {
    const json = sdk.Message.toJSON(answer as never) as Record<string, unknown>;
    expect(typeof json.messageId).toBe("string");
    return { ...json, messageId: "<random>" };
  }

  it("leaves the effect on the call for a good receipt, a duplicate and a forgery, and answers all three alike", async () => {
    await offerOutbound();
    const { handler } = handlerWith();

    const good = contextFor(callFor(grantId));
    const goodAnswer = await handler.sendMessage(sendParams(receiptMetadata()), good);
    const duplicate = contextFor(callFor(grantId));
    const duplicateAnswer = await handler.sendMessage(sendParams(receiptMetadata()), duplicate);
    const forged = contextFor(callFor(grantId));
    const forgedAnswer = await handler.sendMessage(sendParams(receiptMetadata({ sha256: "d".repeat(64) })), forged);

    expect(readA2aReceiptEffect(good)).toBe("recorded");
    expect(readA2aReceiptEffect(duplicate)).toBe("already_known");
    expect(readA2aReceiptEffect(forged)).toBe("ignored");

    // The whole point of putting it on the call: the REPLY cannot tell them
    // apart. Compared as the JSON that crosses, less the random message id.
    expect(comparable(duplicateAnswer)).toEqual(comparable(goodAnswer));
    expect(comparable(forgedAnswer)).toEqual(comparable(goodAnswer));
    // And nothing of ours is in it: no metadata, no reason, no part.
    expect(comparable(goodAnswer)).not.toHaveProperty("metadata");
    expect((comparable(goodAnswer) as { parts?: unknown[] }).parts ?? []).toEqual([]);
  });

  it("marks every refusal a refusal: another peer's share, an open publication, an unreadable receipt", async () => {
    await offerOutbound();
    const { handler } = handlerWith();

    // Another peer's share: the right share and digest on the wrong connection.
    await openA2aContext({
      grantId: otherGrantId,
      role: "server",
      peerContextId: PEER_CONTEXT,
      localSessionKey: SESSION,
      localAgentId: "general",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      now: () => 1_000,
    });
    const foreign = contextFor(callFor(otherGrantId));
    await handler.sendMessage(sendParams(receiptMetadata()), foreign);
    expect(readA2aReceiptEffect(foreign)).toBe("ignored");

    // A stranger on an open publication's grant.
    const openGrant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
      publicationId: "pub-open",
      state: "active",
      now: () => 900,
    });
    await openA2aContext({
      grantId: openGrant.grantId,
      role: "server",
      peerContextId: PEER_CONTEXT,
      localSessionKey: SESSION,
      localAgentId: "general",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      now: () => 1_000,
    });
    const stranger = contextFor(callFor(openGrant.grantId));
    await handler.sendMessage(sendParams(receiptMetadata()), stranger);
    expect(readA2aReceiptEffect(stranger)).toBe("ignored");

    const unreadable = contextFor(callFor(grantId));
    await handler.sendMessage(sendParams(receiptMetadata({ verified: "yes" })), unreadable);
    expect(readA2aReceiptEffect(unreadable)).toBe("ignored");
  });

  it("leaves no mark on a message that is not a delivery fact", async () => {
    const { handler } = handlerWith();
    const context = contextFor(callFor(grantId));
    await expect(
      handler.sendMessage(
        sdk.SendMessageRequest.fromJSON({
          message: { messageId: "m-1", contextId: PEER_CONTEXT, role: "ROLE_USER", parts: [{ text: "hello" }] },
        }),
        context,
      ),
    ).rejects.toThrow("the ingress must never see a delivery fact");
    expect(readA2aReceiptEffect(context)).toBeNull();
  });

  it("marks the streaming arm the same way", async () => {
    await offerOutbound();
    const { handler } = handlerWith();
    const context = contextFor(callFor(grantId));
    for await (const _frame of handler.sendMessageStream(sendParams(receiptMetadata()), context)) {
      // One frame; drained so the generator finishes.
    }
    expect(readA2aReceiptEffect(context)).toBe("recorded");
  });
});

describe("the streaming arm", () => {
  it("answers a delivery fact with one frame and ends, holding no slot open", async () => {
    const transferKey = await offerOutbound();
    const { handler, ingress } = handlerWith();

    const frames = [];
    for await (const frame of handler.sendMessageStream(sendParams(receiptMetadata()), contextFor(callFor(grantId)))) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload?.$case).toBe("message");
    expect(ingress).not.toHaveBeenCalled();
    expect(getA2aFileTransfer(transferKey)?.state).toBe("received");
  });
});
