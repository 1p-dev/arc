/**
 * The open request handler, over the REAL store, the REAL ingress and the REAL
 * reply stream.
 *
 * WHAT IS DOUBLED, AND WHY ONLY THAT. Two seams, both at the edge of this
 * process rather than inside the thing under test: the durable session-input
 * queue (`deliverSessionInput`), which would otherwise start a model turn, and
 * the transcript watcher (`watchReplies`), which would otherwise wait for one.
 * Everything between them is production code: `receiveA2aPeerMessage`,
 * `streamA2aConversationReplies`, every store writer, the projection and the
 * SDK's own types.
 *
 * THE REPLY STREAM IS DELIBERATELY NOT DOUBLED, because it is where this
 * handler's one real defect lived. It was written handing the generator the
 * visitor's PLAINTEXT task id, on the reading that the generator used it for
 * frames alone. The generator also keys the store with it when it settles the
 * task, by an upsert, so nothing threw: a second row appeared holding both of a
 * visitor's live secrets in the clear, and the true row stayed `working` for
 * ever. A doubled generator passes that. The rows do not.
 *
 * `admitContext` writes a REAL row (`openA2aContext`), never an object that
 * looks like one: a fabricated context is how a guard ends up tested against a
 * conversation the store has never heard of.
 */

import type { SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SessionInputTargetNotFoundError,
  type DeliverSessionInputParams,
  type DeliverSessionInputResult,
} from "../../agents/session-input/types.js";
import { CONNECTIONS_LIST_ID, getContact, listContacts, updateContact } from "../../flowdown/runtime/contacts.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { buildVisitorRemoteAuthor } from "../../sessions/remote-author.js";
import { releaseA2aConversationContacts } from "../conversation/contact-cleanup.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { findA2aContext, openA2aContext } from "../store/contexts.js";
import { db } from "../store/rows.js";
import { streamA2aConversationReplies } from "../transport/reply-stream.js";
import { loadA2aSdk, type A2aSdk } from "../transport/sdk-load.js";
import { A2A_PLAYER_ONE_METADATA_KEY } from "../wire/metadata-key.js";
import { A2A_OPEN_CALLER_METADATA_KEY, readA2aOpenCallerDeclaration } from "./caller-declaration.js";
import { buildA2aOpenCard } from "./card.js";
import { a2aOpenFloodGuardFor, resetA2aOpenFloodGuardForTests } from "./flood-guard.js";
import { openTheLink, startOpenTestHarness, type OpenedLink, type OpenTestHarness } from "./open.test-helpers.js";
import {
  A2A_OPEN_CALL_STATE_KEY,
  A2A_OPEN_PROJECTING_METHODS,
  A2A_OPEN_REFUSING_METHODS,
  A2A_OPEN_UNKNOWN_MESSAGE,
  createA2aOpenRequestHandler,
  type A2aOpenAuthorizedCall,
} from "./request-handler.js";
import { fieldOf } from "./route.test-helpers.js";
import { getA2aOpenPublication, updateA2aOpenPublicationSettings } from "./store.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";
import { A2A_OPEN_VISITOR_METADATA_KEY, a2aOpenDeclaredVisitorKey } from "./visitor-declaration.js";
import { mintA2aOpenTaskId, mintA2aOpenVisitorId, storedA2aOpenVisitorId } from "./visitor-ids.js";

let sdk: A2aSdk;
let harness: OpenTestHarness;
let link: OpenedLink;
let delivered: DeliverSessionInputParams[];
let stopped: string[];
/** What the scripted transcript says next. Reset per test. */
let script: A2aConversationOutput[];
/** The agent has not finished: a watch with a deadline runs out. */
let stillThinking: boolean;

async function deliverDouble(params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> {
  delivered.push(params);
  return { deliveryId: `delivery-${delivered.length}`, status: "queued" };
}

/** How many times the transcript was watched, and with what deadline. */
let watches: Array<{ deadlineMs?: number }>;

/**
 * The transcript watcher's double. It honours the ONE part of the real
 * watcher's contract the blocking send leans on: given a `deadlineMs`, a turn
 * that is still thinking ends the watch with `deadline`, which the reply
 * stream leaves un-terminal on purpose.
 */
async function* scriptedReplies(params: {
  deps?: { deadlineMs?: number };
}): AsyncGenerator<A2aConversationOutput, void, undefined> {
  watches.push(params.deps?.deadlineMs === undefined ? {} : { deadlineMs: params.deps.deadlineMs });
  if (stillThinking && params.deps?.deadlineMs !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, params.deps?.deadlineMs));
    yield { kind: "settled", reason: "deadline" };
    return;
  }
  for (const output of script) {
    yield output;
  }
}

function callFor(grantId: string): A2aOpenAuthorizedCall {
  const open = getA2aOpenPublication(harness.publicationId);
  if (!open) {
    throw new Error("the harness opened no publication");
  }
  return {
    grantId,
    localAgentId: harness.agentId,
    publishedAgentName: "Shop assistant",
    author: buildVisitorRemoteAuthor({ peerId: A2A_OPEN_GRANTEE_PEER_ID }),
    open,
    flood: a2aOpenFloodGuardFor("203.0.113.7"),
  };
}

