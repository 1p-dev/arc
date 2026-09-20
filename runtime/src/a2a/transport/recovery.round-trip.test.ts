/**
 * A stream that was lost, and a turn the person stopped, over a real socket.
 *
 * THE CASE THAT BITES is `a resubscribe hands back the answer a lost stream
 * never delivered`. The hosting side used to answer a resubscribe with the
 * task's state and return, so a peer whose connection dropped could learn its
 * task was `completed` and never learn what the agent had said -- with the
 * reply sitting finished in the host's transcript the whole time. Every unit
 * test was green for it, because the two halves that had to meet were a handler
 * that yielded one frame and a client that had no method to ask.
 *
 * ITS INVERSIONS ARE BESIDE IT. A resubscribe must not spend a causal hop (the
 * answer is the same causal step arriving by a second route, and charging again
 * would let a flaky network shorten a conversation's life), and it must ask for
 * the conversation's tail rather than a mark it does not have.
 *
 * The watcher is scripted, as in `reply-stream.round-trip.test.ts` and for the
 * same reason: this file is about what crosses the wire. That the reply source
 * genuinely reads a transcript the runtime wrote is `reply-source.test.ts` and
 * the paired e2e.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { type A2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_TEST_HOST_AGENT, startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { configureA2aProtocolRoute } from "../http/protocol-route.js";
import { createA2aGrant } from "../store/grants.js";
import { getA2aContext, openA2aContext } from "../store/contexts.js";
import { touchA2aTask } from "../store/tasks.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./client.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import type { A2aInboundEvent, A2aTransport } from "./types.js";

let harness: A2aRouteHarness;
let transport: A2aTransport;
let clientKeys: A2aTestKeys;
let outgoingGrantId: string;
/** Every `sinceEntryId` the scripted watcher was asked for, in order. */
let marksAsked: Array<string | undefined>;
/** Every session key the host was asked to stop a turn in. */
let stopped: string[];

const PEER_CONTEXT = "ctx-recovery";
const LOCAL_SESSION = `agent:${A2A_TEST_HOST_AGENT}:a2a:hosted`;

function watcherOf(outputs: readonly A2aConversationOutput[]) {
  return async function* watch(params: { sinceEntryId?: string }): AsyncGenerator<A2aConversationOutput, void, undefined> {
    marksAsked.push(params.sinceEntryId);
    for (const output of outputs) {
      yield output;
    }
  };
}

async function configureWith(outputs: readonly A2aConversationOutput[]): Promise<void> {
  configureA2aProtocolRoute({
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
    stopLocalTurn: (sessionKey: string): boolean => {
      stopped.push(sessionKey);
      return true;
    },
  });
}

const correlationFor = (messageId: string) => ({
  kind: "initiating_request" as const,
  grantId: outgoingGrantId,
  peerContextId: PEER_CONTEXT,
  messageId,
});

async function streamAndCollect(text: string, messageId: string): Promise<{ events: A2aInboundEvent[]; taskId?: string }> {
  const events: A2aInboundEvent[] = [];
  const result = await transport.stream(
    { correlation: correlationFor(messageId), text, author: { kind: "human", displayName: "Ada" } },
    (event) => events.push(event),
  );
  expect(result.status, JSON.stringify(result)).toBe("accepted");
  return { events, ...(result.status === "accepted" && result.peerTaskId ? { taskId: result.peerTaskId } : {}) };
}

/** The host's own conversation row, which is where the durable chain lives. */
function hostedContextKey(): string {
  return `${harness.grantId}:${PEER_CONTEXT}`;
}

