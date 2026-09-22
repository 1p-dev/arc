/**
 * The host agent's answer comes back on the exchange that asked for it, over a
 * real socket.
 *
 * THE CASE THAT BITES is `the reply reaches the client as a message it can hand
 * to its ingress`. The stream is built from three pieces that are each tested
 * alone -- the row reader, the frame builder, the client's frame mapper -- and
 * any two of them can agree while the third reads a different shape. A peer
 * that received a status frame and no message would leave the importer's chat
 * empty for ever, and every unit test would still be green.
 *
 * The watcher is scripted here rather than driven from a transcript: this file
 * is about what crosses the wire. What the agent actually said, and when a turn
 * has settled, is `conversation/reply-source.ts` and the paired e2e.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_TEST_HOST_AGENT, startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { type A2aTestKeys } from "../a2a.test-helpers.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import { registerA2aConversationObserver, type A2aTaskStateUpdate } from "../conversation/native-state.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { configureA2aProtocolRoute } from "../http/protocol-route.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./client.js";
import type { A2aInboundEvent, A2aTransport } from "./types.js";

let harness: A2aRouteHarness;
let transport: A2aTransport;
let clientKeys: A2aTestKeys;
let outgoingGrantId: string;

const PEER_CONTEXT = "ctx-reply-stream";
const LOCAL_SESSION = `agent:${A2A_TEST_HOST_AGENT}:a2a:hosted`;

/** A scripted watcher: what the hosting chat is pretending to have said. */
function watcherOf(outputs: readonly A2aConversationOutput[]) {
  return async function* watch(): AsyncGenerator<A2aConversationOutput, void, undefined> {
    for (const output of outputs) {
      yield output;
    }
  };
}

async function configureWith(outputs: readonly A2aConversationOutput[]): Promise<void> {
  configureA2aProtocolRoute({
    // A REAL row, through the store primitive: the reply advances the
    // conversation's durable chain, and a fabricated object would leave that
    // advance with nothing to update -- which refuses, correctly, and would
    // have made this whole file pass for the wrong reason.
    admitContext: async ({ call, peerContextId }) =>
      await openA2aContext({
        grantId: call.grantId,
        role: "server",
        peerContextId,
        localSessionKey: LOCAL_SESSION,
        localAgentId: call.localAgentId,
        returnRoute: { delivery: { deliver: false } },
      }),
    receiveMessage: async (message): Promise<A2aIngressOutcome> => ({
      state: { status: "delivered", deliveryId: "d-1" },
      correlation: {
        kind: "return_input",
        grantId: message.grantId,
        peerContextId: message.event.peerContextId,
        messageId: message.event.peerMessageId,
      },
      correlationKey: "k-1",
      contextKey: `${message.grantId}:${message.event.peerContextId}`,
      author: { kind: "agent", displayName: "peer" },
    }),
    watchReplies: watcherOf(outputs),
    markLeaf: () => "entry-mark",
  });
}

async function streamAndCollect(text: string): Promise<A2aInboundEvent[]> {
  const events: A2aInboundEvent[] = [];
  const result = await transport.stream(
    {
      correlation: {
        kind: "initiating_request",
        grantId: outgoingGrantId,
        peerContextId: PEER_CONTEXT,
        messageId: `m-${events.length}-${text.length}`,
      },
      text,
      author: { kind: "human", displayName: "Ada" },
    },
    (event) => events.push(event),
  );
  expect(result.status, JSON.stringify(result)).toBe("accepted");
  return events;
}