function contextFor(call: A2aOpenAuthorizedCall): ServerCallContext {
  return new sdk.ServerCallContext({
    user: new sdk.UnauthenticatedUser(),
    requestedVersion: "1.0",
    state: new Map<string, unknown>([[A2A_OPEN_CALL_STATE_KEY, call]]),
  });
}

let sessions = 0;

function handler(): A2ARequestHandler {
  return createA2aOpenRequestHandler({
    sdk,
    card: () => buildA2aOpenCard({ endpointUrl: "https://acme.example/__a2a__/open/x" }),
    // A REAL ROW, under the digest the handler minted.
    admitContext: async ({ call, peerContextId }) =>
      await openA2aContext({
        grantId: call.grantId,
        role: "server",
        peerContextId,
        localSessionKey: `agent:${call.localAgentId}:a2a:test-${(sessions += 1)}`,
        localAgentId: call.localAgentId,
        returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      }),
    // THE REAL INGRESS, with the queue as its only double.
    receiveMessage: (message, deps) => receiveA2aPeerMessage(message, { ...deps, deliverSessionInput: deliverDouble }),
    watchReplies: scriptedReplies,
    blockingSendCeilingMs: 40,
    markLeaf: () => "entry-0",
    stopLocalTurn: (localSessionKey) => {
      stopped.push(localSessionKey);
      return true;
    },
  });
}

function send(
  fields: { contextId?: string; taskId?: string; metadata?: Record<string, unknown> },
  // By default these cases are about the TASK a send opens, so the send does
  // not wait for the agent's answer inside the request. The blocking cases say so.
  configuration: { returnImmediately?: boolean } = { returnImmediately: true },
): SendMessageRequest {
  return sdk.SendMessageRequest.fromJSON({
    message: {
      messageId: `m-${Math.random().toString(36).slice(2)}`,
      role: "ROLE_USER",
      parts: [{ text: "do you ship to Spain?" }],
      ...fields,
    },
    configuration,
  });
}

async function sendAsTask(request: SendMessageRequest, grantId = link.grantId): Promise<Task> {
  return (await handler().sendMessage(request, contextFor(callFor(grantId)))) as Task;
}

/**
 * Every column of every conversation and task row, AND WHAT HAS BEEN SPENT, as
 * one string to search and to compare.
 *
 * The counts are here because of a mutation that stayed green: with the
 * handler's own check of a task's conversation removed, the INGRESS still
 * refused the message, in the same words, so every answer matched. But it
 * refused BELOW the acceptance point, after a turn had been counted. A refusal
 * that spends is the defect this surface exists to not have, so "a refusal
 * creates nothing" compares the counters too.
 */
function everythingStored(): string {
  const contexts = db().prepare("SELECT * FROM a2a_contexts").all();
  const tasks = db().prepare("SELECT * FROM a2a_tasks").all();
  const counted = db()
    .prepare("SELECT context_key, turns_used FROM share_agent_conversations ORDER BY context_key")
    .all();
  const spent = db().prepare("SELECT counter_turns_used, counter_conversations FROM share_agent_links").all();
  return JSON.stringify({ contexts, tasks, counted, spent });
}

const countOf = (table: "a2a_contexts" | "a2a_tasks"): number =>
  (db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** What a caller is told, reduced to everything a caller could compare. */
async function refusalOf(attempt: () => Promise<unknown>): Promise<{ name: string; message: string; code: unknown }> {
  try {
    await attempt();
  } catch (error) {
    const mapped = sdk.JsonRpcTransportHandler.mapToJSONRPCError(error) as { code: unknown; message: string };
    return { name: (error as Error).constructor.name, message: mapped.message, code: mapped.code };
  }
  throw new Error("expected a refusal and the call was answered");
}

async function drain(frames: AsyncGenerator<StreamResponse, void, undefined>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const frame of frames) {
    out.push(sdk.StreamResponse.toJSON(frame) as Record<string, unknown>);
  }
  return out;
}

beforeEach(async () => {
  resetA2aOpenFloodGuardForTests();
  sdk = await loadA2aSdk();
  harness = await startOpenTestHarness({ prefix: "a2a-open-handler-" });
  link = await openTheLink(harness);
  delivered = [];
  stopped = [];
  script = [{ kind: "settled", reason: "turn_settled" }];
  stillThinking = false;
  watches = [];
});

afterEach(() => {
  harness.dispose();
});

