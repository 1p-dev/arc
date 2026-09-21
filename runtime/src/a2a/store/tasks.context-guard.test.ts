/**
 * A task row belongs to ONE conversation, and the peer chooses the key.
 *
 * THE CASE THAT BITES is `leaves B's reply mark alone when A names B's task`.
 * `recordA2aTaskState` has always carried `WHERE context_key = excluded.context_key`
 * and says why in its own comment: a row is never updated by a conversation
 * that does not own it. Three writes were missing it -- `stampA2aTaskOrigin`
 * and `recordA2aTaskReplyMark`, which C1b added, and `markA2aTaskCancelRequested`,
 * which predates both and which the review did not list -- and the key they all
 * act on is `<grantId>:<peerTaskId>` where the peer chooses the task id.
 *
 * WHY IT IS REACHABLE RATHER THAN THEORETICAL. `deliver()` honours
 * `message.taskId` after nothing but a key-grammar check, and resolves the
 * conversation from `message.contextId` separately. So a peer holding two
 * hosted conversations under one grant sends `contextId: A, taskId: <B's id>`
 * and, without the guard, overwrites B's mark with one taken in A's chat. B's
 * next reconnect cannot find that mark on its own branch, resynchronises and
 * replays B's tail -- exactly the behaviour K5 exists to remove, on demand and
 * for free. On the importer's side the same shape puts A's delivery notices in
 * B's chat and hands A's device the right to stop B's turn.
 *
 * The harm is confined to one peer's own two conversations, which is why this
 * is not a leak. It is K5's guarantee, and K8's rule, made peer-revocable.
 * Found by the independent review of C1b (B2).
 *
 * REAL STORE, NO DOUBLES. The rows are written by the production store and read
 * back from it; what is under test is a SQL clause, and a double would be
 * testing the double.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import {
  getA2aTask,
  markA2aTaskCancelRequested,
  recordA2aTaskReplyMark,
  stampA2aTaskOrigin,
  touchA2aTask,
} from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";

const TASK = "task-b";

let env: A2aTestEnvironment;
let grantId: string;
/** Two hosted conversations under ONE grant, as one peer legitimately holds. */
let chatA: A2aContext;
let chatB: A2aContext;

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-context-guard-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "one peer" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "general" });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  grantId = grant.grantId;
  const open = async (peerContextId: string, sessionKey: string): Promise<A2aContext> =>
    await openA2aContext({
      grantId,
      role: "server",
      peerContextId,
      localSessionKey: sessionKey,
      localAgentId: "general",
      returnRoute: { delivery: { deliver: false } },
    });
  chatA = await open("ctx-a", "agent:general:a2a:chat-a");
  chatB = await open("ctx-b", "agent:general:a2a:chat-b");
  // The task belongs to B, and B alone, for the rest of this file.
  await touchA2aTask({ contextKey: chatB.contextKey, grantId, peerTaskId: TASK, initialState: "working" });
});

afterEach(() => {
  env.dispose();
});

describe("a task row is only ever written by the conversation that owns it", () => {
  it("leaves B's reply mark alone when A names B's task", () => {
    expect(getA2aTask(`${grantId}:${TASK}`)?.contextKey, "the fixture did not give the task to B").toBe(
      chatB.contextKey,
    );
  });

  it("refuses a reply mark taken in another conversation", async () => {
    await recordA2aTaskReplyMark({ taskKey: `${grantId}:${TASK}`, contextKey: chatB.contextKey, replyMark: "entry-b" });
    // The peer now sends `contextId: A, taskId: <B's id>`.
    const answered = await recordA2aTaskReplyMark({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatA.contextKey,
      replyMark: "entry-a",
    });

    expect(answered?.replyMark, "a mark taken in A's chat landed on B's row").toBe("entry-b");
    expect(getA2aTask(`${grantId}:${TASK}`)?.replyMark).toBe("entry-b");
    // And the row still names its owner, which is what a caller compares.
    expect(answered?.contextKey).toBe(chatB.contextKey);
  });

  it("refuses an origin stamp from another conversation", async () => {
    const answered = await stampA2aTaskOrigin({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatA.contextKey,
      sendIdempotencyKey: "idem-a",
      requesterDeviceId: "device-a",
    });

    expect(answered?.sendIdempotencyKey, "A's notice key landed on B's row").toBeUndefined();
    expect(answered?.requesterDeviceId, "A's device gained the right to stop B's turn").toBeUndefined();
  });

  it("refuses a cancellation request from another conversation", async () => {
    // THE THIRD WRITE, which the review's B2 did not list and which is reached
    // the same way: `cancelTask` stamps this from a task id the PEER chose. It
    // was invisible because nothing reads the column on a client-role row, and
    // that is precisely how the other two stayed invisible until the return arm
    // made them reachable (B1).
    const answered = await markA2aTaskCancelRequested({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatA.contextKey,
      now: () => 1_000,
    });

    expect(answered?.cancelRequestedAtMs, "A's cancellation landed on B's row").toBeUndefined();
  });

  // THE INVERSIONS. Without these the guard could be a clause that refuses
  // everything, and the suite would still be green.
  it("writes the mark when the owning conversation asks", async () => {
    const answered = await recordA2aTaskReplyMark({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatB.contextKey,
      replyMark: "entry-b",
    });
    expect(answered?.replyMark).toBe("entry-b");
  });

  it("records the cancellation when the owning conversation asks", async () => {
    const answered = await markA2aTaskCancelRequested({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatB.contextKey,
      now: () => 1_000,
    });
    expect(answered?.cancelRequestedAtMs).toBe(1_000);
  });

  it("writes the origin when the owning conversation asks, once", async () => {
    const first = await stampA2aTaskOrigin({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatB.contextKey,
      sendIdempotencyKey: "idem-b",
      requesterDeviceId: "device-b",
    });
    expect(first?.sendIdempotencyKey).toBe("idem-b");
    expect(first?.requesterDeviceId).toBe("device-b");

    // Write-once still holds, and it holds for the OWNER too: the stamp belongs
    // to the message that opened the task.
    const second = await stampA2aTaskOrigin({
      taskKey: `${grantId}:${TASK}`,
      contextKey: chatB.contextKey,
      sendIdempotencyKey: "idem-second",
      requesterDeviceId: "device-second",
    });
    expect(second?.sendIdempotencyKey).toBe("idem-b");
    expect(second?.requesterDeviceId).toBe("device-b");
  });
});