beforeEach(async () => {
  harness = await startA2aRouteHarness();
  clientKeys = harness.peerKeys;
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

describe("the answer returns on the exchange that asked", () => {
  it("delivers the agent's words to the client as a message event", async () => {
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-7", parts: [{ kind: "text", text: "Lima is the capital of Peru." }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);

    const events = await streamAndCollect("what is the capital of Peru");

    const messages = events.filter((event) => event.kind === "message");
    expect(messages).toHaveLength(1);
    const reply = messages[0];
    expect(reply?.kind === "message" ? reply.text : undefined).toBe("Lima is the capital of Peru.");
    // The transcript entry id IS the message id, which is what makes a
    // redelivered frame the same message rather than a second one.
    expect(reply?.kind === "message" ? reply.peerMessageId : undefined).toBe("entry-7");
    expect(reply?.kind === "message" ? reply.peerContextId : undefined).toBe(PEER_CONTEXT);
    // And it is attributed: an unreadable envelope would degrade to an honest
    // remote agent, so the envelope being READ here is the assertion.
    const envelope = reply?.kind === "message" ? reply.envelope : undefined;
    expect(envelope?.ok).toBe(true);
    expect(envelope?.ok ? envelope.envelope.author : undefined).toMatchObject({ kind: "agent" });
    expect(envelope?.ok ? envelope.envelope.chain?.hop : undefined).toBeGreaterThan(0);
  });

  /**
   * ONE HOP PER TURN, NOT PER ROW.
   *
   * A local teammate send takes exactly one hop (`nextWakeChain`), and a
   * host's answer to a peer is one causal step whether the agent wrote it in
   * one assistant row or five. Advancing per projected ROW made an ordinary
   * turn cost five, so a bound meant as a loop guard measured conversation
   * length -- and a hosted conversation, which has no local human to reset the
   * chain, ran out of it for good.
   */
  it("spends one hop for a turn that answered in three rows", async () => {
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-a", parts: [{ kind: "text", text: "first" }] } },
      { kind: "reply", reply: { entryId: "entry-b", parts: [{ kind: "text", text: "second" }] } },
      { kind: "reply", reply: { entryId: "entry-c", parts: [{ kind: "text", text: "third" }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);

    const events = await streamAndCollect("say it in three parts");

    const chains = events
      .filter((event) => event.kind === "message")
      .map((event) => (event.kind === "message" && event.envelope.ok ? event.envelope.envelope.chain : undefined));
    expect(chains).toHaveLength(3);
    for (const chain of chains) {
      expect(chain?.hop).toBe(1);
      expect(chain?.id).toBe(chains[0]?.id);
    }
  });

  it("reports the task completed only when the turn has settled", async () => {
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-8", parts: [{ kind: "text", text: "done" }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);

    const events = await streamAndCollect("finish this");

    const states = events.filter((event) => event.kind === "task_status").map((event) => event.state);
    expect(states.at(-1)).toBe("completed");
  });

  /**
   * A TASK THAT COMPLETES HAVING SENT NOTHING MUST NOT BE INVISIBLE.
   *
   * It is a legitimate outcome -- an agent may end a turn with a tool call and
   * no text -- so it is a count and not an error. It is also exactly what a
   * broken projection looked like for a day: every task settled `completed`,
   * the peer's client saw a clean terminal frame, and the only tell was a hop
   * chain that had not advanced.
   */
  it("reports how many messages a completed task actually sent", async () => {
    const updates: A2aTaskStateUpdate[] = [];
    const stop = registerA2aConversationObserver({
      id: "reply-stream-count-test",
      onTaskState: (update) => {
        updates.push(update);
      },
    });
    try {
      await configureWith([{ kind: "settled", reason: "turn_settled", rowsRead: 4, projected: 0 }]);
      const silent = await streamAndCollect("end without speaking");
      expect(silent.filter((event) => event.kind === "message")).toHaveLength(0);
      expect(
        silent
          .filter((event) => event.kind === "task_status")
          .map((event) => event.state)
          .at(-1),
      ).toBe("completed");
      expect(updates.at(-1)?.projectedMessages, "a silent completed task said nothing about itself").toBe(0);

      // The control, because a counter stuck at zero would pass the case above.
      await configureWith([
        { kind: "reply", reply: { entryId: "entry-said", parts: [{ kind: "text", text: "here it is" }] } },
        { kind: "settled", reason: "turn_settled", rowsRead: 5, projected: 1 },
      ]);
      await streamAndCollect("and now answer");
      expect(updates.at(-1)?.projectedMessages).toBe(1);
    } finally {
      stop();
    }
  });

  it("leaves the task un-terminal when the wait ran out, rather than claiming it finished", async () => {
    // The inversion of the case above, and the one that matters: a stream that
    // ended because we stopped listening must not tell a peer the work is done.
    await configureWith([{ kind: "settled", reason: "deadline", detail: "no settled turn" }]);

    const events = await streamAndCollect("take your time");

    const states = events.filter((event) => event.kind === "task_status").map((event) => event.state);
    expect(states).not.toContain("completed");
    expect(events.filter((event) => event.kind === "message")).toHaveLength(0);
  });

  it("says the task failed when the conversation's chat has gone", async () => {
    await configureWith([{ kind: "settled", reason: "unreadable", detail: "no session entry" }]);

    const events = await streamAndCollect("anyone there");

    expect(events.filter((event) => event.kind === "task_status").map((event) => event.state)).toContain("failed");
  });
});