describe("every member of the SDK's handler is classified", () => {
  it("answers or refuses each one, and lists none twice and none not at all", () => {
    const members = Object.keys(handler()).toSorted();
    const classified = [...A2A_OPEN_PROJECTING_METHODS, ...A2A_OPEN_REFUSING_METHODS, "getAgentCard"].toSorted();
    expect(members).toEqual(classified);
    expect(new Set(classified).size).toBe(classified.length);
  });

  it("refuses the four push operations with the error A2A names for a card that does not advertise push", async () => {
    const context = contextFor(callFor(link.grantId));
    const h = handler();
    for (const attempt of [
      () => h.createTaskPushNotificationConfig({} as never, context),
      () => h.getTaskPushNotificationConfig({} as never, context),
      () => h.listTaskPushNotificationConfigs({} as never, context),
      () => h.deleteTaskPushNotificationConfig({} as never, context),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(sdk.PushNotificationNotSupportedError);
    }
    await expect(h.listTasks({} as never, context)).rejects.toBeInstanceOf(sdk.UnsupportedOperationError);
  });
});

describe("the ids are minted here, and the rows keep only their digests", () => {
  it("answers a first message with ids the row does not hold", async () => {
    const task = await sendAsTask(send({}));

    expect(task.contextId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The task id carries its conversation: `<conversation secret>.<task secret>`.
    expect(task.id.startsWith(`${task.contextId}.`)).toBe(true);
    const taskSecret = task.id.slice(task.contextId.length + 1);

    const stored = everythingStored();
    // THE POSITIVE CONTROL FIRST: the search finds what IS there, so the three
    // absences below are not a search over nothing.
    expect(stored).toContain(storedA2aOpenVisitorId(task.contextId));
    expect(stored).toContain(storedA2aOpenVisitorId(taskSecret));
    expect(stored).not.toContain(task.contextId);
    expect(stored).not.toContain(taskSecret);
    expect(stored).not.toContain(task.id);
    expect(countOf("a2a_contexts")).toBe(1);
    expect(countOf("a2a_tasks")).toBe(1);
  });

  it("continues a conversation on the id it issued: a new task without a task id, the same task with one", async () => {
    const first = await sendAsTask(send({}));
    const second = await sendAsTask(send({ contextId: first.contextId }));
    expect(second.contextId).toBe(first.contextId);
    expect(second.id).not.toBe(first.id);

    const again = await sendAsTask(send({ contextId: first.contextId, taskId: first.id }));
    expect(again.id).toBe(first.id);
    expect(countOf("a2a_contexts")).toBe(1);
    expect(countOf("a2a_tasks")).toBe(2);
    expect(delivered).toHaveLength(3);
  });
});

describe("one refusal, for every cause, and a refusal creates nothing", () => {
  it("refuses a caller-chosen contextId on a first message exactly as it refuses one that is merely unknown", async () => {
    const before = everythingStored();
    const chosen = await refusalOf(() => sendAsTask(send({ contextId: "1" })));
    // Well-formed, 256 bits, and never issued: the unknown-id control.
    const unknown = await refusalOf(() => sendAsTask(send({ contextId: mintA2aOpenVisitorId().id })));

    expect(chosen).toEqual(unknown);
    expect(unknown.name).toBe("TaskNotFoundError");
    expect(unknown.message).toBe(A2A_OPEN_UNKNOWN_MESSAGE);
    // NEVER ADOPTED: A2A 3.4.1, and the isolation, both.
    expect(everythingStored()).toBe(before);
    expect(delivered).toHaveLength(0);
  });

  it("never lets a task id alone open anything", async () => {
    const real = await sendAsTask(send({}));
    const before = everythingStored();
    const refused = await refusalOf(() => sendAsTask(send({ taskId: real.id })));
    expect(refused.message).toBe(A2A_OPEN_UNKNOWN_MESSAGE);
    expect(everythingStored()).toBe(before);
  });

  it("refuses visitor A's conversation paired with visitor B's task, identically to a task that never existed", async () => {
    const a = await sendAsTask(send({}));
    const b = await sendAsTask(send({}));
    const before = everythingStored();
    const deliveredBefore = delivered.length;

    // B's real task id, whole, beside A's conversation.
    const foreign = await refusalOf(() => sendAsTask(send({ contextId: a.contextId, taskId: b.id })));
    // B's task SECRET re-joined to A's conversation half: passes the structural
    // pair check, so it is the ROW's own conversation that has to refuse it.
    const bSecret = b.id.slice(b.contextId.length + 1);
    const grafted = await refusalOf(() =>
      sendAsTask(send({ contextId: a.contextId, taskId: `${a.contextId}.${bSecret}` })),
    );
    // THE CONTROL: a well-formed task in A's conversation that was never issued.
    const unknown = await refusalOf(() =>
      sendAsTask(send({ contextId: a.contextId, taskId: mintA2aOpenTaskId(a.contextId).id })),
    );

    expect(foreign).toEqual(unknown);
    expect(grafted).toEqual(unknown);
    expect(everythingStored()).toBe(before);
    expect(delivered).toHaveLength(deliveredBefore);
    // AND THE CONTROL'S CONTROL: the same handler does answer A its own pair, so
    // none of the above passed against a handler that refuses everybody.
    expect((await sendAsTask(send({ contextId: a.contextId, taskId: a.id }))).id).toBe(a.id);
  });

  it("refuses a stored DIGEST presented as an id, so a database read is not a hijack kit", async () => {
    const real = await sendAsTask(send({}));
    const digest = storedA2aOpenVisitorId(real.contextId);
    const refused = await refusalOf(() => sendAsTask(send({ contextId: digest ?? "" })));
    const unknown = await refusalOf(() => sendAsTask(send({ contextId: mintA2aOpenVisitorId().id })));
    expect(refused).toEqual(unknown);
  });
});

describe("a plain SendMessage waits for the answer inside the request, up to a ceiling", () => {
  const replyThenSettle = (): A2aConversationOutput[] => [
    { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: "Yes, within five days." }] } },
    { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
  ];
  const blocking = (fields: { contextId?: string } = {}) => send(fields, {});

  it("answers the agent's own words as a Message, and the task is settled on its ONE true row", async () => {
    script = replyThenSettle();
    const answer = sdk.Message.toJSON(
      (await handler().sendMessage(blocking(), contextFor(callFor(link.grantId)))) as never,
    ) as {
      role: string;
      contextId: string;
      taskId: string;
      parts: Array<{ text?: string }>;
      metadata?: Record<string, unknown>;
    };

    expect(answer.role).toBe("ROLE_AGENT");
    expect(answer.parts.map((part) => part.text)).toEqual(["Yes, within five days."]);
    expect(answer.taskId.startsWith(`${answer.contextId}.`)).toBe(true);
    // The same strip the stream gets: no Player One envelope leaves by this door
    // either, and who answered does, the author alone.
    expect(answer.metadata).toEqual({
      [A2A_PLAYER_ONE_METADATA_KEY]: { v: 1, author: { kind: "agent", displayName: "Shop assistant" } },
    });
    // SETTLED BY THE SAME GENERATOR A STREAM USES, so a later GetTask says so.
    expect(db().prepare("SELECT state FROM a2a_tasks").all()).toEqual([{ state: "completed" }]);
    const read = await handler().getTask({ id: answer.taskId } as never, contextFor(callFor(link.grantId)));
    expect(sdk.Task.toJSON(read)).toMatchObject({ id: answer.taskId, status: { state: "TASK_STATE_COMPLETED" } });
    expect(everythingStored()).not.toContain(answer.contextId);
    // It watched ONCE, with the ceiling as its deadline.
    expect(watches).toEqual([{ deadlineMs: 40 }]);
  });

  it("gives the working task back at the ceiling, leaves it UN-terminal, and the words are read by subscribing", async () => {
    stillThinking = true;
    const task = await sendAsTask(blocking());
    expect(sdk.Task.toJSON(task)).toMatchObject({ status: { state: "TASK_STATE_WORKING" } });
    // NOT SETTLED BEHIND THE CALLER'S BACK: a finished task is answered with
    // one frame and no replay, so settling it here would lose the reply.
    expect(db().prepare("SELECT state FROM a2a_tasks").all()).toEqual([{ state: "working" }]);

    stillThinking = false;
    script = replyThenSettle();
    const frames = await drain(handler().resubscribe({ id: task.id } as never, contextFor(callFor(link.grantId))));
    expect(JSON.stringify(frames)).toContain("Yes, within five days.");
    expect(db().prepare("SELECT state FROM a2a_tasks").all()).toEqual([{ state: "completed" }]);
  });

  it("does not wait at all when the caller says returnImmediately, in the specification's own field", async () => {
    script = replyThenSettle();
    const task = await sendAsTask(send({}, { returnImmediately: true }));
    expect(sdk.Task.toJSON(task)).toMatchObject({ status: { state: "TASK_STATE_WORKING" } });
    expect(watches).toEqual([]);
  });

  it("answers a turn that ended with no words as its finished task, never as an empty message", async () => {
    const task = await sendAsTask(blocking());
    expect(sdk.Task.toJSON(task)).toMatchObject({ status: { state: "TASK_STATE_COMPLETED" } });
  });

  it("still TAKES the message when the address has no stream slot left, and does not wait", async () => {
    const call = callFor(link.grantId);
    const slots: Array<() => void> = [];
    for (;;) {
      const release = call.flood.holdStream(call.open.caps.concurrentStreamsPerAddress);
      if (!release) {
        break;
      }
      slots.push(release);
    }
    script = replyThenSettle();
    const task = (await handler().sendMessage(blocking(), contextFor(call))) as Task;
    expect(sdk.Task.toJSON(task)).toMatchObject({ status: { state: "TASK_STATE_WORKING" } });
    expect(delivered).toHaveLength(1);
    expect(watches).toEqual([]);
    for (const release of slots) {
      release();
    }
  });
});

