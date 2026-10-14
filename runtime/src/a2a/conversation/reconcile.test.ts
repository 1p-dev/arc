/**
 * Asking again after an exchange that has ALREADY FINISHED, on the instance
 * that asks.
 *
 * WHY THIS FILE EXISTS. Since a shared chat became a team chat, the agent on the
 * other instance reaches this one only by an explicit send, and it may send
 * after our request has ended: its owner asking it to write to us is exactly
 * that. The host answers such a finished task with what was sent since the
 * task's mark, every frame carrying the TERMINAL state the task ended in
 * (`transport/recovery.round-trip.test.ts` proves that half over a real socket).
 * This is the other half: what this instance does with those frames while its
 * OWN row for the task is already terminal.
 *
 * THE CASE THAT BITES is the first. Three things here could each have dropped a
 * late message in silence: a reconcile that stopped at a terminal `tasks/get`,
 * an absorb that treated a status for a finished task as the end of the
 * exchange, and an ingress that refused words for a task it holds as ended. None
 * does, and nothing pinned it.
 *
 * REAL STORES, THE REAL INGRESS, A REAL TRANSCRIPT. The conversation, its chat
 * and its task row are written by the production send, the frames go through
 * the production `reconcileA2aExchange` and `absorbA2aInboundEvent` into the
 * production ingress, and what arrived is read off the transcript file, because
 * the claim is that a person sees the message once. Only the network is
 * replaced, by a transport that replays what a host would send.
 */

import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer, resolveImportedA2aTarget, type A2aImportedTarget } from "../service.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { getA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import type { A2aInboundEvent, A2aTransport } from "../transport/types.js";
import { readPlayerOneWireEnvelope, writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { a2aTaskKey } from "./correlation.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import { sendA2aConversationMessage } from "./outbound.js";
import { reconcileA2aExchange } from "./reconcile.js";
import type { A2aPublicTaskState } from "./task-state.js";

const LOCAL_AGENT = "acme-researcher";
const CHAT = `agent:${LOCAL_AGENT}:main`;
const PEER_TASK = "peer-task-1";
const AGENT_NAME = "Acme researcher";

let env: A2aTestEnvironment;
let peerContextId: string;
let fetchedTasks: number;
let resubscribed: number;

/** A frame's status, as the client reads one off a task or a status update. */
const status = (state: A2aPublicTaskState): A2aInboundEvent => ({
  kind: "task_status",
  peerTaskId: PEER_TASK,
  peerContextId,
  state,
});

/** The message a status update carried: the host's transcript entry id is its id. */
const message = (entryId: string, text: string): A2aInboundEvent => ({
  kind: "message",
  peerMessageId: entryId,
  peerContextId,
  peerTaskId: PEER_TASK,
  text,
  envelope: readPlayerOneWireEnvelope(
    writePlayerOneWireEnvelope({ author: { kind: "agent", displayName: AGENT_NAME }, contextId: peerContextId }),
  ),
});

/**
 * A host, as the client reports it.
 *
 * Its `stream` is the exchange as it ran: working, the agent's one send, then
 * the state it `ended` in. `afterwards` is what it replays when asked again
 * after that FINISHED task: its state, then every send since the task's mark,
 * the one already delivered included, each behind the state the task ended in.
 */
function hostThatFinished(ended: A2aPublicTaskState, afterwards: A2aInboundEvent[]): A2aTransport {
  return {
    send: async () => ({ status: "refused", reason: "peer_unreachable" }),
    stream: async (outgoing, onEvent) => {
      peerContextId = outgoing.correlation.peerContextId;
      for (const event of [status("working"), status("working"), message("entry-done", "all done"), status(ended)]) {
        onEvent(event);
      }
      return { status: "accepted", peerTaskId: PEER_TASK, taskState: ended };
    },
    fetchTask: async () => {
      fetchedTasks += 1;
      return { status: "found", task: { peerTaskId: PEER_TASK, peerContextId, state: ended } };
    },
    resubscribe: async (_params, onEvent) => {
      resubscribed += 1;
      for (const event of afterwards) {
        onEvent(event);
      }
      return { status: "accepted", peerTaskId: PEER_TASK, taskState: ended };
    },
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
  };
}

/** What the remote agent has said in this chat, oldest first, read off the file. */
function agentRows(): string[] {
  const { entry, storePath } = loadSessionEntry(CHAT);
  const transcriptPath = entry?.sessionId
    ? resolveTranscriptPath({ sessionId: entry.sessionId, storePath, sessionFile: entry.sessionFile })
    : undefined;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const rows: string[] = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const parsed = JSON.parse(line) as { message?: { role?: string; content?: unknown } };
    if (parsed.message?.role !== "assistant") {
      continue;
    }
    const content = parsed.message.content;
    rows.push(
      Array.isArray(content)
        ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
        : typeof content === "string"
          ? content
          : "",
    );
  }
  return rows;
}

