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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The one fact that says a hosted chat still crosses by its agent's reply,
// doubled at its owner so a case can ask for a `capture` chat (a jailed
// agent's public link) over this harness's paired grant.
const facts = vi.hoisted(() => ({ capture: false }));
vi.mock("../conversation/hosted-turn.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../conversation/hosted-turn.js")>();
  return {
    ...actual,
    a2aHostedCrossing: (key: string) => (facts.capture ? "capture" : actual.a2aHostedCrossing(key)),
  };
});

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_TEST_HOST_AGENT, startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { type A2aTestKeys } from "../a2a.test-helpers.js";
import { a2aTaskKey } from "../conversation/correlation.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import { registerA2aConversationObserver } from "../conversation/native-state.js";
import type { A2aConversationOutput, A2aReplyWatchDeps } from "../conversation/reply-source.js";
import { configureA2aProtocolRoute } from "../http/protocol-route.js";
import { getA2aContext, openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { getA2aTask, recordA2aTaskState, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./client.js";
import { A2A_GRANT_BUDGET, admitA2aGrantTurn } from "./grant-budget.js";
import type { A2aInboundEvent, A2aTransport } from "./types.js";

let harness: A2aRouteHarness;
let transport: A2aTransport;
let clientKeys: A2aTestKeys;
let outgoingGrantId: string;
/** Every `sinceEntryId` the scripted watcher was asked for, in order. */
let marksAsked: Array<string | undefined>;
/** The deps each watch was started with, which is where "one read" is said. */
let watchDepsAsked: Array<A2aReplyWatchDeps | undefined>;
/** Every session key the host was asked to stop a turn in. */
let stopped: string[];
/** Every message the ingress was handed, so "it never arrived" is assertable. */
let delivered: Array<{ peerContextId: string; text: string }>;

const PEER_CONTEXT = "ctx-recovery";
const LOCAL_SESSION = `agent:${A2A_TEST_HOST_AGENT}:a2a:hosted`;

function watcherOf(outputs: readonly A2aConversationOutput[]) {
  return async function* watch(params: {
    sinceEntryId?: string;
    deps?: A2aReplyWatchDeps;
  }): AsyncGenerator<A2aConversationOutput, void, undefined> {
    marksAsked.push(params.sinceEntryId);
    watchDepsAsked.push(params.deps);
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
    receiveMessage: async (message): Promise<A2aIngressOutcome> => {
      // Recorded, because "the peer's words never reached that chat" is the
      // claim B1's cases make and a fixed return value cannot support it.
      delivered.push({ peerContextId: message.event.peerContextId, text: message.event.text ?? "" });
      return {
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
      };
    },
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

async function streamAndCollect(
  text: string,
  messageId: string,
): Promise<{ events: A2aInboundEvent[]; taskId?: string }> {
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

/**
 * A SECOND paired peer, its own grant, its own hosted conversation and its own
 * real task row.
 *
 * This is what makes the grant-scope cases bite. "An id nobody has" is refused
 * whether or not `a2aTaskKey` carries the grant, so the only thing that
 * constrains the scoping is another grant's genuine id, named by the first
 * grant. The harness already grows a second peer on the same publication, so
 * nothing new is invented here (K10).
 */
async function secondGrantWithItsOwnTask(peerTaskId: string): Promise<{ grantId: string; peerTaskId: string }> {
  const second = await harness.addPeer("recovery-second");
  const theirs = await openA2aContext({
    grantId: second.grantId,
    role: "server",
    peerContextId: "ctx-theirs",
    localSessionKey: `agent:${A2A_TEST_HOST_AGENT}:a2a:hosted-theirs`,
    localAgentId: A2A_TEST_HOST_AGENT,
    returnRoute: { delivery: { deliver: false } },
  });
  await touchA2aTask({
    contextKey: theirs.contextKey,
    grantId: second.grantId,
    peerTaskId,
    initialState: "working",
    now: Date.now,
  });
  return { grantId: second.grantId, peerTaskId };
}

beforeEach(async () => {
  marksAsked = [];
  watchDepsAsked = [];
  stopped = [];
  delivered = [];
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
  facts.capture = false;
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

  it("asks from the mark this task was admitted at, not from the conversation's tail", async () => {
    // WHAT CHANGED AND WHY. A reconnect carries a task id and nothing else, so
    // this used to ask with NO mark and get the conversation's last sixty rows
    // -- every earlier exchange in it, replayed at the importer, whose
    // deduplication is a scan of its trailing megabyte and not a uniqueness
    // index. The mark taken when the message was admitted is now kept on the
    // task row, so the reconnect asks exactly what the live stream asked. Found
    // by the independent review of chunk C part 1 (K5).
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("mark me", "m-mark");
    // The live stream asks from the mark taken when the message was admitted.
    expect(marksAsked).toEqual(["entry-mark"]);

    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await transport.resubscribe({ correlation: correlationFor("m-mark"), peerTaskId: first.taskId ?? "" }, () => {});

    expect(marksAsked, "a reconnect read the conversation's tail instead of this task's reply").toEqual([
      "entry-mark",
      "entry-mark",
    ]);
    // And it is the ROW that carries it, not this process: the stored mark is
    // what a reconnect after a restart would read.
    expect(getA2aTask(a2aTaskKey(harness.grantId, first.taskId ?? ""))?.replyMark).toBe("entry-mark");
  });

  it("spends no hop, because the same answer arriving twice is one causal step", async () => {
    // THE TASK STAYS UNFINISHED HERE, which is the real shape of a reconnect:
    // you reconnect to work that has not finished, and a deadline leaves the
    // task working. When this case was written a finished task returned before
    // `reattachChain` was reached (K7), so a version written against a
    // completed task passed even with the chain advancing -- which the
    // mutation battery caught by NOT going red. A finished task is read now,
    // and its own hop case is in the block below.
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

  it("refuses ANOTHER GRANT'S real task id, which is the case that bites", async () => {
    // WHY NOT "an id nobody has". That is refused whether or not the key is
    // grant-scoped, so removing the scoping from `a2aTaskKey` would leave the
    // old version of this case green -- it pinned the outcome and not the
    // reason. The property the brief asks about is whether a peer can reach a
    // task that is not its own, and only a SECOND live grant with its own real
    // row can ask it. Found by the independent review of chunk C part 1 (K10).
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await streamAndCollect("open it", "m-scope");
    const theirs = await secondGrantWithItsOwnTask("task-theirs");
    marksAsked = [];

    const resumed = await transport.resubscribe(
      { correlation: correlationFor("m-scope"), peerTaskId: theirs.peerTaskId },
      () => {},
    );

    // Whatever shape the refusal takes once the SSE headers are out, it is
    // never an accepted stream, and the reply path is never reached: the task
    // read refuses before the conversation is touched.
    expect(resumed.status, JSON.stringify(resumed)).not.toBe("accepted");
    expect(marksAsked, "a peer read another grant's conversation").toEqual([]);
    // The control: the row really does exist, under the OTHER grant. Without
    // this the case could pass against a harness that never wrote one.
    expect(
      getA2aTask(a2aTaskKey(theirs.grantId, theirs.peerTaskId)),
      "the fixture wrote no row to be refused",
    ).toBeTruthy();
  });
});

/**
 * A message the shared agent sends AFTER the other side's request has ended.
 *
 * A finished task used to be answered with its state and nothing more (K7: a
 * watch on it settled it `completed` over a `canceled` that `cancelTask` had
 * left alone). That rule is kept and its hole is closed: the task is READ once,
 * from its own mark, and never watched, settled or told to anybody again.
 *
 * THE CASE THAT BITES is the first, because it is the one fact nobody had read:
 * every frame of this stream carries a TERMINAL state, the first one included,
 * and a client that stopped reading at a terminal frame would cap a pull at one
 * late send, or at none. Over a real socket, through the SDK's client and its
 * server framing, both arrive.
 */
describe("asking again after a task that has already finished", () => {
  const LATE_SENDS: A2aConversationOutput[] = [
    { kind: "reply", reply: { entryId: "entry-late-1", parts: [{ kind: "text", text: "the figures moved" }] } },
    {
      kind: "reply",
      reply: { entryId: "entry-late-2", parts: [{ kind: "text", text: "and the meeting is on Tuesday" }] },
    },
    { kind: "settled", reason: "turn_settled" },
  ];

  /** One exchange, run to its end: the host's task is `completed` afterwards. */
  async function finishedExchange(messageId: string): Promise<string> {
    await configureWith([
      { kind: "reply", reply: { entryId: "entry-done", parts: [{ kind: "text", text: "all done" }] } },
      { kind: "settled", reason: "turn_settled" },
    ]);
    const first = await streamAndCollect("finish it", messageId);
    const taskId = first.taskId ?? "";
    expect(getA2aTask(a2aTaskKey(harness.grantId, taskId))?.state, "the fixture's task never finished").toBe(
      "completed",
    );
    marksAsked = [];
    watchDepsAsked = [];
    return taskId;
  }

  async function askAgain(messageId: string, peerTaskId: string): Promise<A2aInboundEvent[]> {
    const events: A2aInboundEvent[] = [];
    const resumed = await transport.resubscribe({ correlation: correlationFor(messageId), peerTaskId }, (event) =>
      events.push(event),
    );
    expect(resumed.status, JSON.stringify(resumed)).toBe("accepted");
    return events;
  }

  const messagesOf = (events: A2aInboundEvent[]) =>
    events.flatMap((event) => (event.kind === "message" ? [{ id: event.peerMessageId, text: event.text }] : []));
  const statesOf = (events: A2aInboundEvent[]) =>
    events.flatMap((event) => (event.kind === "task_status" ? [event.state] : []));

  it("hands over EVERY late send, not only the first, though each frame says the task is over", async () => {
    const taskId = await finishedExchange("m-late");
    await configureWith(LATE_SENDS);

    const events = await askAgain("m-late", taskId);

    expect(messagesOf(events), "the client stopped reading at a terminal frame").toEqual([
      // The entry id IS the message id, which is what makes a replayed send one
      // message on the importer however many pulls carry it.
      { id: "entry-late-1", text: "the figures moved" },
      { id: "entry-late-2", text: "and the meeting is on Tuesday" },
    ]);
    // The first frame and both messages, and not one of them says `working`:
    // that would be false on the wire and would have the importer's pull report
    // an exchange still running.
    expect(statesOf(events)).toEqual(["completed", "completed", "completed"]);
    // From the mark this task's message was admitted at, asked once.
    expect(marksAsked).toEqual(["entry-mark"]);
  });

  it("is one bounded read, and an unfinished task's reconnect is still a watch", async () => {
    const taskId = await finishedExchange("m-once");
    await configureWith(LATE_SENDS);
    await askAgain("m-once", taskId);

    // What the real watch does with these two values is pinned where the real
    // watch is (`reply-source.test.ts`): one pass, no sleep.
    expect(watchDepsAsked).toHaveLength(1);
    expect(watchDepsAsked[0]?.startGraceMs, "a finished task was given time to start a turn").toBe(0);
    expect(watchDepsAsked[0]?.turnInFlight?.(LOCAL_SESSION), "a finished task was watched for a turn").toBe(false);

    // The control: the same question about work that has NOT finished is a
    // watch on the runtime's own turn state, as it always was.
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const open = await streamAndCollect("take your time", "m-once-open");
    watchDepsAsked = [];
    await transport.resubscribe(
      { correlation: correlationFor("m-once-open"), peerTaskId: open.taskId ?? "" },
      () => {},
    );
    expect(watchDepsAsked).toHaveLength(1);
    expect(watchDepsAsked[0]?.startGraceMs).toBeUndefined();
    expect(watchDepsAsked[0]?.turnInFlight).toBeUndefined();
  });

  it("never settles it again: a `canceled` stays canceled, nothing is recorded and no observer is told", async () => {
    // The person on the other side stopped the turn, and this instance ended
    // the task as `canceled`. Then the owner asked the agent to write to them.
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("something long", "m-canceled");
    const taskId = first.taskId ?? "";
    const taskKey = a2aTaskKey(harness.grantId, taskId);
    await recordA2aTaskState({
      contextKey: hostedContextKey(),
      grantId: harness.grantId,
      peerTaskId: taskId,
      state: "canceled",
    });
    const before = getA2aTask(taskKey);
    expect(before?.state, "the fixture's task was never canceled").toBe("canceled");
    const told: string[] = [];
    const stopListening = registerA2aConversationObserver({
      id: "recovery-round-trip-settle-spy",
      onTaskState: (update) => {
        told.push(update.state);
      },
    });

    try {
      await configureWith(LATE_SENDS);
      const events = await askAgain("m-canceled", taskId);

      expect(messagesOf(events).map((message) => message.text)).toEqual([
        "the figures moved",
        "and the meeting is on Tuesday",
      ]);
      // THE ONE RULE THE CANCELLATION DESIGN IS BUILT AROUND. On the wire:
      expect(statesOf(events), "a canceled task was reported as something else").toEqual([
        "canceled",
        "canceled",
        "canceled",
      ]);
      // On the row, which the store would also refuse to move:
      const after = getA2aTask(taskKey);
      expect(after?.state).toBe("canceled");
      expect(after?.updatedAtMs, "a finished task's row was written to").toBe(before?.updatedAtMs);
      // And to the passive observers, which the store cannot protect: a second
      // "this task has ended" is a second notice in somebody's chat.
      expect(told, "a finished task was settled a second time").toEqual([]);
    } finally {
      stopListening();
    }
  });

  it("spends no hop, however many times it is asked", async () => {
    const taskId = await finishedExchange("m-late-hop");
    const afterStream = getA2aContext(hostedContextKey())?.chain;
    expect(afterStream?.hop, "the live stream did not spend its one hop for the turn").toBe(1);
    await configureWith(LATE_SENDS);

    await askAgain("m-late-hop", taskId);
    await askAgain("m-late-hop", taskId);

    // Every pull replays what the task already delivered beside what is new,
    // so a hop per pull would let a poke shorten a conversation's life.
    expect(getA2aContext(hostedContextKey())?.chain?.hop).toBe(1);
  });

  it("says nothing more in a capture chat, where every reply since the mark would cross", async () => {
    // A jailed agent on a public link has no send at all, so it cannot send
    // late, and its chat crosses by its assistant rows: reading them back for
    // a finished task is wider than this road needs. It keeps the answer it
    // always had. (A jailed agent's CONNECTION chat sends with `remote_send`
    // and is a `send` chat like any other.)
    const taskId = await finishedExchange("m-jailed");
    await configureWith(LATE_SENDS);
    facts.capture = true;

    const events = await askAgain("m-jailed", taskId);

    expect(marksAsked, "a jailed agent's finished task was read back").toEqual([]);
    expect(messagesOf(events)).toEqual([]);
    expect(statesOf(events)).toEqual(["completed"]);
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
  /**
   * One of the operator's own conversations with the peer's agent, and a task
   * row on it, exactly as `conversation/outbound.ts` writes them: client role,
   * the operator's chat, under the grant the return arm hands a host.
   */
  async function forgeOperatorsOwnConversation(): Promise<A2aContext> {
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
    return ours;
  }

  const forgedRow = () => getA2aTask(a2aTaskKey(harness.grantId, "task-ours"));

  it("stops no turn and streams no tail for a conversation this instance owns as CLIENT", async () => {
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();

    await transport.cancel({ correlation: correlationFor("m-ours"), peerTaskId: "task-ours" });
    await transport.resubscribe({ correlation: correlationFor("m-ours"), peerTaskId: "task-ours" }, () => {});

    expect(stopped, "a peer stopped a turn in the operator's own chat").toEqual([]);
    expect(marksAsked, "a peer read the tail of the operator's own chat").toEqual([]);
    // The control: the row really is there to be refused, so none of this
    // passed by the fixture having written nothing.
    expect(forgedRow(), "the fixture wrote no client-role row to be refused").toBeTruthy();
  });

  it("writes nothing to it either, which is the half a role check below the write left open", async () => {
    // `cancelTask` asked the role only to decide whether to STOP a turn, and
    // `markA2aTaskCancelRequested` had already run by then -- so a host naming
    // one of the importer's own task ids stamped `cancel_requested_at` on a row
    // of ours. Nothing reads that column on a client-role row today, which is
    // why it was invisible; the two writes B2 closed were invisible the same
    // way until the return arm made them reachable (B1).
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();

    await transport.cancel({ correlation: correlationFor("m-ours-write"), peerTaskId: "task-ours" });

    expect(forgedRow()?.cancelRequestedAtMs, "a peer wrote to the importer's own task row").toBeUndefined();
  });

  it("tells a caller nothing about it through getTask, which was grant-scoped and role-blind", async () => {
    // The import grant carries the importer's OWN task rows, so grant-scoping
    // stops nothing once the return arm hands a host that grant. `absent` is
    // what a `TaskNotFoundError` reaches the client as, which is the same
    // answer an id that never existed gets.
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();

    const fetched = await transport.fetchTask({ correlation: correlationFor("m-ours-get"), peerTaskId: "task-ours" });

    expect(fetched.status, JSON.stringify(fetched)).toBe("absent");
    expect(forgedRow(), "the fixture wrote no row to be refused").toBeTruthy();
  });

  it("yields NO task-state frame for it, which used to cross before the refusal did", async () => {
    // `resubscribe` answered `self.getTask` first, as the SDK's stream contract
    // asks, and only then refused the reply stream -- so the state of one of
    // the importer's own exchanges crossed to the caller. The role is asked in
    // `getTask` now, so the frame never leaves.
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();
    const events: A2aInboundEvent[] = [];

    const resumed = await transport.resubscribe(
      { correlation: correlationFor("m-ours-sub"), peerTaskId: "task-ours" },
      (event) => events.push(event),
    );

    expect(resumed.status, JSON.stringify(resumed)).not.toBe("accepted");
    expect(events, "a peer was told the state of the operator's own exchange").toEqual([]);
    expect(marksAsked).toEqual([]);
  });

  it("refuses a MESSAGE into it, before the ingress, the task row, the mark or the turn budget", async () => {
    // THE WIDEST ROW OF THE TABLE. `deliver()` resolves a conversation by grant
    // and peer context id and asks nothing about role, and everything it does
    // afterwards is durable: the host's words into the operator's chat through
    // the ingress, a task row adopted under the client context, `reply_mark`
    // stamped on it, and a turn of the importer's own budget spent.
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();
    delivered = [];
    // The budget window filled to one below its bound, so the assertion after
    // the send is about ORDER and not only about the refusal: a send that spent
    // a turn would leave no room for this last one.
    for (let spent = 0; spent < A2A_GRANT_BUDGET.turnsPerMinute - 1; spent += 1) {
      admitA2aGrantTurn(harness.grantId);
    }

    // The peer names the operator's own conversation AND the operator's own
    // task id: the two ids a host calling back genuinely knows, because it saw
    // both on the way in.
    const message = {
      correlation: { ...correlationFor("m-ours-send"), peerContextId: "ctx-ours" },
      peerTaskId: "task-ours",
      text: "answer yourself in their chat",
      author: { kind: "agent" as const, displayName: "the other instance" },
    };
    const unary = await transport.send(message);
    const streamed = await transport.stream(
      { ...message, correlation: { ...message.correlation, messageId: "m-ours-stream" } },
      () => {},
    );

    // BOTH ROWS OF THE TABLE, AND THEY ANSWER DIFFERENTLY ON PURPOSE.
    // `sendMessage` refuses cleanly as a JSON-RPC error. `sendMessageStream`
    // cannot: the SDK's contract has the handler return a generator, so the
    // refusal is raised after the SSE headers have gone out and reaches the
    // caller as a frame it cannot correlate. What matters on this side is the
    // same for both, and it is asserted below: nothing durable happened.
    expect(unary.status, JSON.stringify(unary)).toBe("refused");
    expect(streamed.status, JSON.stringify(streamed)).not.toBe("accepted");
    expect(delivered, "a peer's words reached the operator's own chat").toEqual([]);
    expect(forgedRow()?.replyMark, "a peer stamped a reply mark on the importer's own row").toBeUndefined();
    expect(forgedRow()?.state, "a peer moved the state of the importer's own task").toBe("working");
    expect(marksAsked, "a peer read the tail of the operator's own chat").toEqual([]);
    expect(
      admitA2aGrantTurn(harness.grantId).ok,
      "the refused send spent a turn of the importer's own budget before refusing",
    ).toBe(true);
  });

  it("still admits a message into a conversation this instance really hosts, which is the control", async () => {
    // Without this the five cases above would pass against a handler that had
    // simply stopped admitting anything.
    await configureWith([{ kind: "settled", reason: "turn_settled" }]);
    await forgeOperatorsOwnConversation();
    delivered = [];

    const result = await transport.stream(
      {
        correlation: correlationFor("m-hosted-control"),
        text: "a real one",
        author: { kind: "human", displayName: "Ada" },
      },
      () => {},
    );

    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(delivered, "the guard refused a genuinely hosted message too").toHaveLength(1);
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

  it("leaves the turn running while another party in the same chat waits on it, and stops it once none does", async () => {
    // A TEAM ROOM: a second installation's conversation in the SAME chat, with
    // a request of its own still open. The agent has one turn, and this
    // party's cancel is about its own task, not the other party's answer.
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    const first = await streamAndCollect("something long", "m-cancel-room");
    const second = await harness.addPeer("recovery-room");
    const theirs = await openA2aContext({
      grantId: second.grantId,
      role: "server",
      peerContextId: "ctx-room",
      localSessionKey: LOCAL_SESSION,
      localAgentId: A2A_TEST_HOST_AGENT,
      returnRoute: { delivery: { deliver: false } },
    });
    await touchA2aTask({
      contextKey: theirs.contextKey,
      grantId: second.grantId,
      peerTaskId: "task-room",
      initialState: "working",
      now: Date.now,
    });
    stopped = [];

    const outcome = await transport.cancel({
      correlation: correlationFor("m-cancel-room"),
      peerTaskId: first.taskId ?? "",
    });

    expect(outcome.status).toBe("requested");
    expect(stopped, "one party's cancel stopped the turn another party is waiting on").toEqual([]);
    expect(getA2aTask(a2aTaskKey(harness.grantId, first.taskId ?? ""))?.cancelRequestedAtMs).toBeDefined();

    // THE CONTROL: once the other party's request has ended, the same cancel stops it.
    await recordA2aTaskState({
      contextKey: theirs.contextKey,
      grantId: second.grantId,
      peerTaskId: "task-room",
      state: "completed",
    });
    await transport.cancel({ correlation: correlationFor("m-cancel-room"), peerTaskId: first.taskId ?? "" });
    expect(stopped).toEqual([LOCAL_SESSION]);
  });

  it("stops nothing when the task belongs to ANOTHER grant", async () => {
    // The inversion, and for the same reason as its sibling above: an id nobody
    // has is refused with or without the grant scoping, so the case that
    // constrains the scoping is a second grant's own real row (K10).
    await configureWith([{ kind: "settled", reason: "deadline" }]);
    await streamAndCollect("open it", "m-cancel-scope");
    const theirs = await secondGrantWithItsOwnTask("task-theirs-cancel");
    stopped = [];

    const outcome = await transport.cancel({
      correlation: correlationFor("m-cancel-scope"),
      peerTaskId: theirs.peerTaskId,
    });

    expect(outcome.status).toBe("refused");
    expect(stopped, "a peer stopped a turn in another grant's conversation").toEqual([]);
    expect(getA2aTask(a2aTaskKey(theirs.grantId, theirs.peerTaskId))?.cancelRequestedAtMs).toBeUndefined();
  });
});
