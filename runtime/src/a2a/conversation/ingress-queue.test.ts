import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The ingress against the REAL session-input queue, not a stub.
 *
 * `ingress.test.ts` supplies its own `deliverSessionInput`, which is the right
 * shape for asking what the ingress decides and the wrong shape for asking
 * whether the queue accepts what it decided. It cannot see either: every
 * accepted remote-peer message threw inside `normalizeDelivery` -- `steerMode:
 * "interrupt"` against an eligibility rule that admitted only system inputs and
 * `inter_session` provenance -- so the one path chunk A exists for was dead and
 * a green suite said nothing about it.
 *
 * So this file builds the gateway's own delivery service over a real queue
 * store and runs the ingress into it. Two collaborators at the edges are
 * doubled, and only those: `loadSessionEntry`, because a unit test has no
 * session store on disk, and `steerIntoActiveRun`, because a unit test has no pi
 * run -- and because whether a run is active is exactly the variable under test.
 * Everything between them is the product: `normalizeDelivery`, the eligibility
 * rule, the durable enqueue, the interrupt worker, the steer-or-queue decision,
 * the steer-source mapping and the run parameters an idle turn is dispatched
 * with.
 *
 * What the exact model-visible text says is pinned where it is built:
 * `agents/steering.test.ts` for the mid-turn header against a real run handle,
 * and `agents/pi-embedded-runner/team-chat-model-context.test.ts` for the idle
 * annotator. This file pins the join -- that the message and its author reach
 * both of them.
 */

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: () => {
    throw new Error("the a2a ingress must never reach the channel dispatcher");
  },
}));

const doubles = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  steerIntoActiveRun: vi.fn((_sessionId: string, _text: string, _opts?: Record<string, unknown>): boolean => false),
}));

vi.mock("../../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));

vi.mock("../../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/steering.js")>()),
  steerIntoActiveRun: doubles.steerIntoActiveRun,
}));

import { createGatewaySessionInputDeliveryService } from "../../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../../agents/session-input/types.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aInboundEvent } from "../transport/types.js";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_VERSION,
  readPlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import { clearA2aConversationObservers } from "./native-state.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

const REMOTE = createA2aTestKeys();

const AGENTS_CONFIG = {
  agents: {
    list: [
      { id: "wanda", default: true },
      { id: "acme-researcher", runtime: { type: "a2a" } },
    ],
  },
};

let env: A2aTestEnvironment;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let runTurn: ReturnType<typeof vi.fn>;

type Harness = {
  deliver: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  settle: () => Promise<void>;
  steers: Array<{ text: string; opts: Record<string, unknown> }>;
  runs: SubagentRunParams[];
};

function startService(): Harness {
  const steers: Array<{ text: string; opts: Record<string, unknown> }> = [];
  const runs: SubagentRunParams[] = [];
  runTurn = vi.fn(async (params: SubagentRunParams) => {
    runs.push(params);
    return { runId: `run-${runs.length}` };
  });
  doubles.steerIntoActiveRun.mockImplementation((_sessionId, text, opts = {}) => {
    steers.push({ text, opts });
    (opts.onQueued as (() => void) | undefined)?.();
    void (opts.onDrained as (() => void | Promise<void>) | undefined)?.();
    return true;
  });
  const started = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: runTurn as never,
  });
  started.start();
  service = started;
  return {
    deliver: async (params) => await started.deliver(params),
    settle: async () => {
      await started.drainNow();
      await started.waitForIdle();
    },
    steers,
    runs,
  };
}

/** No run is streaming: every interrupt falls back to an ordinary queued turn. */
function idleSession(): void {
  doubles.steerIntoActiveRun.mockImplementation(() => false);
}

function peerMessage(overrides: Partial<Extract<A2aInboundEvent, { kind: "message" }>> = {}) {
  return {
    kind: "message" as const,
    peerMessageId: "msg-1",
    peerContextId: "ctx-1",
    text: "the quarterly numbers are ready",
    envelope: readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "agent", displayName: "Rae" } },
    }),
    ...overrides,
  };
}

function fromHuman(name: string) {
  return readPlayerOneWireEnvelope({
    [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "human", displayName: name } },
  });
}

/** We published `wanda`; one peer holds an approved export grant for it. */
async function setUpPublished() {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "wanda" });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  env.writeAgentsConfig(AGENTS_CONFIG.agents.list);
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "ctx-1",
    localSessionKey: "agent:wanda:main",
    localAgentId: "wanda",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { peer, grant, context };
}