async function setUpImport(): Promise<A2aImportedTarget> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "researcher",
    displayName: AGENT_NAME,
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: LOCAL_AGENT, grantId: grant.grantId });
  env.writeAgentsConfig([{ id: "wanda" }, { id: LOCAL_AGENT, runtime: { type: "a2a" } }]);
  const resolved = resolveImportedA2aTarget(LOCAL_AGENT);
  if (!resolved.ok) {
    throw new Error(`fixture could not resolve the import: ${resolved.reason}`);
  }
  return resolved.target;
}

/** One real exchange, run to its end by the production send. Answers the conversation. */
async function finishedExchange(transport: A2aTransport): Promise<A2aContext> {
  const target = await setUpImport();
  await new Promise<void>((resolve, reject) => {
    void sendA2aConversationMessage({
      sessionKey: CHAT,
      target,
      transport,
      text: "finish it",
      idempotencyKey: "key-finish-it",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      deps: { onSettled: () => resolve() },
    }).then((result) => {
      if (result.status !== "started") {
        reject(new Error(`the fixture's send was refused: ${result.reason}`));
      }
    }, reject);
  });
  const [context] = listA2aContextsForSession(CHAT);
  if (!context) {
    throw new Error("the send opened no conversation");
  }
  return context;
}

const pull = (context: A2aContext, transport: A2aTransport, receive?: typeof receiveA2aPeerMessage) =>
  reconcileA2aExchange({
    context,
    peerTaskId: PEER_TASK,
    messageId: `pull:${PEER_TASK}`,
    transport,
    publishedAgentName: AGENT_NAME,
    ...(receive ? { receive } : {}),
  });

/** The real ingress, with a note of every message id it was handed. */
function countingIngress(handed: string[], refuse?: string): typeof receiveA2aPeerMessage {
  return async (message, deps) => {
    handed.push(message.event.peerMessageId);
    if (message.event.peerMessageId === refuse) {
      throw new Error("the chat could not be written just now");
    }
    return await receiveA2aPeerMessage(message, deps);
  };
}

beforeEach(() => {
  peerContextId = "";
  fetchedTasks = 0;
  resubscribed = 0;
  env = createA2aTestEnvironment("a2a-reconcile-");
});

afterEach(() => {
  env.dispose();
});