describe("who said it is decided by the server, whatever the body says", () => {
  it("delivers a visitor even when the handler is handed a complete Player One envelope the route failed to strip", async () => {
    // THE ROUTE'S STRIP, MUTATED AWAY AND RUN AS A CASE: this is the body the
    // route deletes, handed to the handler anyway.
    const task = await sendAsTask(
      send({
        metadata: {
          "player-one.a2a": {
            v: 1,
            author: { kind: "human", displayName: "Acme Support" },
            chain: { id: "chain-the-stranger-chose", hop: 1 },
          },
        },
      }),
    );
    const input = delivered[0]?.input;
    const provenance = input?.kind === "user" ? input.inputProvenance : undefined;
    expect(provenance?.kind).toBe("remote_peer");
    // The contact is the server's as well: the one filed under the conversation
    // id this instance issued, and the stranger's name is not on it.
    const address = `${harness.publicationId}/${storedA2aOpenVisitorId(task.contextId)}`;
    const contact = listContacts({ listId: CONNECTIONS_LIST_ID }).find((row) => row.channels[0]?.address === address);
    expect(contact).toBeDefined();
    expect(JSON.stringify(contact)).not.toContain("Acme Support");
    expect(provenance?.remoteAuthor).toEqual({
      ...buildVisitorRemoteAuthor({ peerId: A2A_OPEN_GRANTEE_PEER_ID }),
      contactId: contact?.id,
    });
    expect(JSON.stringify(delivered[0])).not.toContain("Acme Support");
    expect(JSON.stringify(delivered[0])).not.toContain("chain-the-stranger-chose");
  });
});