beforeEach(async () => {
  marksAsked = [];
  stopped = [];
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

describe("re-attaching to a task whose stream was lost", () => {
  it("hands back the answer the lost stream never delivered", async () => {
    // The exchange the person saw: the host ran past its deadline, so the
    // stream ended with nothing terminal and nothing said.
    await configureWith([{ kind: "settled", reason: "deadline", detail: "no settled turn" }]);
    const first = await streamAndCollect("take your time", "m-lost");
    expect(first.events.filter((event) => event.kind === "message")).toHaveLength(0);
    const taskId = first.taskId;
    expect(taskId, "the host named no task, so there is nothing to re-attach to").toBeTruthy();

    // The agent finished while nobody was listening.
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-late", parts: [{ kind: "text", text: "Lima, eventually." }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);

    const events: A2aInboundEvent[] = [];
    const resumed = await transport.resubscribe(
      { correlation: correlationFor("m-lost"), peerTaskId: taskId ?? "" },
      (event) => events.push(event),
    );

    expect(resumed.status, JSON.stringify(resumed)).toBe("accepted");
    const messages = events.filter((event) => event.kind === "message");
    expect(messages, "the resubscribe answered with a state and no answer").toHaveLength(1);
    expect(messages[0]?.kind === "message" ? messages[0].text : undefined).toBe("Lima, eventually.");
    // The entry id IS the message id, which is what makes this exactly-once on
    // the importer: the same row arriving under a second task id is one message.
    expect(messages[0]?.kind === "message" ? messages[0].peerMessageId : undefined).toBe("entry-late");
    expect(events.filter((event) => event.kind === "task_status").map((event) => event.state)).toContain("completed");
  });

  it("asks for the conversation's tail, because a reconnect carries no mark", async () => {
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("mark me", "m-mark");
    // The live stream asks from the mark taken when the message was admitted.
    expect(marksAsked).toEqual(["entry-mark"]);

    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await transport.resubscribe({ correlation: correlationFor("m-mark"), peerTaskId: first.taskId ?? "" }, () => {});

    expect(marksAsked, "a reconnect invented a mark it could not have").toEqual(["entry-mark", undefined]);
  });

  it("spends no hop, because the same answer arriving twice is one causal step", async () => {
    // THE TASK MUST STAY UNFINISHED, or this case tests nothing. A finished
    // task returns before `reattachChain` is reached (K7), so a version of
    // this written against a completed task passed even with the chain
    // advancing -- which the mutation battery caught by NOT going red. A
    // deadline leaves the task working, which is also the real shape of a
    // reconnect: you reconnect to work that has not finished.
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-one", parts: [{ kind: "text", text: "first" }] } },
      { kind: "settled", reason: "deadline" },
    ]);
    const first = await streamAndCollect("say something", "m-hop");
    const afterStream = getA2aContext(hostedContextKey())?.chain;
    expect(afterStream?.hop, "the live stream did not spend its one hop for the turn").toBe(1);

    await transport.resubscribe({ correlation: correlationFor("m-hop"), peerTaskId: first.taskId ?? "" }, () => {});

    const afterResubscribe = getA2aContext(hostedContextKey())?.chain;
    expect(afterResubscribe?.hop, "a reconnect charged the conversation a second hop").toBe(1);
    expect(afterResubscribe?.id).toBe(afterStream?.id);
  });

  it("reads nothing back for a task that has already finished", async () => {
    // A finished task is answered by the state frame and nothing more. Without
    // this the watch found no turn in flight, waited out the thirty-second
    // start grace and settled the task `completed` -- over a `canceled` state
    // that `cancelTask` had deliberately left alone. Found by the independent
    // review (K7).
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-done", parts: [{ kind: "text", text: "all done" }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);
    const first = await streamAndCollect("finish it", "m-finished");
    marksAsked = [];

    const events: A2aInboundEvent[] = [];
    await transport.resubscribe(
      { correlation: correlationFor("m-finished"), peerTaskId: first.taskId ?? "" },
      (event) => events.push(event),
    );

    expect(marksAsked, "a finished task replayed its conversation's tail").toEqual([]);
    expect(events.filter((event) => event.kind === "message"), "a finished task said it all again").toHaveLength(0);
  });

  it("refuses a task id this grant has no row for, exactly as a task read does", async () => {
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await streamAndCollect("open it", "m-scope");

    const resumed = await transport.resubscribe(
      { correlation: correlationFor("m-scope"), peerTaskId: "a-task-nobody-has" },
      () => {},
    );

    // Whatever shape the refusal takes once the SSE headers are out, it is
    // never an accepted stream, and the reply path is never reached: the task
    // read refuses before the conversation is touched.
    expect(resumed.status, JSON.stringify(resumed)).not.toBe("accepted");
    expect(marksAsked, "a refused resubscribe still read the conversation").toHaveLength(1);
  });
});

describe("a task that is not a hosted conversation's", () => {
  /**
   * THE ONE THAT BITES, and it was a real hole rather than a hypothetical.
   *
   * A task row is not necessarily hosted. The importer writes one for its OWN
   * client-role conversation under the IMPORT grant, with the host's chosen
   * task id and the OPERATOR's chat as the session key -- and
   * `authorizeReturnToOurImport` is the arm that hands a host calling back that
   * same grant. Without a role check, a host could name that task id and both
   * abort the run in the operator's chat and stream that chat's tail back
   * through the projection. Found by the independent review of chunk C part 1
   * (K2); latent only because nothing threads a context id to the return arm
   * yet, which is precisely what part 2 does.
   */
  it("stops no turn and streams no tail for a conversation this instance owns as CLIENT", async () => {
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    const ours = await openA2aContext({
      grantId: harness.grantId,
      role: "client",
      peerContextId: "ctx-ours",
      localSessionKey: "agent:general:main",
      localAgentId: A2A_TEST_HOST_AGENT,
      returnRoute: { delivery: { deliver: false } },
    });
    await touchA2aTask({
      contextKey: ours.contextKey,
      grantId: harness.grantId,
      peerTaskId: "task-ours",
      initialState: "working",
      now: Date.now,
    });
    stopped = [];
    marksAsked = [];

    await transport.cancel({ correlation: correlationFor("m-ours"), peerTaskId: "task-ours" });
    await transport.resubscribe({ correlation: correlationFor("m-ours"), peerTaskId: "task-ours" }, () => {});

    expect(stopped, "a peer stopped a turn in the operator's own chat").toEqual([]);
    expect(marksAsked, "a peer read the tail of the operator's own chat").toEqual([]);
  });

  it("still serves a hosted conversation's own task, which is the control", async () => {
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("a real one", "m-control");
    stopped = [];

    await transport.cancel({ correlation: correlationFor("m-control"), peerTaskId: first.taskId ?? "" });

    expect(stopped, "the guard refused a hosted task as well").toEqual([LOCAL_SESSION]);
  });
});

describe("a person stopping a turn that runs on the other instance", () => {
  it("reaches the host, and the host stops the run", async () => {
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("something long", "m-cancel");

    const outcome = await transport.cancel({
      correlation: correlationFor("m-cancel"),
      peerTaskId: first.taskId ?? "",
    });

    // A REQUEST, NEVER A TERMINAL SUCCESS: the host's state column still says
    // what the task is doing, and only a terminal state settles it.
    expect(outcome.status).toBe("requested");
    expect(stopped, "the cancel was recorded and the turn kept running").toEqual([LOCAL_SESSION]);
  });

  it("stops nothing when the task id is not this grant's", async () => {
    // The inversion: a cancel must not be a way to stop somebody else's work,
    // and an id with no row of ours is refused before anything is touched.
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    await streamAndCollect("open it", "m-cancel-scope");
    stopped = [];

    const outcome = await transport.cancel({
      correlation: correlationFor("m-cancel-scope"),
      peerTaskId: "a-task-nobody-has",
    });

    expect(outcome.status).toBe("refused");
    expect(stopped).toEqual([]);
  });
});
