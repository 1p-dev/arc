/**
 * Who may stop a turn that is running on somebody else's machine.
 *
 * THE CASE THAT BITES is `refuses a second device the turn another device
 * started`. `chat.abort` calls the remote cancel BEFORE the local
 * `canRequesterAbortChatRun` and outside its branches, so until the requesting
 * device was recorded on the task row there was nothing to compare and one RPC
 * disagreed with itself: the same second device was refused the local abort by
 * design and allowed every remote one. The independent review of chunk C part 1
 * (K8) is what found the disagreement.
 *
 * ITS INVERSIONS ARE BESIDE IT, because a single-sided test pins the outcome
 * and not the reason: the owning device is allowed, an admin is allowed, a row
 * with nobody recorded is allowed (which is what the local rule answers for a
 * run with no owner, and what every row written before the column existed is),
 * and a caller with no requester at all is allowed, which is the platform's own
 * paths rather than a second person.
 *
 * REAL STORES, A RECORDING TRANSPORT. The grant, publication, conversation and
 * task rows are the production ones; only the network is replaced, by a
 * transport that records what it was asked to cancel -- which is also how the
 * refusal is shown to happen BEFORE the request, rather than being a filter on
 * the answer.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { getA2aTask, stampA2aTaskOrigin, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import type { A2aTransport } from "../transport/types.js";
import { cancelA2aDirectChatTurns, mayRequesterCancelA2aTask } from "./cancel.js";

const CHAT = "agent:acme-researcher:main";
const TASK = "peer-task-1";

let env: A2aTestEnvironment;
/** Every task the peer was actually asked to cancel. */
let cancelled: string[];

function recordingTransport(): A2aTransport {
  return {
    send: async () => ({ status: "refused", reason: "peer_unreachable" }),
    stream: async () => ({ status: "refused", reason: "peer_unreachable" }),
    resubscribe: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => ({ status: "unavailable", detail: "not used here" }),
    cancel: async (params: { peerTaskId: string }) => {
      cancelled.push(params.peerTaskId);
      return { status: "requested" as const };
    },
  } as unknown as A2aTransport;
}

async function outstandingExchange(requester?: { deviceId?: string; connId?: string }): Promise<A2aContext> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const grant = await createA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "client",
    peerContextId: "ctx-1",
    localSessionKey: CHAT,
    localAgentId: "acme-researcher",
    returnRoute: { delivery: { deliver: false } },
  });
  await touchA2aTask({
    contextKey: context.contextKey,
    grantId: context.grantId,
    peerTaskId: TASK,
    initialState: "working",
  });
  if (requester) {
    await stampA2aTaskOrigin({
      taskKey: `${context.grantId}:${TASK}`,
      contextKey: context.contextKey,
      sendIdempotencyKey: "idem-1",
      ...(requester.deviceId ? { requesterDeviceId: requester.deviceId } : {}),
      ...(requester.connId ? { requesterConnId: requester.connId } : {}),
    });
  }
  return context;
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-cancel-");
  cancelled = [];
});

afterEach(() => {
  env.dispose();
});

describe("stopping a remote turn, and who may", () => {
  it("refuses a second device the turn another device started", async () => {
    const context = await outstandingExchange({ deviceId: "device-a" });

    const summary = await cancelA2aDirectChatTurns({
      sessionKey: CHAT,
      requester: { deviceId: "device-b", connId: "conn-b" },
      transport: recordingTransport(),
    });

    expect(summary.notYours, "a second device stopped another device's remote turn").toBe(1);
    expect(summary.requested).toBe(0);
    // BEFORE THE NETWORK, not a filter on its answer: a requester who may not
    // stop this exchange must not even make the other instance spend a request.
    expect(cancelled, "the refusal happened after the cancel had already gone out").toEqual([]);
    // And nothing was recorded against the task either, so the row still says
    // what the exchange is actually doing.
    expect(getA2aTask(`${context.grantId}:${TASK}`)?.cancelRequestedAtMs).toBeUndefined();
  });

  it("lets the device that started it stop it", async () => {
    await outstandingExchange({ deviceId: "device-a" });

    const summary = await cancelA2aDirectChatTurns({
      sessionKey: CHAT,
      requester: { deviceId: "device-a", connId: "conn-anything" },
      transport: recordingTransport(),
    });

    expect(summary.requested).toBe(1);
    expect(summary.notYours).toBe(0);
    expect(cancelled).toEqual([TASK]);
  });

  it("lets the connection that started it stop it, when the device is not known", async () => {
    await outstandingExchange({ connId: "conn-a" });

    const summary = await cancelA2aDirectChatTurns({
      sessionKey: CHAT,
      requester: { connId: "conn-a" },
      transport: recordingTransport(),
    });

    expect(summary.requested).toBe(1);
    expect(cancelled).toEqual([TASK]);
  });

  it("lets an admin stop anything, exactly as the local rule does", async () => {
    await outstandingExchange({ deviceId: "device-a" });

    const summary = await cancelA2aDirectChatTurns({
      sessionKey: CHAT,
      requester: { deviceId: "device-b", isAdmin: true },
      transport: recordingTransport(),
    });

    expect(summary.requested).toBe(1);
    expect(cancelled).toEqual([TASK]);
  });

  it("allows a row with nobody recorded, which is every row from before the column", async () => {
    // The local rule answers the same way for a run with no owner. Refusing
    // here instead would break Stop for every exchange started before this
    // migration, which is a worse answer than the one the local rule gives.
    await outstandingExchange();

    const summary = await cancelA2aDirectChatTurns({
      sessionKey: CHAT,
      requester: { deviceId: "device-b" },
      transport: recordingTransport(),
    });

    expect(summary.requested).toBe(1);
    expect(cancelled).toEqual([TASK]);
  });

  it("allows a caller with no requester at all, which is the platform itself", async () => {
    await outstandingExchange({ deviceId: "device-a" });

    const summary = await cancelA2aDirectChatTurns({ sessionKey: CHAT, transport: recordingTransport() });

    expect(summary.requested).toBe(1);
    expect(cancelled).toEqual([TASK]);
  });
});

describe("the rule itself, stated once", () => {
  // Beside the rule rather than only behind a delivered cancel: what must not
  // regress is the DECISION, and a test that can only reach it through a
  // request that also has to succeed is a test about two things.
  it("answers the same five ways the local rule does", () => {
    const owned = { requesterDeviceId: "device-a", requesterConnId: "conn-a" };
    expect(mayRequesterCancelA2aTask({ task: owned, requester: { deviceId: "device-a" } })).toBe(true);
    expect(mayRequesterCancelA2aTask({ task: owned, requester: { connId: "conn-a" } })).toBe(true);
    expect(mayRequesterCancelA2aTask({ task: owned, requester: { deviceId: "device-b", isAdmin: true } })).toBe(true);
    expect(mayRequesterCancelA2aTask({ task: {}, requester: { deviceId: "device-b" } })).toBe(true);
    expect(mayRequesterCancelA2aTask({ task: owned, requester: { deviceId: "device-b", connId: "conn-b" } })).toBe(
      false,
    );
  });

  it("does not let an EMPTY requester field match a recorded one", () => {
    // A requester with no device must not satisfy a row that names one: an
    // undefined on both sides compares equal in the careless spelling of this,
    // and that would hand every connection without a device id the right to
    // stop every exchange.
    expect(mayRequesterCancelA2aTask({ task: { requesterDeviceId: "device-a" }, requester: {} })).toBe(false);
    expect(mayRequesterCancelA2aTask({ task: { requesterConnId: "conn-a" }, requester: {} })).toBe(false);
  });
});