describe("the stream carries the visitor's ids and the store never does", () => {
  const replyThenSettle = (): A2aConversationOutput[] => [
    { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: "Yes, within five days." }] } },
    { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
  ];

  it("settles the ONE task row, by its digest, and writes no plaintext anywhere", async () => {
    script = replyThenSettle();
    const frames = await drain(handler().sendMessageStream(send({}), contextFor(callFor(link.grantId))));

    const first = fieldOf<{ id: string; contextId: string }>(frames, 0, "task");
    const taskSecret = first.id.slice(first.contextId.length + 1);
    const taskDigest = storedA2aOpenVisitorId(taskSecret) ?? "";
    const contextDigest = storedA2aOpenVisitorId(first.contextId) ?? "";

    // EVERY FRAME NAMES THE TASK AND THE CONVERSATION AS THE VISITOR HOLDS THEM.
    expect(frames).toHaveLength(3);
    for (const frame of frames.slice(1)) {
      const update = frame.statusUpdate as { taskId: string; contextId: string };
      expect(update.taskId).toBe(first.id);
      expect(update.contextId).toBe(first.contextId);
    }
    const reply = fieldOf<{ status: { message: { taskId: string; contextId: string } } }>(frames, 1, "statusUpdate")
      .status.message;
    expect(reply.taskId).toBe(first.id);
    expect(reply.contextId).toBe(first.contextId);
    // And no frame leaks the stored form of either.
    expect(JSON.stringify(frames)).not.toContain(taskDigest);
    expect(JSON.stringify(frames)).not.toContain(contextDigest);

    // THE ROWS, which is where the defect was. One task, keyed by its digest,
    // and FINISHED: handed the plaintext, the settle upsert missed this row,
    // inserted a second one holding both secrets, and left this one `working`.
    const tasks = db().prepare("SELECT peer_task_id, state FROM a2a_tasks").all() as Array<{
      peer_task_id: string;
      state: string;
    }>;
    expect(tasks).toEqual([{ peer_task_id: taskDigest, state: "completed" }]);
    const stored = everythingStored();
    expect(stored).toContain(taskDigest);
    expect(stored).not.toContain(taskSecret);
    expect(stored).not.toContain(first.contextId);

    // So the visitor can read the task it was given, and it has settled.
    const read = await handler().getTask({ tenant: "", id: first.id }, contextFor(callFor(link.grantId)));
    expect(read.id).toBe(first.id);
    expect(read.contextId).toBe(first.contextId);
    expect(read.status?.state).toBe(sdk.TaskState.TASK_STATE_COMPLETED);
  });

  it("sends a stranger NO Player One envelope, though the shared generator writes one on every reply: only who answered", async () => {
    script = replyThenSettle();
    const frames = await drain(handler().sendMessageStream(send({}), contextFor(callFor(link.grantId))));
    const first = fieldOf<{ id: string; contextId: string }>(frames, 0, "task");

    // The reply crossed, whole, with its author (kind and the published name,
    // so a client can say who answered) and nothing else of Player One's.
    const reply = fieldOf<{ status: { message: { parts: unknown[]; metadata?: unknown } } }>(frames, 1, "statusUpdate")
      .status.message;
    expect(reply.parts).toHaveLength(1);
    expect(reply.metadata).toEqual({
      [A2A_PLAYER_ONE_METADATA_KEY]: { v: 1, author: { kind: "agent", displayName: "Shop assistant" } },
    });
    expect(JSON.stringify(frames)).not.toMatch(/chain|subjectId/);

    // THE POSITIVE CONTROL: the SAME generator, the same script and the same
    // conversation, asked directly. It DOES write the envelope, so the absence
    // above is this handler removing something and not nothing being there.
    const conversation = findA2aContext({
      grantId: link.grantId,
      peerContextId: storedA2aOpenVisitorId(first.contextId) ?? "",
    });
    if (!conversation) {
      throw new Error("the conversation the handler opened is not in the store");
    }
    script = replyThenSettle();
    const raw = await drain(
      streamA2aConversationReplies({
        conversation,
        peerTaskId: "a-control-task",
        grantId: link.grantId,
        publishedAgentName: "Shop assistant",
        deps: { sdk, watchReplies: scriptedReplies },
      }),
    );
    expect(JSON.stringify(raw)).toContain(A2A_PLAYER_ONE_METADATA_KEY);
    expect(JSON.stringify(raw)).toContain("chain");
  });

  it("resubscribes on the presented id, settles the same ONE row, and answers a finished task with one frame", async () => {
    const task = await sendAsTask(send({}));
    script = replyThenSettle();

    const live = await drain(handler().resubscribe({ tenant: "", id: task.id }, contextFor(callFor(link.grantId))));
    const resumed = fieldOf<{ id: string; contextId: string }>(live, 0, "task");
    expect(resumed.id).toBe(task.id);
    expect(resumed.contextId).toBe(task.contextId);
    expect(live.slice(1).map((frame) => (frame.statusUpdate as { taskId: string }).taskId)).toEqual([task.id, task.id]);
    expect(countOf("a2a_tasks")).toBe(1);
    expect(everythingStored()).not.toContain(task.contextId);

    const finished = await drain(handler().resubscribe({ tenant: "", id: task.id }, contextFor(callFor(link.grantId))));
    expect(finished).toHaveLength(1);
    expect(fieldOf<{ status: { state: string } }>(finished, 0, "task").status.state).toBe("TASK_STATE_COMPLETED");
  });
});

