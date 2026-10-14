/**
 * Every outbound method on the request handler goes through `projectForPeer`.
 *
 * THE CASE THAT BITES is the enumeration: a future method that answers a peer
 * with a task state without asking the projection would pass every behavioural
 * test in the suite and quietly become a second, unguarded outbound surface.
 * `docs/conversations.md` requires ONE runtime projection applied to live
 * output, retained task reads, subscriptions and monitoring alike, and the only
 * way to keep that true is to walk the handler's own keys rather than the ones
 * somebody remembered to list.
 *
 * So: the handler's key set is compared against the two declared lists, every
 * projecting method is called with the projection spied and asserted to have
 * asked it, and every other method is asserted to REFUSE. A method that does
 * neither fails here.
 */

import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { projectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { openA2aContext } from "../store/contexts.js";
import { touchA2aTask } from "../store/tasks.js";
import { buildA2aAgentCard } from "./card.js";
import { loadA2aSdk, type A2aSdk } from "./sdk-load.js";
import {
  A2A_CALL_STATE_KEY,
  A2A_PROJECTING_HANDLER_METHODS,
  A2A_REFUSING_HANDLER_METHODS,
  createPlayerOneA2aRequestHandler,
  type A2aAuthorizedCall,
} from "./server-handler.js";

const CALL: A2aAuthorizedCall = {
  grantId: "11111111-1111-1111-1111-111111111111",
  localAgentId: "general",
  publishedAgentName: "General",
  peerId: "peer-1",
};

const CONTEXT_KEY = `${CALL.grantId}:ctx-1`;
const TASK_ID = "task-1";

/** What the hosting chat's agent said, in the shape a transcript holds it. */
const ASSISTANT_ROW = { role: "assistant", content: [{ type: "text", text: "the answer" }] };

let env: A2aTestEnvironment;
let sdk: A2aSdk;

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-projection-");
  sdk = await loadA2aSdk();
  // THE CONVERSATION THE TASK BELONGS TO, which this fixture used to leave out.
  // `getTask` and `cancelTask` now ask whether the row is on a conversation
  // this instance HOSTS, and a task with no conversation at all fails closed --
  // the state a peer could otherwise read is the operator's own (B1). Nothing
  // in the runtime deletes a context row (no `DELETE FROM a2a_contexts` exists),
  // so a task without one is a fixture, never a production row.
  await openA2aContext({
    grantId: CALL.grantId,
    role: "server",
    peerContextId: "ctx-1",
    localSessionKey: `agent:${CALL.localAgentId}:a2a:hosted`,
    localAgentId: CALL.localAgentId,
    returnRoute: { delivery: { deliver: false } },
  });
  await touchA2aTask({ contextKey: CONTEXT_KEY, grantId: CALL.grantId, peerTaskId: TASK_ID, initialState: "working" });
});

afterEach(() => {
  env.dispose();
});

function contextFor(): ServerCallContext {
  return new sdk.ServerCallContext({ state: new Map<string, unknown>([[A2A_CALL_STATE_KEY, CALL]]) });
}

/**
 * The conversation's agent, scripted.
 *
 * Injected rather than left to the real watcher for two reasons: this file is
 * about the PROJECTION and not about transcripts, and the real watcher waits
 * out its start grace before deciding a chat produced nothing, which would
 * make every case here take half a minute. The row it yields is deliberately
 * one the projection must be ASKED about -- the enumeration below is what
 * proves the stream cannot answer a peer around it.
 */
async function* scriptedReplies(params: {
  project?: (item: A2aProjectable) => A2aPublicPart[] | null;
}): AsyncGenerator<A2aConversationOutput, void, undefined> {
  const project = params.project ?? projectForPeer;
  const parts = project({ kind: "transcript_message", message: ASSISTANT_ROW });
  if (parts?.length) {
    yield { kind: "reply", reply: { entryId: "entry-1", parts } };
  }
  yield { kind: "settled", reason: "turn_settled" };
}

function handlerWith(spy: (item: A2aProjectable) => A2aPublicPart[] | null): A2ARequestHandler {
  return createPlayerOneA2aRequestHandler({
    sdk,
    card: (id) => buildA2aAgentCard({ endpointUrl: "http://127.0.0.1/x", requestedAgentId: id }),
    projectForPeer: spy,
    watchReplies: scriptedReplies,
    markLeaf: () => "entry-0",
    admitContext: async ({ call, peerContextId }) => ({
      contextKey: `${call.grantId}:${peerContextId}`,
      grantId: call.grantId,
      role: "server",
      peerContextId,
      localSessionKey: "agent:general:main",
      localAgentId: call.localAgentId,
      returnRoute: { delivery: { deliver: false } },
      state: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
    }),
    receiveMessage: async () => ({
      state: { status: "delivered", deliveryId: "d-1" },
      correlation: { kind: "return_input", grantId: CALL.grantId, peerContextId: "ctx-1", messageId: "m-1" },
      correlationKey: "k",
      contextKey: CONTEXT_KEY,
      author: { kind: "agent", displayName: "peer" },
    }),
  });
}

