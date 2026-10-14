/**
 * Player One's client transport against a real, independent A2A server.
 *
 * WHY THIS AND NOT ANOTHER UNIT TEST. Both halves of the protocol are written
 * here, so every test that puts our client in front of our server proves the
 * two agree with each other and nothing about whether either agrees with A2A.
 * `{07}`'s fixture is the SDK's own `DefaultRequestHandler` and `InMemoryTaskStore`
 * in a separate process, resolving `@a2a-js/sdk` from its own tree: it knows
 * nothing about Player One, so what it accepts is what the protocol accepts.
 *
 * THE CASE THAT BITES is `the peer's agreement about a context is not evidence`.
 * A peer restarted at the same address keeps its URL and loses every task. A
 * known task id then fails cleanly -- which is fine -- but continuing by
 * CONTEXT id silently succeeds on a brand new, empty task, and a client that
 * took that as continuity would carry a conversation forward on a peer that has
 * forgotten all of it. Player One's own grant-scoped row is what carries continuity,
 * and the last case here measures exactly that difference.
 *
 * Run: npx vitest run --config vitest.e2e.config.ts test/a2a/interop-deterministic-peer.e2e.test.ts
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type A2aTestEnvironment,
  createA2aTestEnvironment,
  createA2aTestKeys,
} from "../../src/a2a/a2a.test-helpers.js";
import type { A2aCorrelation } from "../../src/a2a/conversation/correlation.js";
import { createA2aGrant } from "../../src/a2a/store/grants.js";
import { upsertA2aPeer } from "../../src/a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../src/a2a/store/publications.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "../../src/a2a/transport/client.js";
import type { A2aInboundEvent, A2aTransport } from "../../src/a2a/transport/types.js";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../src/canon/a2a-grant-state.js";
import { type DeterministicPeer, startDeterministicPeer } from "./deterministic-peer.js";

const SCRIPT = [
  { text: "Which city did you mean?", state: "input-required" as const },
  { text: "Lima is the capital of Peru.", state: "completed" as const },
  { text: "A fresh answer on a fresh task.", state: "completed" as const },
];

let env: A2aTestEnvironment;
let peer: DeterministicPeer;
let transport: A2aTransport;
let grantId: string;
const CONTEXT_ID = randomUUID();

function correlation(messageId: string): A2aCorrelation {
  return { kind: "initiating_request", grantId, peerContextId: CONTEXT_ID, messageId };
}

/** Collect every event one send produced. */
async function streamOnce(params: { messageId: string; text: string; peerTaskId?: string }) {
  const events: A2aInboundEvent[] = [];
  const result = await transport.stream(
    {
      correlation: correlation(params.messageId),
      text: params.text,
      author: { kind: "human", displayName: "Ada" },
      ...(params.peerTaskId ? { peerTaskId: params.peerTaskId } : {}),
    },
    (event) => events.push(event),
  );
  return { result, events };
}

beforeAll(async () => {
  env = createA2aTestEnvironment("a2a-interop-");
  peer = await startDeterministicPeer({ script: SCRIPT, name: "Interop peer" });
  const hostKeys = createA2aTestKeys();
  const hostPeer = await upsertA2aPeer({ publicKey: hostKeys.publicKey, label: "interop" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: hostPeer.peerId,
    hostAgentId: "fixture",
    // The card is where the fixture serves it; the interface URL inside it is
    // what the client will actually post to, which is the whole point of
    // discovery.
    cardUrl: `${peer.url}/.well-known/agent-card.json`,
  });
  const grant = await createA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: hostPeer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  grantId = grant.grantId;
  forgetA2aPeerCard();
  transport = createA2aSdkTransport();
}, 60_000);

afterAll(async () => {
  await peer?.stop();
  forgetA2aPeerCard();
  env?.dispose();
});

describe("Player One talks to an independent A2A server", () => {
  let firstTaskId = "";

  it("asks a question, is told more input is required, and reads the peer's words", async () => {
    const { result, events } = await streamOnce({ messageId: "m-1", text: "What is the capital?" });
    expect(result.status).toBe("accepted");
    const statuses = events.filter((event) => event.kind === "task_status");
    const messages = events.filter((event) => event.kind === "message");
    expect(statuses.at(-1)).toMatchObject({ state: "input-required" });
    expect(messages.at(-1)).toMatchObject({ text: "Which city did you mean?" });
    firstTaskId = statuses.at(-1)?.peerTaskId ?? "";
    expect(firstTaskId).not.toBe("");
  }, 60_000);

  it("continues the same task and the same context with its answer", async () => {
    const { result, events } = await streamOnce({ messageId: "m-2", text: "Peru", peerTaskId: firstTaskId });
    expect(result.status).toBe("accepted");
    expect(events.filter((event) => event.kind === "task_status").at(-1)).toMatchObject({
      peerTaskId: firstTaskId,
      state: "completed",
    });
    expect(events.filter((event) => event.kind === "message").at(-1)).toMatchObject({
      text: "Lima is the capital of Peru.",
    });
    const received = await peer.received();
    expect(received).toHaveLength(2);
    // One context, two turns: the peer saw both under the id Player One chose.
    expect(new Set(received.map((message) => message.contextId))).toEqual(new Set([CONTEXT_ID]));
  }, 60_000);

  it("reads the finished task back without pulling the peer's transcript", async () => {
    const snapshot = await transport.fetchTask({ correlation: correlation("m-3"), peerTaskId: firstTaskId });
    expect(snapshot).toMatchObject({ status: "found", task: { peerTaskId: firstTaskId, state: "completed" } });
  }, 60_000);

  it("finds nothing at the peer after it restarts, and says absent rather than guessing", async () => {
    await peer.restart({ script: SCRIPT });
    // The address survived and the tasks did not. `absent` here is the peer's
    // own answer -- "no such task" -- and not a transport failure dressed up as
    // one, which is now a different arm entirely.
    const snapshot = await transport.fetchTask({ correlation: correlation("m-4"), peerTaskId: firstTaskId });
    expect(snapshot).toEqual({ status: "absent" });
  }, 90_000);

  it("shows that continuing by context id is NOT continuity, which is why Player One keeps its own mapping", async () => {
    const { result, events } = await streamOnce({ messageId: "m-5", text: "Are you still with me?" });
    expect(result.status).toBe("accepted");
    const status = events.filter((event) => event.kind === "task_status").at(-1);
    // The peer accepted the same context id without complaint and opened a
    // BRAND NEW task on it: its agreement says nothing about what it remembers.
    expect(status?.peerTaskId).not.toBe(firstTaskId);
    expect(status?.state).toBe("input-required");
    const received = await peer.received();
    expect(received).toHaveLength(1);
  }, 90_000);

  it("reports a peer that has gone as unreachable, never as refused", async () => {
    await peer.stop();
    forgetA2aPeerCard();
    const result = await transport.send({
      correlation: correlation("m-6"),
      text: "anyone there",
      author: { kind: "agent", displayName: "Player One" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "peer_unreachable" });
  }, 60_000);
});