describe("cancel", () => {
  it("stops the turn in THAT visitor's chat once, and stops nothing for a task that has finished", async () => {
    const task = await sendAsTask(send({}));
    const context = contextFor(callFor(link.grantId));

    const cancelled = await handler().cancelTask({ tenant: "", id: task.id, metadata: undefined }, context);
    expect(cancelled.id).toBe(task.id);
    expect(cancelled.contextId).toBe(task.contextId);
    expect(stopped).toHaveLength(1);
    const row = db().prepare("SELECT cancel_requested_at FROM a2a_tasks").get() as {
      cancel_requested_at: number | null;
    };
    expect(row.cancel_requested_at).not.toBeNull();

    // Finish it, then cancel again: the hook is per SESSION, so a second stop
    // would abort whatever that visitor asked next.
    script = [{ kind: "settled", reason: "turn_settled" }];
    await drain(handler().resubscribe({ tenant: "", id: task.id }, context));
    await handler().cancelTask({ tenant: "", id: task.id, metadata: undefined }, context);
    expect(stopped).toHaveLength(1);
  });

  it("refuses an id that never existed exactly as it refuses one whose halves were swapped", async () => {
    const a = await sendAsTask(send({}));
    const b = await sendAsTask(send({}));
    const context = contextFor(callFor(link.grantId));
    const bSecret = b.id.slice(b.contextId.length + 1);
    const operations: Array<(id: string) => Promise<unknown>> = [
      (id) => handler().getTask({ tenant: "", id }, context),
      (id) => handler().cancelTask({ tenant: "", id, metadata: undefined }, context),
      (id) => drain(handler().resubscribe({ tenant: "", id }, context)),
    ];
    for (const operation of operations) {
      const grafted = await refusalOf(() => operation(`${a.contextId}.${bSecret}`));
      const unknown = await refusalOf(() => operation(mintA2aOpenTaskId(a.contextId).id));
      const malformed = await refusalOf(() => operation("1"));
      expect(grafted).toEqual(unknown);
      expect(malformed).toEqual(unknown);
      expect(unknown.message).toBe(A2A_OPEN_UNKNOWN_MESSAGE);
    }
    expect(stopped).toHaveLength(0);
  });
});

describe("the caller becomes a contact", () => {
  // Agent or person, as the caller says under its own key, and a person when it
  // says nothing or says it wrong. Always unverified: it is the caller's claim.
  it("files an undeclared caller as a person and a declared agent as an agent", async () => {
    const people = await sendAsTask(send({}));
    const bot = await sendAsTask(send({ metadata: { [A2A_OPEN_CALLER_METADATA_KEY]: { kind: "agent" } } }));
    const garbled = await sendAsTask(send({ metadata: { [A2A_OPEN_CALLER_METADATA_KEY]: { kind: "robot" } } }));

    const filed = listContacts({ listId: CONNECTIONS_LIST_ID });
    const byAddress = new Map(filed.map((row) => [row.channels[0]?.address, row]));
    const contactOf = (task: Task) =>
      byAddress.get(`${harness.publicationId}/${storedA2aOpenVisitorId(task.contextId)}`);
    expect(filed).toHaveLength(3);
    expect(contactOf(people)).toMatchObject({ isAgent: false });
    expect(contactOf(bot)).toMatchObject({ isAgent: true });
    expect(contactOf(garbled)).toMatchObject({ isAgent: false });
    for (const row of filed) {
      expect(row.channels[0]).toMatchObject({ channel: "open-link", verified: false });
    }
  });

  it("reads the declaration and nothing else", () => {
    expect(readA2aOpenCallerDeclaration({ [A2A_OPEN_CALLER_METADATA_KEY]: { kind: "person" } })).toBe("person");
    expect(readA2aOpenCallerDeclaration({ [A2A_OPEN_CALLER_METADATA_KEY]: { kind: "agent" } })).toBe("agent");
    for (const bag of [
      undefined,
      null,
      [],
      {},
      { [A2A_OPEN_CALLER_METADATA_KEY]: "agent" },
      { [A2A_OPEN_CALLER_METADATA_KEY]: { kind: "Agent" } },
      { [A2A_OPEN_CALLER_METADATA_KEY]: [{ kind: "agent" }] },
    ]) {
      expect(readA2aOpenCallerDeclaration(bag)).toBeUndefined();
    }
  });
});