/** One call per projecting method, each shaped as the SDK would deliver it. */
async function callProjecting(handler: A2ARequestHandler, method: string): Promise<void> {
  const context = contextFor();
  const sendParams = sdk.SendMessageRequest.fromJSON({
    message: { messageId: "m-1", contextId: "ctx-1", taskId: TASK_ID, role: "ROLE_USER", parts: [{ text: "hi" }] },
  });
  switch (method) {
    case "sendMessage":
      await handler.sendMessage(sendParams, context);
      return;
    case "sendMessageStream":
      for await (const _frame of handler.sendMessageStream(sendParams, context)) {
        void _frame;
      }
      return;
    case "getTask":
      await handler.getTask({ tenant: "", id: TASK_ID }, context);
      return;
    case "cancelTask":
      await handler.cancelTask({ tenant: "", id: TASK_ID, metadata: undefined }, context);
      return;
    case "resubscribe":
      for await (const _frame of handler.resubscribe({ tenant: "", id: TASK_ID }, context)) {
        void _frame;
      }
      return;
    default:
      throw new Error(`no call shape for ${method}`);
  }
}

describe("the request handler's outbound surface", () => {
  it("has exactly the methods the two lists name, so a new one must be classified", () => {
    const handler = handlerWith(projectForPeer);
    expect(Object.keys(handler).toSorted()).toEqual(
      [...A2A_PROJECTING_HANDLER_METHODS, ...A2A_REFUSING_HANDLER_METHODS, "getAgentCard"].toSorted(),
    );
  });

  it.each(A2A_PROJECTING_HANDLER_METHODS)("routes %s through projectForPeer", async (method) => {
    const spy = vi.fn(projectForPeer);
    await callProjecting(handlerWith(spy), method);
    expect(spy, `${method} answered a peer without asking the projection`).toHaveBeenCalled();
    // Two kinds and no others: a task state, and a transcript row on the reply
    // stream. Anything else reaching a peer would be a surface nobody has
    // decided the allowlist for.
    expect(spy.mock.calls.every(([item]) => item.kind === "task_state" || item.kind === "transcript_message")).toBe(
      true,
    );
  });

  it.each(A2A_REFUSING_HANDLER_METHODS)("refuses %s rather than answering emptily", async (method) => {
    const handler = handlerWith(projectForPeer) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await expect(handler[method]?.({ tenant: "", id: TASK_ID, taskId: TASK_ID }, contextFor())).rejects.toThrow();
  });

  it("stops a state the projection does not let cross", async () => {
    // `unknown` is the one state `projectForPeer` answers null for, and this is
    // what the null has to mean on the wire: not the state, and not a guess.
    await touchA2aTask({ contextKey: CONTEXT_KEY, grantId: CALL.grantId, peerTaskId: "task-unknown" });
    const handler = handlerWith(() => null);
    const task = await handler.getTask({ tenant: "", id: TASK_ID }, contextFor());
    expect(sdk.taskStateToJSON(task.status?.state ?? 0)).toBe("TASK_STATE_UNSPECIFIED");
  });

  it("sends nothing on the reply stream that the projection refused", async () => {
    // The inversion of the case above, and the one that decides whether the
    // projection is load-bearing on this surface or merely consulted: with a
    // projection that lets nothing cross, the stream carries states and NO
    // message, rather than falling back to the row it was reading.
    const handler = handlerWith(() => null);
    const frames = [];
    for await (const frame of handler.sendMessageStream(
      sdk.SendMessageRequest.fromJSON({
        message: { messageId: "m-2", contextId: "ctx-1", taskId: TASK_ID, role: "ROLE_USER", parts: [{ text: "hi" }] },
      }),
      contextFor(),
    )) {
      frames.push(frame);
    }
    expect(frames.length).toBeGreaterThan(0);
    const carriedMessages = frames.filter((frame) => {
      const payload = frame.payload;
      if (payload?.$case === "message") {
        return true;
      }
      return payload?.$case === "statusUpdate" && Boolean(payload.value.status?.message);
    });
    expect(carriedMessages).toHaveLength(0);
  });

  it("never sends a peer any history or artifacts of ours", async () => {
    const handler = handlerWith(projectForPeer);
    const task = await handler.getTask({ tenant: "", id: TASK_ID }, contextFor());
    expect(task.history).toEqual([]);
    expect(task.artifacts).toEqual([]);
  });
});
