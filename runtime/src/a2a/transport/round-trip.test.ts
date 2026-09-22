/**
 * This instance's client transport talking to this instance's route, over a
 * real socket, in one process.
 *
 * THE CASE THAT BITES is `a message crosses and arrives at the ingress with its
 * author and its text intact`: every unit test on either half can pass while
 * the two disagree about where the envelope lives, what the endpoint URL is or
 * which bytes the signature covers, because each half is tested against its own
 * idea of the wire. Only a real socket compares the two.
 *
 * TWO INSTANCES IN ONE PROCESS, AND HOW. They share one database and one state
 * dir, so the client cannot use the instance identity -- the server would
 * correctly refuse its own key as `self_peer`. The client is given a key of its
 * own through `loadIdentity`, registered as an ordinary peer, and the store then
 * holds exactly what two real instances would hold between them: an export
 * grant the server authorises against, and an import grant the client resolves
 * its target from.
 *
 * The ingress is the only stub, and it records what it was handed.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION, A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_TEST_HOST_AGENT, startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { type A2aTestKeys, createA2aTestKeys } from "../a2a.test-helpers.js";
import type { A2aCorrelation } from "../conversation/correlation.js";
import { A2A_MAX_CAUSAL_HOPS } from "../conversation/hop-guard.js";
import type { A2aIngressMessage, A2aIngressOutcome } from "../conversation/ingress.js";
import { A2A_CONTENT_VERSION } from "../files/content-contract.js";
import { configureA2aProtocolRoute } from "../http/protocol-route.js";
import { openA2aContext, readA2aContextReplyPokeUrl } from "../store/contexts.js";
import { getA2aFileTransfer, recordA2aFileTransferOffer } from "../store/file-transfers.js";
import { createA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { db } from "../store/rows.js";
import { findA2aTask } from "../store/tasks.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./client.js";
import type { A2aInboundEvent, A2aTransport } from "./types.js";

let harness: A2aRouteHarness;
let transport: A2aTransport;
let clientKeys: A2aTestKeys;
let outgoingGrantId: string;
let received: A2aIngressMessage[];

const PEER_CONTEXT = "ctx-round-trip";

function correlation(overrides?: Partial<A2aCorrelation>): A2aCorrelation {
  return {
    kind: "initiating_request",
    grantId: outgoingGrantId,
    peerContextId: PEER_CONTEXT,
    messageId: "m-1",
    ...overrides,
  };
}

beforeEach(async () => {
  received = [];
  harness = await startA2aRouteHarness();
  clientKeys = harness.peerKeys;

  // The client's own view: the same publication, reached at the share URL a
  // person would have pasted, under an import grant.
  const outgoing = await createA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: harness.peerId,
    publicationId: harness.publicationId,
    state: "active",
  });
  outgoingGrantId = outgoing.grantId;
  const { upsertA2aPublishedAgent } = await import("../store/publications.js");
  await upsertA2aPublishedAgent({
    hostPeerId: harness.selfPeerId,
    hostAgentId: A2A_TEST_HOST_AGENT,
    cardUrl: harness.agentUrl(),
  });

  configureA2aProtocolRoute({
    // THE ROW IS WRITTEN, not fabricated. This double used to return a context
    // OBJECT and store nothing, which no assertion noticed until `getTask` and
    // `cancelTask` started asking the store whether the conversation behind a
    // task is one this instance hosts (B1). Production always writes it --
    // `admitA2aHostedContext` goes through `admitA2aServerContext` to
    // `openA2aContext` -- so a double that does not is a double telling a
    // different story from the code.
    admitContext: async ({ call, peerContextId }) =>
      await openA2aContext({
        grantId: call.grantId,
        role: "server",
        peerContextId,
        localSessionKey: `agent:${call.localAgentId}:main`,
        localAgentId: call.localAgentId,
        returnRoute: { delivery: { deliver: false } },
      }),
    receiveMessage: async (message): Promise<A2aIngressOutcome> => {
      received.push(message);
      return {
        state: { status: "delivered", deliveryId: `d-${received.length}` },
        correlation: {
          kind: "return_input",
          grantId: message.grantId,
          peerContextId: message.event.peerContextId,
          messageId: message.event.peerMessageId,
        },
        correlationKey: `k-${received.length}`,
        contextKey: `${message.grantId}:${message.event.peerContextId}`,
        author: { kind: "agent", displayName: "peer" },
      };
    },
  });

  forgetA2aPeerCard();
  transport = createA2aSdkTransport({
    loadIdentity: () => ({
      ok: true,
      identity: {
        keyId: clientKeys.keyId,
        publicKey: clientKeys.publicKey,
        publicKeyPem: "",
        privateKeyPem: clientKeys.privateKeyPem,
        createdAtMs: 0,
      },
    }),
  });
});

afterEach(async () => {
  configureA2aProtocolRoute({});
  forgetA2aPeerCard();
  await harness?.dispose();
});

describe("a message from this instance's client reaches this instance's route", () => {
  it("arrives at the ingress with its text, its author and its context intact", async () => {
    const result = await transport.send({
      correlation: correlation(),
      text: "what is the capital of Peru",
      author: { kind: "human", displayName: "Ada" },
    });
    expect(result.status).toBe("accepted");
    expect(received).toHaveLength(1);
    const arrived = received[0];
    expect(arrived?.event.text).toBe("what is the capital of Peru");
    expect(arrived?.event.peerContextId).toBe(PEER_CONTEXT);
    expect(arrived?.event.peerMessageId).toBe("m-1");
    // The envelope survived the crossing and was read, not guessed.
    expect(arrived?.event.envelope.ok).toBe(true);
    if (arrived?.event.envelope.ok) {
      expect(arrived.event.envelope.envelope.author).toEqual({ kind: "human", displayName: "Ada" });
    }
  });

  it("carries the late-reply address in A2A's own push notification field, and the host keeps only an approved one", async () => {
    // The grant's return origin has no updater on purpose (it is written once,
    // from the signed pairing body), so the fixture writes the column directly.
    db()
      .prepare("UPDATE a2a_grants SET return_origin = ? WHERE grant_id = ?")
      .run("https://importer.example", harness.grantId);
    const hostedKey = `${harness.grantId}:${PEER_CONTEXT}`;

    const offered = "https://importer.example/webhooks/abcdefghijklmnopqrstuv";
    const first = await transport.send({
      correlation: correlation(),
      text: "this may take an hour",
      author: { kind: "human", displayName: "Ada" },
      replyPokeUrl: offered,
    });
    expect(first.status).toBe("accepted");
    expect(readA2aContextReplyPokeUrl(hostedKey)).toBe(offered);

    // The same importer, now naming somebody else's origin. The message is
    // still taken, and the address it carried is not: the old one goes too.
    const second = await transport.send({
      correlation: correlation({ messageId: "m-2" }),
      text: "and another thing",
      author: { kind: "human", displayName: "Ada" },
      replyPokeUrl: "https://elsewhere.example/webhooks/abcdefghijklmnopqrstuv",
    });
    expect(second.status).toBe("accepted");
    expect(received).toHaveLength(2);
    expect(readA2aContextReplyPokeUrl(hostedKey)).toBeNull();
  });

  it("carries a receipt across, records it, and never reaches the ingress with it", async () => {
    // THE DELIVERY FACT, OVER THE REAL SOCKET, END TO END. Every unit test
    // either side can pass while the two halves disagree about where the
    // receipt lives: the writer puts it in the envelope's bag, the reader takes
    // it out of one, and only a real crossing compares them. What is asserted
    // is the far end's OWN ROW rather than a stub's copy of the envelope, which
    // is the whole chain -- the client composed it, the route authenticated it,
    // the handler branched it and the store moved.
    //
    // An earlier version of this case asserted that the ingress was handed the
    // receipt. That was true while nothing acted on one; it is the opposite of
    // the ruling now, because a receipt that reached the ingress would be input.
    const contextKey = `${harness.grantId}:${PEER_CONTEXT}`;
    await openA2aContext({
      grantId: harness.grantId,
      role: "server",
      peerContextId: PEER_CONTEXT,
      localSessionKey: `agent:${A2A_TEST_HOST_AGENT}:main`,
      localAgentId: A2A_TEST_HOST_AGENT,
      returnRoute: { delivery: { deliver: false } },
    });
    const offered = await recordA2aFileTransferOffer({
      grantId: harness.grantId,
      contextKey,
      localSessionKey: `agent:${A2A_TEST_HOST_AGENT}:main`,
      direction: "outbound",
      contentGrantId: "a2a_AAAABBBBCCCCDDDD-_",
      sha256: "b".repeat(64),
      lengthBytes: 4096,
      noticeKey: "notice-round-trip",
    });

    const result = await transport.send({
      correlation: correlation({ messageId: "m-receipt" }),
      // It rides an EXISTING exchange rather than a route of its own, which is
      // the ruling, and it opens no task and takes no turn -- so the message it
      // rides carries no text at all.
      text: "",
      author: { kind: "agent", displayName: "the other instance" },
      receipt: {
        contentGrantId: "a2a_AAAABBBBCCCCDDDD-_",
        sha256: "b".repeat(64),
        verified: true,
        contentVersion: A2A_CONTENT_VERSION,
      },
    });

    expect(result.status).toBe("accepted");
    // NO TASK, which is the half a peer can see: the answer is a message, so
    // the SDK client reports a peer message id and no task id at all.
    expect(result).toEqual({ status: "accepted", peerMessageId: expect.any(String) });
    // NOTHING REACHED THE INGRESS. This send is the only one in the case, so an
    // empty recorder is the proof that a delivery fact never became input.
    expect(received).toHaveLength(0);
    // And the row moved, which is what the receipt was for.
    const settled = getA2aFileTransfer(offered.transferKey);
    expect(settled?.state).toBe("received");
    expect(settled?.receiptAtMs).toBeDefined();
  });

  it("records the task the server named, so a peer that restarts does not carry continuity", async () => {
    const result = await transport.send({
      correlation: correlation(),
      text: "hello",
      author: { kind: "agent", displayName: "Researcher" },
    });
    if (result.status !== "accepted" || !result.peerTaskId) {
      throw new Error(`expected an accepted send with a task, got ${JSON.stringify(result)}`);
    }
    // The ROW is this instance's own record, keyed by the grant. The peer's
    // agreement is not what makes the conversation continue; this is.
    const row = findA2aTask({ grantId: harness.grantId, peerTaskId: result.peerTaskId });
    expect(row?.state).toBe("working");
  });

  it("streams the task frame back over SSE", async () => {
    const events: A2aInboundEvent[] = [];
    const result = await transport.stream(
      {
        correlation: correlation({ messageId: "m-stream" }),
        text: "stream please",
        author: { kind: "agent", displayName: "R" },
      },
      (event) => events.push(event),
    );
    expect(result.status).toBe("accepted");
    expect(events.some((event) => event.kind === "task_status")).toBe(true);
  });

  it("fetches a task's state without pulling the peer's transcript", async () => {
    const sent = await transport.send({
      correlation: correlation({ messageId: "m-fetch" }),
      text: "hi",
      author: { kind: "agent", displayName: "R" },
    });
    if (sent.status !== "accepted" || !sent.peerTaskId) {
      throw new Error("expected an accepted send");
    }
    const snapshot = await transport.fetchTask({ correlation: correlation(), peerTaskId: sent.peerTaskId });
    expect(snapshot).toMatchObject({ status: "found", task: { state: "working", peerContextId: PEER_CONTEXT } });
  });

  it("answers absent for a task the peer does not have, and only for that", async () => {
    // A send first, so the client has a card and the failure is genuinely the
    // peer's answer rather than a discovery problem.
    await transport.send({
      correlation: correlation({ messageId: "m-x" }),
      text: "hi",
      author: { kind: "agent", displayName: "R" },
    });
    const snapshot = await transport.fetchTask({ correlation: correlation(), peerTaskId: "no-such-task" });
    // `absent` is the peer's own answer. A transport failure is `unavailable`,
    // which is the distinction the third arm exists to keep.
    expect(snapshot).toEqual({ status: "absent" });
  });

  it("asks for a cancellation and records it as a request, not as a success", async () => {
    const sent = await transport.send({
      correlation: correlation({ messageId: "m-cancel" }),
      text: "long job",
      author: { kind: "agent", displayName: "R" },
    });
    if (sent.status !== "accepted" || !sent.peerTaskId) {
      throw new Error("expected an accepted send");
    }
    const result = await transport.cancel({ correlation: correlation(), peerTaskId: sent.peerTaskId });
    expect(result.status).toBe("requested");
    const row = findA2aTask({ grantId: harness.grantId, peerTaskId: sent.peerTaskId });
    expect(row?.cancelRequestedAtMs).toBeGreaterThan(0);
    // The state is untouched: a requested cancellation and a cancelled task are
    // two facts, and they disagree until the work actually stops.
    expect(row?.state).toBe("working");
  });

  it("stops at the grant before the request leaves, once a human has revoked it", async () => {
    await revokeA2aGrant(outgoingGrantId);
    const result = await transport.send({
      correlation: correlation({ messageId: "m-revoked" }),
      text: "still there?",
      author: { kind: "agent", displayName: "R" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "grant_not_usable" });
    expect(received).toHaveLength(0);
  });

  it("reports a peer's refusal as a refusal, not as an uncertain send", async () => {
    // The server side loses its grant, so the route refuses with a 403 while
    // the client's own grant is still usable.
    await revokeA2aGrant(harness.grantId);
    const result = await transport.send({
      correlation: correlation({ messageId: "m-refused" }),
      text: "hello",
      author: { kind: "agent", displayName: "R" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "peer_refused" });
  });

  it("reports a peer that is not listening as unreachable, never as refused", async () => {
    // The ADDRESS goes dead, not the store: closing the harness would also
    // close the database, and the client would then refuse at the grant
    // without ever reaching the network -- which would prove nothing. And the
    // port has to be one that was really listening and is not: an unroutable
    // literal like port 1 is refused by undici itself as a "bad port", with no
    // ECONNREFUSED anywhere in the error, which is a different case entirely.
    await harness.closeServer();
    forgetA2aPeerCard();
    const result = await transport.send({
      correlation: correlation({ messageId: "m-down" }),
      text: "anyone there",
      author: { kind: "agent", displayName: "R" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "peer_unreachable" });
  });
});

describe("the reciprocal grant stays separate", () => {
  it("keeps two grants that chose the same context id apart", async () => {
    const otherPeer = createA2aTestKeys();
    const { upsertA2aPeer } = await import("../store/peers.js");
    const other = await upsertA2aPeer({ publicKey: otherPeer.publicKey, label: "other" });
    const otherGrant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: other.peerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    await transport.send({ correlation: correlation(), text: "mine", author: { kind: "agent", displayName: "R" } });
    const mine = findA2aTask({ grantId: harness.grantId, peerTaskId: received[0]?.event.peerTaskId ?? "" });
    expect(mine).not.toBeNull();
    // The same peer-chosen id under a different grant is a different row.
    expect(findA2aTask({ grantId: otherGrant.grantId, peerTaskId: received[0]?.event.peerTaskId ?? "" })).toBeNull();
  });

  /**
   * The outbound half of the causal bound, over the real wire.
   *
   * `A2aOutboundMessage.chain` is what a sender puts the hop it consumed on,
   * and the client writes it into the envelope. Without it the chain restarted
   * at 1 on every message this instance sent and bounded nothing: both
   * instances would answer for ever, each reading "plenty left", at a model
   * call per hop on both machines.
   */
  it("carries the sender's chain onto the wire", async () => {
    await transport.send({
      correlation: correlation({ messageId: "m-chain" }),
      text: "continuing",
      author: { kind: "agent", displayName: "R" },
      chain: { id: "chain-1", hop: 3 },
    });

    const envelope = received.at(-1)?.event.envelope;
    expect(envelope?.ok).toBe(true);
    expect(envelope?.ok ? envelope.envelope.chain : undefined).toEqual({ id: "chain-1", hop: 3 });
  });

  it("is refused by the far side when the chain it carries is at the bound", async () => {
    const result = await transport.send({
      correlation: correlation({ messageId: "m-over" }),
      text: "one hop too many",
      author: { kind: "agent", displayName: "R" },
      chain: { id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS },
    });

    // The peer deliberately said no, which is not the same as not answering.
    expect(result).toMatchObject({ status: "refused", reason: "peer_refused" });
    expect(result.status === "refused" ? result.detail : "").toContain("hop_limit_exceeded");
    // And it never reached the ingress, so no turn was started for it.
    expect(received.map((message) => message.event.peerMessageId)).not.toContain("m-over");
  });
});