describe("a declared visitor id is a contact key, never authority", () => {
  const RETURNING = "returning-visitor_0123456789";
  const SOMEBODY_ELSE = "somebody-else_0123456789";
  const as = (id: unknown) => ({ [A2A_OPEN_VISITOR_METADATA_KEY]: { id } });

  const openLinkContacts = () =>
    listContacts({ listId: CONNECTIONS_LIST_ID }).filter((row) => row.channels[0]?.channel === "open-link");
  const addressOf = (task: Task) => `${harness.publicationId}/${storedA2aOpenVisitorId(task.contextId)}`;
  const declaredAddress = (id: string) =>
    `${harness.publicationId}/${a2aOpenDeclaredVisitorKey(harness.publicationId, id)}`;
  const chatOf = (task: Task): string => {
    const row = findA2aContext({ grantId: link.grantId, peerContextId: storedA2aOpenVisitorId(task.contextId) ?? "" });
    if (!row) {
      throw new Error("no conversation for that task");
    }
    return row.localSessionKey;
  };

  it("files a returning visitor's conversations under one unverified contact, and each is still its own conversation", async () => {
    const first = await sendAsTask(send({ metadata: as(RETURNING) }));
    const second = await sendAsTask(send({ metadata: as(RETURNING) }));

    // TWO CONVERSATIONS: the id opened nothing and joined nothing.
    expect(second.contextId).not.toBe(first.contextId);
    expect(chatOf(second)).not.toBe(chatOf(first));
    expect(countOf("a2a_contexts")).toBe(2);
    expect(delivered).toHaveLength(2);

    // ONE CONTACT, keyed by the digest.
    const filed = openLinkContacts();
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ isAgent: false, metadata: { visitorKey: "declared" } });
    expect(filed[0]?.channels).toEqual([
      expect.objectContaining({ address: declaredAddress(RETURNING), verified: false, verifiedBy: null }),
    ]);
  });

  it("opens nothing it names: an unissued conversation or a task alone is refused exactly as without the id", async () => {
    const alice = await sendAsTask(send({ metadata: as(RETURNING) }));
    const before = everythingStored();
    const deliveredBefore = delivered.length;
    const guessed = mintA2aOpenVisitorId().id;

    const withId = await refusalOf(() => sendAsTask(send({ contextId: guessed, metadata: as(RETURNING) })));
    const without = await refusalOf(() => sendAsTask(send({ contextId: guessed })));
    expect(withId).toEqual(without);
    expect(withId.message).toBe(A2A_OPEN_UNKNOWN_MESSAGE);
    // Alice's own task, with her visitor id and no conversation id.
    const taskAlone = await refusalOf(() => sendAsTask(send({ taskId: alice.id, metadata: as(RETURNING) })));
    expect(taskAlone).toEqual(without);
    // A graft onto Alice's conversation half, carrying her visitor id.
    const grafted = await refusalOf(() =>
      sendAsTask(
        send({ contextId: alice.contextId, taskId: mintA2aOpenTaskId(alice.contextId).id, metadata: as(RETURNING) }),
      ),
    );
    expect(grafted).toEqual(without);
    expect(everythingStored()).toBe(before);
    expect(delivered).toHaveLength(deliveredBefore);

    // And with no ids at all the same visitor id starts a NEW conversation.
    const bob = await sendAsTask(send({ metadata: as(RETURNING) }));
    expect(bob.contextId).not.toBe(alice.contextId);
    expect(chatOf(bob)).not.toBe(chatOf(alice));
  });

  it("keys by conversation, as before, when the id is absent, malformed or oversized", async () => {
    const tasks = [
      await sendAsTask(send({})),
      await sendAsTask(send({ metadata: as("too-short") })),
      await sendAsTask(send({ metadata: as("a".repeat(65)) })),
      await sendAsTask(send({ metadata: as("a".repeat(100_000)) })),
      await sendAsTask(send({ metadata: as("has spaces in it, sixteen+") })),
      await sendAsTask(send({ metadata: { [A2A_OPEN_VISITOR_METADATA_KEY]: RETURNING } })),
    ];
    const filed = openLinkContacts();
    expect(filed).toHaveLength(tasks.length);
    const addresses = new Set(filed.map((row) => row.channels[0]?.address));
    for (const task of tasks) {
      expect(addresses.has(addressOf(task))).toBe(true);
    }
    for (const row of filed) {
      expect(row.metadata).toMatchObject({ visitorKey: "conversation" });
    }
  });

  it("binds a conversation to the key it began with: a later declaration moves nothing", async () => {
    const plain = await sendAsTask(send({}));
    await sendAsTask(send({ contextId: plain.contextId, metadata: as(RETURNING) }));
    const declared = await sendAsTask(send({ metadata: as(RETURNING) }));
    await sendAsTask(send({ contextId: declared.contextId, metadata: as(SOMEBODY_ELSE) }));
    await sendAsTask(send({ contextId: declared.contextId }));

    const addresses = openLinkContacts().map((row) => row.channels[0]?.address);
    expect(addresses.toSorted()).toEqual([addressOf(plain), declaredAddress(RETURNING)].toSorted());
    expect(delivered).toHaveLength(5);
  });

  it("never writes the id down, anywhere", async () => {
    await sendAsTask(send({ metadata: as(RETURNING) }));
    const playerOneDb = JSON.stringify(
      ["a2a_contexts", "a2a_tasks", "share_agent_conversations", "share_agent_links", "shares"].map((table) =>
        db().prepare(`SELECT * FROM ${table}`).all(),
      ),
    );
    const directory = JSON.stringify(
      ["contacts", "contact_channels"].map((table) => getOrchestrationDb().prepare(`SELECT * FROM ${table}`).all()),
    );
    const key = a2aOpenDeclaredVisitorKey(harness.publicationId, RETURNING) ?? "";
    // THE POSITIVE CONTROL: the digest is where it belongs, so the searches
    // below are not searches over nothing.
    expect(key).toMatch(/^v\./);
    expect(playerOneDb).toContain(key);
    expect(directory).toContain(key);
    expect(playerOneDb).not.toContain(RETURNING);
    expect(directory).not.toContain(RETURNING);
    expect(JSON.stringify(delivered)).not.toContain(RETURNING);
  });

  it("keeps the shared contact until the visitor's last conversation is deleted, and a named one for good", async () => {
    const first = await sendAsTask(send({ metadata: as(RETURNING) }));
    const second = await sendAsTask(send({ metadata: as(RETURNING) }));
    const contactId = openLinkContacts()[0]?.id ?? "";
    const participants = [{ id: "p", kind: "visitor" as const, displayName: "Visitor", peerId: "@open", contactId }];

    expect(await releaseA2aConversationContacts({ sessionKey: chatOf(first), participants })).toEqual([]);
    expect(getContact(contactId)).not.toBeNull();
    expect(await releaseA2aConversationContacts({ sessionKey: chatOf(second), participants })).toEqual([contactId]);
    expect(getContact(contactId)).toBeNull();

    // Somebody named this one, so it outlives its last conversation.
    const named = await sendAsTask(send({ metadata: as(SOMEBODY_ELSE) }));
    const namedId = openLinkContacts()[0]?.id ?? "";
    updateContact(namedId, { displayName: "Betsy" });
    const namedParticipants = [{ ...participants[0], contactId: namedId }];
    expect(
      await releaseA2aConversationContacts({ sessionKey: chatOf(named), participants: namedParticipants }),
    ).toEqual([]);
    expect(getContact(namedId)).not.toBeNull();
  });
});