/** We imported `acme-researcher`; its own chat is a direct chat with it. */
async function setUpImportedDirectChat() {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
  env.writeAgentsConfig(AGENTS_CONFIG.agents.list);
  await openA2aContext({
    grantId: grant.grantId,
    role: "client",
    peerContextId: "ctx-1",
    localSessionKey: "agent:acme-researcher:main",
    localAgentId: "acme-researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { grant };
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-ingress-queue-");
  doubles.loadSessionEntry.mockImplementation((sessionKey: string) => ({
    cfg: AGENTS_CONFIG,
    entry: { sessionId: `session-for-${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }));
});

afterEach(() => {
  service?.stop();
  service = undefined;
  clearA2aConversationObservers();
  doubles.loadSessionEntry.mockReset();
  doubles.steerIntoActiveRun.mockReset();
  env.dispose();
});

describe("a peer's message through the real session-input queue", () => {
  it("interrupts an active run for a remote human and for a remote agent", async () => {
    const { grant } = await setUpPublished();
    const harness = startService();

    const human = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ peerMessageId: "msg-human", envelope: fromHuman("Dana") }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    const agent = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ peerMessageId: "msg-agent" }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    await harness.settle();

    // The whole point: no throw, and the queue took both.
    expect(human.state).toMatchObject({ status: "delivered" });
    expect(agent.state).toMatchObject({ status: "delivered" });
    expect(harness.steers).toHaveLength(2);
    expect(harness.runs).toEqual([]);
    for (const steer of harness.steers) {
      // Never "user": a peer's words are not the local operator's.
      expect(steer.opts.source).toBe("remote_peer");
      expect((steer.opts.inputProvenance as { kind?: unknown } | undefined)?.kind).toBe("remote_peer");
    }
    const authors = harness.steers.map(
      (steer) => (steer.opts.inputProvenance as { remoteAuthor?: unknown } | undefined)?.remoteAuthor,
    );
    expect(authors[0]).toMatchObject({ kind: "human", displayName: "Dana" });
    expect(authors[1]).toMatchObject({ kind: "agent", displayName: "Rae" });
  });

  it("starts a turn on an idle chat for a remote human and for a remote agent", async () => {
    const { grant } = await setUpPublished();
    const harness = startService();
    idleSession();

    const human = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ peerMessageId: "msg-human", envelope: fromHuman("Dana") }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    await harness.settle();
    const agent = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ peerMessageId: "msg-agent" }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    await harness.settle();

    expect(human.state).toMatchObject({ status: "delivered" });
    expect(agent.state).toMatchObject({ status: "delivered" });
    expect(harness.runs).toHaveLength(2);
    expect(harness.runs.map((run) => run.sessionKey)).toEqual(["agent:wanda:main", "agent:wanda:main"]);
    expect(harness.runs.map((run) => run.message)).toEqual([
      "the quarterly numbers are ready",
      "the quarterly numbers are ready",
    ]);
    // The author rides the provenance, which is what the run persists and what
    // the provider-boundary annotator reads back on every later request.
    expect(harness.runs[0]?.inputProvenance).toMatchObject({
      kind: "remote_peer",
      remoteAuthor: { kind: "human", displayName: "Dana" },
    });
    expect(harness.runs[1]?.inputProvenance).toMatchObject({
      kind: "remote_peer",
      remoteAuthor: { kind: "agent", displayName: "Rae" },
    });
  });

  it("refuses a message over the inline limit with a token, and keeps the conversation", async () => {
    const { grant, context } = await setUpPublished();
    const harness = startService();

    const outcome = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ text: "x".repeat(31 * 1024) }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    await harness.settle();

    // The limit is the platform's own `INLINE_USER_TURN_LIMIT_BYTES`, 30 KiB,
    // which every local turn is held to; it used to escape this path as an
    // unhandled throw.
    expect(outcome.state).toMatchObject({ status: "refused", reason: "message_too_large" });
    expect(harness.steers).toEqual([]);
    expect(harness.runs).toEqual([]);
    expect(
      getPlayerOneDb().prepare("SELECT state FROM a2a_contexts WHERE context_key = ?").get(context.contextKey),
    ).toEqual({ state: "active" });
  });

  it("queues a remote agent's own reply nowhere, because a projection is not input", async () => {
    const { grant } = await setUpImportedDirectChat();
    const harness = startService();

    const outcome = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ text: "here they are" }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: harness.deliver },
    );
    await harness.settle();

    expect(outcome.disposition).toBe("projection");
    expect(harness.steers).toEqual([]);
    expect(harness.runs).toEqual([]);
    expect(getPlayerOneDb().prepare("SELECT count(*) AS n FROM session_input_queue").get()).toEqual({ n: 0 });
  });
});