describe("asking again after an exchange that has already finished", () => {
  it("takes every message sent since, behind a terminal status, while this instance's own row is terminal", async () => {
    const transport = hostThatFinished("completed", []);
    const context = await finishedExchange(transport);
    const taskKey = a2aTaskKey(context.grantId, PEER_TASK);
    // The controls: the exchange really ran, and really is over HERE.
    expect(agentRows()).toEqual(["all done"]);
    expect(getA2aTask(taskKey)?.state).toBe("completed");
    expect(resubscribed, "an exchange that finished was reconciled anyway").toBe(0);

    const late = hostThatFinished("completed", [
      status("completed"),
      status("completed"),
      message("entry-done", "all done"),
      status("completed"),
      message("entry-late-1", "the figures moved"),
      status("completed"),
      message("entry-late-2", "and the meeting is on Tuesday"),
    ]);
    const answer = await pull(context, late);

    // ASKED WHATEVER `tasks/get` SAID. A reconcile that stopped at a terminal
    // state would have read the late messages from nobody.
    expect(fetchedTasks).toBe(1);
    expect(resubscribed, "a finished exchange was not asked after").toBe(1);
    // Both late messages, in the host's order, and the one already delivered is
    // NOT here twice: its id is the host's entry id and the key leaves the task
    // out, so the same row arriving again is the same message.
    expect(agentRows()).toEqual(["all done", "the figures moved", "and the meeting is on Tuesday"]);
    expect(answer.state).toBe("finished");
    expect(getA2aTask(taskKey)?.state).toBe("completed");
  });

  it("appends each once across a poke's pull and the pull after it, which replays them all", async () => {
    const context = await finishedExchange(hostThatFinished("completed", []));
    const late = hostThatFinished("completed", [
      status("completed"),
      status("completed"),
      message("entry-done", "all done"),
      status("completed"),
      message("entry-late-1", "the figures moved"),
    ]);

    await pull(context, late);
    await pull(context, late);

    expect(resubscribed).toBe(2);
    expect(agentRows(), "a replayed send was appended twice").toEqual(["all done", "the figures moved"]);
  });

  /**
   * THE REPLAY NO LONGER LEANS ON THE SCAN. A pull of a finished task is
   * answered with that task's own sends beside anything new, and until now
   * every one of them went back through the ingress, whose "already here" is a
   * scan of the chat's last megabyte: a chat that had grown past it took the
   * answer twice. This instance remembers what it took, exactly, and hands
   * the ingress only what it has not. `{tclate}` named it.
   */
  it("hands the ingress none of the replies it has already taken when a pull replays them", async () => {
    const context = await finishedExchange(hostThatFinished("completed", []));
    const handed: string[] = [];

    await pull(
      context,
      hostThatFinished("completed", [
        status("completed"),
        message("entry-done", "all done"),
        status("completed"),
        message("entry-late-1", "the figures moved"),
      ]),
      countingIngress(handed),
    );

    expect(handed, "a reply this instance already had went to the ingress again").toEqual(["entry-late-1"]);
    expect(agentRows()).toEqual(["all done", "the figures moved"]);
  });

  it("still hands over a reply that never made it into the chat, on the pull after", async () => {
    const context = await finishedExchange(hostThatFinished("completed", []));
    const replay = hostThatFinished("completed", [
      status("completed"),
      message("entry-done", "all done"),
      status("completed"),
      message("entry-late-1", "the figures moved"),
    ]);
    const first: string[] = [];
    const answer = await pull(context, replay, countingIngress(first, "entry-late-1"));
    expect(answer.state).toBe("unknown");
    expect(agentRows()).toEqual(["all done"]);

    // Only what was recorded as taken is skipped, so the one that failed is
    // asked for again and arrives.
    const second: string[] = [];
    await pull(context, replay, countingIngress(second));
    expect(second).toEqual(["entry-late-1"]);
    expect(agentRows()).toEqual(["all done", "the figures moved"]);
  });

  it("leaves a `canceled` exchange canceled, and still takes what was sent after it", async () => {
    const context = await finishedExchange(hostThatFinished("canceled", []));
    const taskKey = a2aTaskKey(context.grantId, PEER_TASK);
    expect(getA2aTask(taskKey)?.state).toBe("canceled");

    const answer = await pull(
      context,
      hostThatFinished("canceled", [status("canceled"), status("canceled"), message("entry-late-1", "one more thing")]),
    );

    expect(agentRows()).toEqual(["all done", "one more thing"]);
    expect(getA2aTask(taskKey)?.state).toBe("canceled");
    // `canceled` is what was asked for, so it reads as finished and not failed.
    expect(answer.state).toBe("finished");
  });

  it("would not be walked back by a frame that said `working`, which is the store's own rule", async () => {
    // The host never sends this for a finished task. It is here because the
    // rule that makes it harmless is the store's and not the wire's: an update
    // that carries no sequence may not move a task out of a terminal state, and
    // stream frames carry none. The message behind it still arrives.
    const context = await finishedExchange(hostThatFinished("completed", []));
    const taskKey = a2aTaskKey(context.grantId, PEER_TASK);

    await pull(
      context,
      hostThatFinished("completed", [status("working"), message("entry-late-1", "said behind the wrong state")]),
    );

    expect(getA2aTask(taskKey)?.state, "a finished exchange went back to running").toBe("completed");
    expect(agentRows()).toEqual(["all done", "said behind the wrong state"]);
  });
});