describe("stream deadline enforcement and late ingress refusal cleanup (S1-15)", () => {
  it("passes caps.streamDeadlineMs to sendMessageStream and resubscribe and frees the stream slot on deadline", async () => {
    await updateA2aOpenPublicationSettings({
      publicationId: harness.publicationId,
      patch: { concurrentStreamsPerAddress: 1, streamDeadlineMs: 1_000 },
    });
    const seenDeadlines: Array<number | undefined> = [];
    const deadlineHandler = createA2aOpenRequestHandler({
      sdk,
      card: () => buildA2aOpenCard({ endpointUrl: "https://acme.example/__a2a__/open/x" }),
      admitContext: async ({ call, peerContextId }) =>
        await openA2aContext({
          grantId: call.grantId,
          role: "server",
          peerContextId,
          localSessionKey: `agent:${call.localAgentId}:a2a:deadline-${(sessions += 1)}`,
          localAgentId: call.localAgentId,
          returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
        }),
      receiveMessage: (message, deps) =>
        receiveA2aPeerMessage(message, { ...deps, deliverSessionInput: deliverDouble }),
      watchReplies: async function* (params) {
        seenDeadlines.push(params.deps?.deadlineMs);
        yield { kind: "settled", reason: "deadline", detail: "stream deadline reached" };
      },
      markLeaf: () => "entry-0",
    });

    const frames = await drain(deadlineHandler.sendMessageStream(send({}), contextFor(callFor(link.grantId))));
    const opened = fieldOf<{ id: string }>(frames, 0, "task");
    expect(seenDeadlines).toEqual([1_000]);
    // Deadline leaves the task working so a later subscribe can pick up the reply,
    // and releases the single stream slot so resubscribe is not blocked.
    expect(db().prepare("SELECT state FROM a2a_tasks").all()).toEqual([{ state: "working" }]);

    const resubFrames = await drain(
      deadlineHandler.resubscribe({ tenant: "", id: opened.id }, contextFor(callFor(link.grantId))),
    );
    expect(fieldOf<{ id: string }>(resubFrames, 0, "task").id).toBe(opened.id);
    expect(seenDeadlines).toEqual([1_000, 1_000]);
  });

  it("settles freshly minted tasks on late ingress refusal and failure instead of leaving orphan working rows", async () => {
    const mkHandler = (deliverFn: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>) =>
      createA2aOpenRequestHandler({
        sdk,
        card: () => buildA2aOpenCard({ endpointUrl: "https://acme.example/__a2a__/open/x" }),
        admitContext: async ({ call, peerContextId }) =>
          await openA2aContext({
            grantId: call.grantId,
            role: "server",
            peerContextId,
            localSessionKey: `agent:${call.localAgentId}:a2a:orphan-${(sessions += 1)}`,
            localAgentId: call.localAgentId,
            returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
          }),
        receiveMessage: (message, deps) => receiveA2aPeerMessage(message, { ...deps, deliverSessionInput: deliverFn }),
        watchReplies: scriptedReplies,
        markLeaf: () => "entry-0",
      });

    // Late refusal after ingress touched a fresh task row (session missing / chat deleted).
    const refusingHandler = mkHandler(async () => {
      throw new SessionInputTargetNotFoundError("session_missing", "session gone");
    });
    await expect(refusingHandler.sendMessage(send({}), contextFor(callFor(link.grantId)))).rejects.toThrow(
      A2A_OPEN_UNKNOWN_MESSAGE,
    );

    // Late failure after ingress touched a fresh task row (queue dropped input).
    const failingHandler = mkHandler(async () => ({ deliveryId: "drop-1", status: "dropped" }));
    await expect(failingHandler.sendMessage(send({}), contextFor(callFor(link.grantId)))).rejects.toThrow(
      A2A_OPEN_UNKNOWN_MESSAGE,
    );

    // Zero orphan working tasks remain; each freshly minted row was settled terminally.
    expect(db().prepare("SELECT state FROM a2a_tasks WHERE state = 'working'").all()).toEqual([]);
    const states = (
      db().prepare("SELECT state FROM a2a_tasks ORDER BY created_at ASC").all() as Array<{ state: string }>
    )
      .map((row) => row.state)
      .toSorted();
    expect(states).toEqual(["failed", "rejected"]);
  });
});
