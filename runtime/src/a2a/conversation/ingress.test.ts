import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * If anything on this path ever reaches the channel dispatcher, this throws.
 *
 * That is the flow-claim hazard in one line: `dispatchInboundMessage` returns
 * BEFORE agent dispatch when a flow's `inbound_claim` hook reports handled, so an
 * accepted shared-chat message routed through it can be swallowed by a flow
 * declaring `handling: handle`. The ingress must not go near it, and a mock that
 * throws proves that for the whole loaded graph rather than for one call site.
 */
vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: () => {
    throw new Error("the a2a ingress must never reach the channel dispatcher");
  },
}));

/**
 * The one edge a unit test cannot have: a session store on disk.
 *
 * Everything past it is product. The projection branch writes the remote
 * agent's reply through the real `appendAssistantTranscriptMessage` into the
 * real transcript this file creates, so the reflection case below asserts both
 * halves of the rule -- nothing was queued, AND the reply became a transcript
 * row -- rather than only the half that is an absence.
 */
const sessionDouble = vi.hoisted(() => ({ loadSessionEntry: vi.fn() }));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: sessionDouble.loadSessionEntry,
}));

import fs from "node:fs";
import path from "node:path";
import { resolveAgentLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import {
  SessionInputTargetNotFoundError,
  type DeliverSessionInputParams,
  type DeliverSessionInputResult,
} from "../../agents/session-input/types.js";
import { createSessionTranscriptHeader } from "../../config/sessions.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../../flowdown/runtime/contact-avatar-key.js";
import { CONNECTIONS_LIST_ID, getContact, listContacts } from "../../flowdown/runtime/contacts.js";
import { validateAgentParams } from "../../gateway/protocol/index.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { buildVisitorRemoteAuthor } from "../../sessions/remote-author.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_SHARED_AVATAR_TYPES, findA2aSharedAvatar, findA2aSharedAvatarPath } from "../profile/avatar-store.js";
import { storeImportedAgentPicture } from "../profile/imported-agent-picture.js";
import { resetA2aPeerPictureMemory } from "../profile/peer-picture.js";
import { ensureSelfA2aPeer } from "../service.js";
import { mintA2aShareToken } from "../share-token.js";
import { advanceA2aContextChain, getA2aContext, openA2aContext } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aInboundEvent } from "../transport/types.js";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_VERSION,
  readPlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { a2aContextKey } from "./correlation.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import {
  clearA2aConversationObservers,
  registerA2aConversationObserver,
  setA2aObserverFailureLogger,
} from "./native-state.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

/**
 * A peer's message, and what this instance does with it.
 *
 * The case that BITES is `does not submit a remote reply back as a prompt`. In a
 * direct chat with an imported agent the chat's agent IS the remote one, so an
 * inbound message is that agent's own answer. Deliver it as input and the queue
 * starts a turn for an agent that runs elsewhere, whose output goes straight back
 * out as a fresh prompt: a loop that costs both instances a model call per hop
 * and looks, from either transcript, like a conversation.
 *
 * The pins around it are the ways an accepted message can go wrong in the other
 * direction: an unknown context that creates a chat, a late message that
 * recreates a deleted one, a revoked grant that keeps talking, a retry that wakes
 * the agent twice, wording that decides whether an agent runs, and a reply that
 * escapes the grant and the chat it belongs to.
 */

const REMOTE = createA2aTestKeys();
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const OTHER = createA2aTestKeys();

let env: A2aTestEnvironment;
let delivered: DeliverSessionInputParams[];

function fakeDeliver(result: Partial<DeliverSessionInputResult> = {}) {
  return async (params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => {
    delivered.push(params);
    return { deliveryId: `delivery-${delivered.length}`, status: "queued", ...result };
  };
}

function peerMessage(overrides: Partial<Extract<A2aInboundEvent, { kind: "message" }>> = {}) {
  const envelope = readPlayerOneWireEnvelope({
    [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "agent", displayName: "Rae" } },
  });
  return {
    kind: "message" as const,
    peerMessageId: "msg-1",
    peerContextId: "ctx-1",
    text: "the quarterly numbers are ready",
    envelope,
    ...overrides,
  };
}

/** We published `wanda`; one peer holds an approved export grant for it. */
async function setUpPublished(options?: { sandbox?: boolean; agentId?: string; returnOrigin?: string }) {
  const agentId = options?.agentId ?? "wanda";
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: agentId });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    ...(options?.returnOrigin ? { returnOrigin: options.returnOrigin } : {}),
  });
  env.writeAgentsConfig([
    { id: agentId, ...(options?.sandbox ? { sandbox: { mode: "docker" } } : {}) },
    { id: "acme-researcher", runtime: { type: "a2a" } },
  ]);
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "ctx-1",
    localSessionKey: `agent:${agentId}:main`,
    localAgentId: agentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { peer, publication, grant, context };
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
  env.writeAgentsConfig([{ id: "wanda" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "client",
    peerContextId: "ctx-1",
    localSessionKey: "agent:acme-researcher:main",
    localAgentId: "acme-researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { peer, publication, grant, context };
}

/** The direct chat's real transcript, rewritten fresh for every case. */
let projectionTranscript: string;

function projectedAssistantTexts(): string[] {
  if (!fs.existsSync(projectionTranscript)) {
    return [];
  }
  return fs
    .readFileSync(projectionTranscript, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
    .filter((row) => row.type === "message" && row.message?.role === "assistant")
    .map((row) => {
      const content = row.message?.content as Array<{ type: string; text: string }> | undefined;
      return content?.[0]?.text ?? "";
    });
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-ingress-");
  delivered = [];
  projectionTranscript = path.join(env.directory, "projection-session.jsonl");
  fs.writeFileSync(
    projectionTranscript,
    `${JSON.stringify(createSessionTranscriptHeader({ sessionId: "projection-session" }))}\n`,
    "utf8",
  );
  sessionDouble.loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: path.join(env.directory, "sessions.json"),
    entry: { sessionId: "projection-session", sessionFile: projectionTranscript },
    canonicalKey: "agent:acme-researcher:main",
  });
});

afterEach(() => {
  clearA2aConversationObservers();
  setA2aObserverFailureLogger(null);
  closeOrchestrationDb();
  env.dispose();
});

describe("receiving a peer's message", () => {
  // THE ONE THAT BITES.
  it("does not submit a remote reply back as a prompt", async () => {
    const { grant } = await setUpImportedDirectChat();
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ text: "here they are" }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.disposition).toBe("projection");
    expect(outcome.state).toEqual({ status: "accepted" });
    expect(outcome.correlation.kind).toBe("run_output");
    // Nothing was queued, so nothing starts a turn, so nothing goes back out.
    expect(delivered).toEqual([]);
    // And it did not vanish: it is the remote agent's own assistant row, in
    // that agent's chat, written through the real transcript writer.
    expect(projectedAssistantTexts()).toEqual(["here they are"]);
  });

  it("appends the projected reply once when a peer retries it", async () => {
    const { grant } = await setUpImportedDirectChat();
    const event = peerMessage({ text: "here they are" });
    const first = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event, publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    const retry = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event, publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );

    expect(first.state).toEqual({ status: "accepted" });
    // The peer never saw our acknowledgement and sent the same message id
    // again. The correlation key is the idempotency key, so the chat gains
    // nothing and the peer is told it was a duplicate.
    expect(retry.state).toMatchObject({ status: "duplicate" });
    expect(projectedAssistantTexts()).toEqual(["here they are"]);
    expect(delivered).toEqual([]);
  });

  it("ends the conversation when the direct chat's session has gone", async () => {
    const { grant } = await setUpImportedDirectChat();
    sessionDouble.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: undefined,
      entry: undefined,
      canonicalKey: "agent:acme-researcher:main",
    });
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ text: "late" }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    // A late reply into a chat that is gone is refused, and refused terminally,
    // the same way the input path treats a missing session. It never recreates
    // the chat and it never writes a detached transcript.
    expect(outcome.state).toMatchObject({ status: "refused", reason: "chat_deleted" });
    expect(projectedAssistantTexts()).toEqual([]);
  });

  it("wakes a local agent through the queue, whatever the author and whatever the wording", async () => {
    const { grant } = await setUpPublished();
    const humanEnvelope = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: { v: A2A_PLAYER_ONE_WIRE_VERSION, author: { kind: "human", displayName: "Dana" } },
    });
    // Wording that reads as addressed to a person, which must not suppress
    // delivery: the operator rejected language-based recipient inference, and
    // nothing on this path looks at the text.
    const fromHuman = await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({
          peerMessageId: "msg-human",
          text: "Dana, can you ask your operator to look at this? Not for the agent.",
          envelope: humanEnvelope,
        }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: fakeDeliver() },
    );
    const fromAgent = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ peerMessageId: "msg-agent" }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );

    expect(fromHuman.disposition).toBe("input");
    expect(fromAgent.disposition).toBe("input");
    expect(fromHuman.author).toEqual({ kind: "human", displayName: "Dana" });
    expect(fromAgent.author).toEqual({ kind: "agent", displayName: "Rae" });
    // And the author is on the delivery, not only in the outcome: without it
    // both the model and the chat read a peer's words as the operator's.
    const authors = delivered.map((params) =>
      params.input.kind === "user" ? params.input.inputProvenance?.remoteAuthor : undefined,
    );
    expect(authors[0]).toMatchObject({ kind: "human", displayName: "Dana" });
    expect(authors[1]).toMatchObject({ kind: "agent", displayName: "Rae" });
    // Namespaced to the connection that vouched for it, and never to a peer's
    // own claim: the peer id comes from the grant, not from the envelope.
    expect(new Set(authors.map((author) => author?.peerId)).size).toBe(1);
    expect(delivered).toHaveLength(2);
    for (const params of delivered) {
      expect(params.sessionKey).toBe("agent:wanda:main");
      // `interrupt` is the whole of "steer an active run, start an idle one":
      // the queue joins a running turn at its next safe boundary and starts one
      // when the chat is idle, so the caller never decides which.
      expect(params.steerMode).toBe("interrupt");
      expect(params.input.kind).toBe("user");
      expect(params.input.kind === "user" ? params.input.inputProvenance : undefined).toMatchObject({
        kind: "remote_peer",
        sourceChannel: "a2a",
        sourceTool: "a2a-adapter",
        continuationId: a2aContextKey(grant.grantId, "ctx-1"),
      });
    }
    // AND IT SURVIVES THE DISPATCH, which is the half this file could not see.
    // An idle target's turn is STARTED by re-entering the gateway's `agent`
    // method in process, and that method validates its params against the wire
    // schema. While `remoteAuthor` was absent from `InputProvenanceSchema`,
    // every delivery this file builds was refused with
    // `unexpected property 'remoteAuthor'` and dead-lettered after three
    // attempts -- on a real instance, with this file green, because the queue
    // here is real and the thing that rejects was not in the test. The steer
    // path never validates, so only a message reaching an IDLE agent died,
    // which is every first message of a conversation.
    for (const params of delivered) {
      const provenance = params.input.kind === "user" ? params.input.inputProvenance : undefined;
      const valid = validateAgentParams({
        message: "irrelevant",
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        ...(provenance ? { inputProvenance: provenance } : {}),
      });
      expect(valid, JSON.stringify(validateAgentParams.errors)).toBe(true);
    }
    // Two messages, two keys. One message, one key.
    expect(new Set(delivered.map((params) => params.idempotencyKey)).size).toBe(2);
  });

  it("wakes the agent once when the transport retries one delivered message", async () => {
    const { grant } = await setUpPublished();
    // The real queue store, so the pin is the durable UNIQUE that survives a
    // restart rather than a fake that agrees with me.
    const store = createSessionInputQueueStore(getPlayerOneDb());
    const deliverThroughQueue = async (params: DeliverSessionInputParams) => {
      delivered.push(params);
      return store.enqueue(params);
    };
    const first = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: deliverThroughQueue },
    );
    const retry = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: deliverThroughQueue },
    );
    expect(first.state).toMatchObject({ status: "delivered" });
    expect(retry.state).toMatchObject({ status: "duplicate" });
    expect(delivered[0]?.idempotencyKey).toBe(delivered[1]?.idempotencyKey);
    const queued = getPlayerOneDb()
      .prepare("SELECT count(*) AS n FROM session_input_queue WHERE session_key = ?")
      .get("agent:wanda:main");
    expect(queued).toEqual({ n: 1 });
  });

  it("refuses an id it cannot key on rather than throwing at the route", async () => {
    const { grant } = await setUpPublished();
    for (const event of [peerMessage({ peerContextId: "  " }), peerMessage({ peerMessageId: "" })]) {
      const outcome = await receiveA2aPeerMessage(
        { grantId: grant.grantId, event, publishedAgentName: "Rae" },
        { deliverSessionInput: fakeDeliver() },
      );
      expect(outcome.state).toMatchObject({ status: "refused", reason: "unknown_context" });
    }
    expect(delivered).toEqual([]);
  });

  it("refuses when the peer's envelope names a different conversation from the one it addressed", async () => {
    const { grant } = await setUpPublished();
    const disagreeing = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "agent", displayName: "Rae" },
        contextId: "ctx-somewhere-else",
      },
    });
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ envelope: disagreeing }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    // The echo exists so a mismatch is visible rather than silent. Guessing
    // which of a sender's own two ids it meant is how a message lands in the
    // wrong chat.
    expect(outcome.state).toMatchObject({ status: "refused", reason: "unknown_context" });
    expect(delivered).toEqual([]);

    // An envelope that echoes the id it addressed is delivered as before, and
    // one that echoes nothing says nothing either way.
    const agreeing = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "agent", displayName: "Rae" },
        contextId: "ctx-1",
      },
    });
    const ok = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ envelope: agreeing }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(ok.state).toMatchObject({ status: "delivered" });
  });

  it("fails closed on a context it has no row for, and creates no chat", async () => {
    const { grant } = await setUpPublished();
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ peerContextId: "never-opened" }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.state).toEqual({ status: "refused", reason: "unknown_context" });
    expect(delivered).toEqual([]);
    expect(
      getPlayerOneDb().prepare("SELECT count(*) AS n FROM a2a_contexts WHERE peer_context_id = 'never-opened'").get(),
    ).toEqual({ n: 0 });
  });

  it("does not recreate a chat that has been deleted", async () => {
    const { grant, context } = await setUpPublished();
    const gone = async (params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => {
      delivered.push(params);
      // What the real queue throws when the chat's session record is gone.
      throw new SessionInputTargetNotFoundError();
    };
    const late = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: gone },
    );
    expect(late.state).toMatchObject({ status: "refused", reason: "chat_deleted" });
    expect(delivered).toHaveLength(1);

    // The row now says so, so the next late message refuses without touching
    // the session store at all.
    const later = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ peerMessageId: "msg-2" }), publishedAgentName: "Rae" },
      { deliverSessionInput: gone },
    );
    expect(later.state).toEqual({ status: "refused", reason: "chat_deleted" });
    expect(delivered).toHaveLength(1);
    expect(
      getPlayerOneDb().prepare("SELECT state FROM a2a_contexts WHERE context_key = ?").get(context.contextKey),
    ).toEqual({ state: "deleted" });
  });

  it("refuses without ending the conversation when the agent is momentarily unusable", async () => {
    const { grant, context } = await setUpPublished();
    const unregistered = async (params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => {
      delivered.push(params);
      // What the real queue throws when the chat is there and its agent is not.
      throw new SessionInputTargetNotFoundError('target agent "wanda" is no longer registered', "agent_unavailable");
    };
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: unregistered },
    );

    // The token that already existed for this exact cause, and nothing else.
    expect(outcome.state).toMatchObject({ status: "refused", reason: "unknown_target" });
    // The conversation is intact: a registration that comes back makes it
    // usable again, so ending it here would destroy a live conversation over a
    // config reload.
    expect(
      getPlayerOneDb().prepare("SELECT state FROM a2a_contexts WHERE context_key = ?").get(context.contextKey),
    ).toEqual({ state: "active" });

    // And it keeps refusing rather than latching: the next message tries again.
    await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ peerMessageId: "msg-2" }), publishedAgentName: "Rae" },
      { deliverSessionInput: unregistered },
    );
    expect(delivered).toHaveLength(2);
  });

  it("tells the truth on the next exchange after a revocation", async () => {
    const { grant } = await setUpPublished();
    await revokeA2aGrant(grant.grantId);
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.state).toEqual({ status: "refused", reason: "grant_revoked" });
    expect(delivered).toEqual([]);
  });

  it("marks the grant's conversations revoked in the same operator action", async () => {
    const { grant, context } = await setUpPublished();
    expect(
      getPlayerOneDb().prepare("SELECT state FROM a2a_contexts WHERE context_key = ?").get(context.contextKey),
    ).toEqual({ state: "active" });

    await revokeA2aGrant(grant.grantId);

    // Not on the next exchange, and not on a sweep somebody remembers to run:
    // the row an operator reads says revoked as soon as the grant does.
    expect(
      getPlayerOneDb().prepare("SELECT state FROM a2a_contexts WHERE context_key = ?").get(context.contextKey),
    ).toEqual({ state: "revoked" });

    // And the refusal now comes off the conversation itself, before the grant
    // is even looked at.
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.state).toEqual({ status: "refused", reason: "grant_revoked" });
  });

  it("keeps a return inside the grant and the chat it arrived on", async () => {
    // Two approved grants with two chats, and a peer that names the same
    // context and message ids on both.
    const { grant: ours } = await setUpPublished();
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const otherPeer = await upsertA2aPeer({ publicKey: OTHER.publicKey, label: "other" });
    const secondPublication = await upsertA2aPublishedAgent({
      hostPeerId: self.peer.peerId,
      hostAgentId: "planner",
    });
    const theirs = await createA2aGrant({
      direction: "export",
      granteePeerId: otherPeer.peerId,
      publicationId: secondPublication.publicationId,
      state: "active",
    });
    env.writeAgentsConfig([{ id: "wanda" }, { id: "planner" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
    await openA2aContext({
      grantId: theirs.grantId,
      role: "server",
      peerContextId: "ctx-1",
      localSessionKey: "agent:planner:main",
      localAgentId: "planner",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    await receiveA2aPeerMessage(
      { grantId: ours.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    await receiveA2aPeerMessage(
      { grantId: theirs.grantId, event: peerMessage(), publishedAgentName: "Pat" },
      { deliverSessionInput: fakeDeliver() },
    );

    expect(delivered.map((params) => params.sessionKey)).toEqual(["agent:wanda:main", "agent:planner:main"]);
    expect(delivered[0]?.idempotencyKey).not.toBe(delivered[1]?.idempotencyKey);

    // And revoking one says nothing about the other.
    await revokeA2aGrant(ours.grantId);
    const refused = await receiveA2aPeerMessage(
      { grantId: ours.grantId, event: peerMessage({ peerMessageId: "msg-2" }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    const allowed = await receiveA2aPeerMessage(
      { grantId: theirs.grantId, event: peerMessage({ peerMessageId: "msg-2" }), publishedAgentName: "Pat" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(refused.state).toEqual({ status: "refused", reason: "grant_revoked" });
    expect(allowed.state).toMatchObject({ status: "delivered" });
  });

  it("delivers to a published sandboxed agent and leaves its sandbox exactly as it was", async () => {
    // `docs/architecture.md` wants a sandboxed published agent to have an
    // authorised external ingress rather than a hole in the guard. The ingress
    // never calls `checkAgentChatTargetAccess`, which is the LOCAL teammate
    // guard and is untouched by this lane, and the agent's principal is still
    // the jail's.
    const { grant } = await setUpPublished({ sandbox: true });
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.state).toMatchObject({ status: "delivered" });
    expect(resolveAgentLocalResourcePrincipal("wanda")).toBe("sandboxed");
  });

  /**
   * THE HOST LEARNS THE ASKING AGENT'S FACE. Before this, a message from the
   * other side was drawn with a generated stand-in because nothing ever set
   * `avatarRef`. The fetch is a double (`profile/peer-picture.test.ts` runs
   * the real pipeline); what is pinned here is that the ingress asks it with
   * the connection's own origin, writes the copy, and puts the LOCAL path on
   * the row -- and that a second message asks nobody.
   */
  it("imports a speaking agent's picture once and puts the local copy on the row", async () => {
    resetA2aPeerPictureMemory();
    const { grant } = await setUpPublished({ returnOrigin: "https://asker.example" });
    const withPicture = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "agent", displayName: "Rae", avatarPath: "/__avatars__/rae" },
      },
    });
    const urls: string[] = [];
    const peerPicture = {
      fetchPicture: async (params: { url: string }) => {
        urls.push(params.url);
        return { ok: true as const, picture: { bytes: ONE_PIXEL_PNG, type: A2A_SHARED_AVATAR_TYPES[0] } };
      },
    };
    for (const peerMessageId of ["msg-face-1", "msg-face-2"]) {
      await receiveA2aPeerMessage(
        {
          grantId: grant.grantId,
          event: peerMessage({ peerMessageId, envelope: withPicture }),
          publishedAgentName: "Rae",
        },
        { deliverSessionInput: fakeDeliver(), peerPicture },
      );
    }

    expect(urls, "the picture was not fetched exactly once").toEqual(["https://asker.example/__avatars__/rae"]);
    const refs = delivered.map((params) =>
      params.input.kind === "user" ? params.input.inputProvenance?.remoteAuthor?.avatarRef : undefined,
    );
    expect(refs[0]).toMatch(/^\/__avatars__\/shared\/peer-[0-9a-f]{40}\?v=/);
    expect(refs[1], "a later row lost the face").toBe(refs[0]);
    // The row carries the path the store serves, and the store has the bytes.
    const key = /\/shared\/([^?]+)/.exec(refs[0] ?? "")?.[1] ?? "";
    expect(findA2aSharedAvatar(key)).not.toBeNull();
    // The contact they are filed under wears the same face, so the People &
    // agents tab and a chat with no row picture draw it too.
    expect(listContacts({ listId: CONNECTIONS_LIST_ID }).map((contact) => contact.avatarRef)).toEqual([refs[0]]);
    resetA2aPeerPictureMemory();
  });

  /**
   * THE ASKING SIDE'S OPERATOR BRINGS THEIR FACE TOO (operator ruling,
   * 2026-09-23). A person's author block now names where their instance serves
   * their card's picture; the host imports it through the same pipeline, once,
   * and files it on that person's contact.
   */
  it("imports a speaking person's picture once and files it on their contact", async () => {
    resetA2aPeerPictureMemory();
    const { grant } = await setUpPublished({ returnOrigin: "https://asker.example" });
    const path = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567";
    const fromPerson = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "human", displayName: "Ada Example", avatarPath: path },
      },
    });
    const urls: string[] = [];
    const peerPicture = {
      fetchPicture: async (params: { url: string }) => {
        urls.push(params.url);
        return { ok: true as const, picture: { bytes: ONE_PIXEL_PNG, type: A2A_SHARED_AVATAR_TYPES[0] } };
      },
    };
    for (const peerMessageId of ["msg-person-1", "msg-person-2"]) {
      await receiveA2aPeerMessage(
        {
          grantId: grant.grantId,
          event: peerMessage({ peerMessageId, envelope: fromPerson }),
          publishedAgentName: "Rae",
        },
        { deliverSessionInput: fakeDeliver(), peerPicture },
      );
    }
    expect(urls).toEqual([`https://asker.example${path}`]);
    const authors = delivered.map((params) =>
      params.input.kind === "user" ? params.input.inputProvenance?.remoteAuthor : undefined,
    );
    expect(authors[0]).toMatchObject({ kind: "human", displayName: "Ada Example" });
    expect(authors[0]?.avatarRef).toMatch(/^\/__avatars__\/shared\/peer-[0-9a-f]{40}\?v=/);
    const contacts = listContacts({ listId: CONNECTIONS_LIST_ID });
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ isAgent: false, avatarRef: authors[0]?.avatarRef });
    resetA2aPeerPictureMemory();
  });

  /**
   * THE IMPORTING SIDE WEARS THE FACE IT ALREADY KEEPS. A local agent asked
   * an imported one with `teammate`, and the reply comes back into the LOCAL
   * agent's chat as a remote author. The imported agent's picture lives on its
   * contact card (operator ruling, 2026-10-27; `profile/imported-agent-picture.ts`):
   * stored under the CARD's key, never its local id, and named by the card's
   * `avatarRef`, which the roster already draws it from. So the row points at
   * that same served path and nothing is fetched.
   */
  describe("a reply from an imported agent into a local agent's chat", () => {
    async function setUpTeammateReply(shareCard?: { cardUrl: string; shareToken: string }) {
      const self = await ensureSelfA2aPeer();
      if (!self.ok) {
        throw new Error("self peer unavailable");
      }
      const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
      const publication = await upsertA2aPublishedAgent({
        hostPeerId: peer.peerId,
        hostAgentId: "researcher",
        ...shareCard,
      });
      const grant = await createA2aGrant({
        direction: "import",
        granteePeerId: self.peer.peerId,
        publicationId: publication.publicationId,
        state: "active",
      });
      await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
      env.writeAgentsConfig([{ id: "wanda" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
      // The `external` card the registration makes once the import is mapped
      // (`pairing/register-imported.ts`): the one home of its name and picture.
      const card = ensureAgentCard({ agentId: "acme-researcher", name: "Researcher", kind: "external" });
      // The CALLER's chat: a local agent's, which is what makes this the input
      // arm rather than the imported agent's own direct chat.
      await openA2aContext({
        grantId: grant.grantId,
        role: "client",
        peerContextId: "ctx-1",
        localSessionKey: "agent:wanda:main",
        localAgentId: "wanda",
        returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      });
      return { grant, card: { id: card.id, key: contactAvatarKey(card.id) } };
    }

    /** The picture the share card arrived with, filed on the card the way a claim files it (`pairing/outgoing.ts`). */
    async function storeShareCardPicture(version?: string) {
      await storeImportedAgentPicture({
        localAgentId: "acme-researcher",
        picture: { bytes: ONE_PIXEL_PNG, type: A2A_SHARED_AVATAR_TYPES[0], ...(version ? { version } : {}) },
      });
    }

    const noFetch = {
      fetchPicture: async () => {
        throw new Error("the importing side fetched a picture it already keeps");
      },
    };

    function deliveredAuthor() {
      const input = delivered[0]?.input;
      return input?.kind === "user" ? input.inputProvenance?.remoteAuthor : undefined;
    }

    it("carries the local path of the picture its card keeps", async () => {
      const { grant, card } = await setUpTeammateReply();
      await storeShareCardPicture();
      // On the card, as the peer's, under the card's key and not the local id.
      expect(getContact(card.id)).toMatchObject({ avatarSource: "peer" });
      expect(findA2aSharedAvatar("acme-researcher")).toBeNull();
      const outcome = await receiveA2aPeerMessage(
        { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Researcher" },
        { deliverSessionInput: fakeDeliver(), peerPicture: noFetch },
      );
      expect(outcome.disposition).toBe("input");
      const author = deliveredAuthor();
      expect(author).toMatchObject({ kind: "agent", displayName: "Rae" });
      // The same path the roster and the Connections page draw it with: the
      // card's own, served from the shared store under the card's key, local,
      // beginning with one slash, never a peer's address.
      expect(author?.avatarRef).toBe(getContact(card.id)?.avatarRef);
      expect(author?.avatarRef).toBe(findA2aSharedAvatarPath(card.key));
      expect(author?.avatarRef).toMatch(new RegExp(`^/__avatars__/shared/${card.key}\\?v=`));
      // And the contact the imported agent is filed under here carries it.
      expect(listContacts({ listId: CONNECTIONS_LIST_ID })).toEqual([
        expect.objectContaining({ isAgent: true, avatarRef: author?.avatarRef }),
      ]);
    });

    /**
     * A CHANGED FACE ARRIVES ON THE NEXT REPLY. The reply names which picture
     * the agent wears (`avatarVersion`); the copy kept since the share card
     * remembers its own, so the same version fetches nothing and a new one
     * fetches the SHARE CARD's picture once, from the origin the pairing
     * approved, and the contact follows.
     */
    it("fetches the card's picture once when a reply names a new version, and nothing for the one it keeps", async () => {
      const shareToken = mintA2aShareToken();
      const { grant, card } = await setUpTeammateReply({
        cardUrl: "https://acme.example/__a2a__/agents/researcher",
        shareToken,
      });
      await storeShareCardPicture("version-one-0123456789");
      const urls: string[] = [];
      const peerPicture = {
        fetchPicture: async (params: { url: string }) => {
          urls.push(params.url);
          return {
            ok: true as const,
            picture: { bytes: Buffer.concat([ONE_PIXEL_PNG, Buffer.from("new")]), type: A2A_SHARED_AVATAR_TYPES[0] },
          };
        },
      };
      const reply = (peerMessageId: string, avatarVersion: string) =>
        receiveA2aPeerMessage(
          {
            grantId: grant.grantId,
            event: peerMessage({
              peerMessageId,
              envelope: readPlayerOneWireEnvelope({
                [A2A_PLAYER_ONE_METADATA_KEY]: {
                  v: A2A_PLAYER_ONE_WIRE_VERSION,
                  author: { kind: "agent", displayName: "Rae", avatarPath: "/__avatars__/researcher", avatarVersion },
                },
              }),
            }),
            publishedAgentName: "Researcher",
          },
          { deliverSessionInput: fakeDeliver(), peerPicture },
        );

      await reply("msg-same-face", "version-one-0123456789");
      expect(urls, "an unchanged face was fetched").toEqual([]);

      await reply("msg-new-face", "version-two-0123456789");
      expect(urls).toEqual([`https://acme.example/__a2a__/share/${shareToken}/picture`]);
      const last = delivered.at(-1)?.input;
      const author = last?.kind === "user" ? last.inputProvenance?.remoteAuthor : undefined;
      // The new copy replaced the old one under the CARD's key, and the card
      // names it, where every reader finds it.
      expect(author?.avatarRef).toBe(findA2aSharedAvatarPath(card.key));
      expect(getContact(card.id)).toMatchObject({ avatarSource: "peer", avatarRef: author?.avatarRef });
      expect(fs.readFileSync(findA2aSharedAvatar(card.key)!.filePath)).toEqual(
        Buffer.concat([ONE_PIXEL_PNG, Buffer.from("new")]),
      );
      expect(findA2aSharedAvatar("acme-researcher")).toBeNull();
      expect(listContacts({ listId: CONNECTIONS_LIST_ID })).toEqual([
        expect.objectContaining({ avatarRef: author?.avatarRef }),
      ]);
      resetA2aPeerPictureMemory();
    });

    it("carries none when no picture was stored", async () => {
      const { grant } = await setUpTeammateReply();
      await receiveA2aPeerMessage(
        { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Researcher" },
        { deliverSessionInput: fakeDeliver(), peerPicture: noFetch },
      );
      expect(deliveredAuthor()).toMatchObject({ kind: "agent", displayName: "Rae" });
      expect(deliveredAuthor()).not.toHaveProperty("avatarRef");
    });

    it("does not put the agent's face on a person from the other side", async () => {
      const { grant } = await setUpTeammateReply();
      // The agent has a face on its card, so the person not wearing it is the point.
      await storeShareCardPicture();
      const fromAPerson = readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind: "human", displayName: "Dana" },
        },
      });
      await receiveA2aPeerMessage(
        { grantId: grant.grantId, event: peerMessage({ envelope: fromAPerson }), publishedAgentName: "Researcher" },
        { deliverSessionInput: fakeDeliver(), peerPicture: noFetch },
      );
      expect(deliveredAuthor()).toMatchObject({ kind: "human", displayName: "Dana" });
      expect(deliveredAuthor()).not.toHaveProperty("avatarRef");
      expect(listContacts({ listId: CONNECTIONS_LIST_ID })).toEqual([
        expect.not.objectContaining({ avatarRef: expect.anything() }),
      ]);
    });
  });

  /**
   * WHO THE OTHER SIDE IS, KEPT FOR A SEND BACK TO THEM. The author the ingress
   * builds is handed to the chat's participant record, whose own tests pin
   * that an unchanged speaker costs no write (`participants.test.ts`). What is
   * pinned here is that it is the SAME block the row carries, for the
   * conversation it arrived in, before the turn it wakes; and that a store
   * which cannot be written costs the message nothing.
   */
  it("hands the delivered author to the chat's participant record before the turn, and delivers if that fails", async () => {
    const { grant, context } = await setUpPublished();
    const order: string[] = [];
    const recorded: Array<{ contextKey: string; author: unknown }> = [];
    await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      {
        deliverSessionInput: async (params) => {
          order.push("deliver");
          return await fakeDeliver()(params);
        },
        recordParticipant: async (conversation, author) => {
          order.push("participant");
          recorded.push({ contextKey: conversation.contextKey, author });
          return true;
        },
      },
    );
    const input = delivered[0]?.input;
    const author = input?.kind === "user" ? input.inputProvenance?.remoteAuthor : undefined;
    expect(order).toEqual(["participant", "deliver"]);
    expect(recorded).toEqual([{ contextKey: context.contextKey, author }]);

    const failing = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ peerMessageId: "msg-2" }), publishedAgentName: "Rae" },
      {
        deliverSessionInput: fakeDeliver(),
        recordParticipant: async () => {
          throw new Error("the session store is not writable");
        },
      },
    );
    expect(failing.state).toMatchObject({ status: "delivered" });
  });

  /**
   * EVERYBODY WHO SPEAKS IS A CONTACT (`speaker-contact.ts`). What is pinned
   * here is the ingress's half: the speaker is keyed by the subject id their
   * signed envelope carried, found or made before the turn, handed to the
   * participant record, and never allowed to cost the message anything.
   */
  describe("the speaker's contact", () => {
    const SUBJECT = "Rae_subject-id_0123456789abcdefABCDEFxyz";
    const fromRae = () =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind: "agent", displayName: "Rae", subjectId: SUBJECT },
        },
      });

    it("creates one on the first message, reuses it after, and hands it to the participant record", async () => {
      const { grant, peer } = await setUpPublished();
      const contacts: unknown[] = [];
      const recordParticipant = async (_conversation: unknown, _author: unknown, contact?: unknown) => {
        contacts.push(contact);
        return true;
      };
      for (const peerMessageId of ["msg-1", "msg-2"]) {
        const outcome = await receiveA2aPeerMessage(
          {
            grantId: grant.grantId,
            event: peerMessage({ peerMessageId, envelope: fromRae() }),
            publishedAgentName: "Rae",
            signedRequest: true,
          },
          { deliverSessionInput: fakeDeliver(), recordParticipant },
        );
        expect(outcome.state).toMatchObject({ status: "delivered" });
      }

      const filed = listContacts({ listId: CONNECTIONS_LIST_ID });
      expect(filed).toHaveLength(1);
      expect(filed[0]).toMatchObject({ displayName: "Rae (acme)", kind: "external", isAgent: true });
      expect(filed[0]?.channels[0]).toMatchObject({
        channel: "a2a",
        address: `${peer.keyId}/${SUBJECT}`,
        verified: true,
        verifiedBy: "platform",
      });
      expect(contacts).toEqual([
        { contactId: filed[0]?.id, channelId: filed[0]?.channels[0]?.id, isAgent: true },
        { contactId: filed[0]?.id, channelId: filed[0]?.channels[0]?.id, isAgent: true },
      ]);
    });

    it("does not verify a subject id that did not arrive on a signed request", async () => {
      const { grant } = await setUpPublished();
      await receiveA2aPeerMessage(
        { grantId: grant.grantId, event: peerMessage({ envelope: fromRae() }), publishedAgentName: "Rae" },
        { deliverSessionInput: fakeDeliver() },
      );
      expect(listContacts({ listId: CONNECTIONS_LIST_ID })[0]?.channels[0]?.verified).toBe(false);
    });

    it("files a public-link caller as the person or agent it declared, a person when it declared nothing", async () => {
      const { grant, context } = await setUpPublished();
      const second = await openA2aContext({
        grantId: grant.grantId,
        role: "server",
        peerContextId: "ctx-2",
        localSessionKey: "agent:wanda:main",
        localAgentId: "wanda",
        returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      });
      const author = buildVisitorRemoteAuthor({ peerId: "@open" });
      const absent = { ok: false as const, reason: "absent" as const };
      const contacts: Array<{ contactId: string; isAgent: boolean } | undefined> = [];
      const recordParticipant = async (
        _conversation: unknown,
        _author: unknown,
        contact?: { contactId: string; isAgent: boolean },
      ) => {
        contacts.push(contact);
        return true;
      };
      await receiveA2aPeerMessage(
        { grantId: grant.grantId, author, event: peerMessage({ envelope: absent }), publishedAgentName: "Rae" },
        { deliverSessionInput: fakeDeliver(), recordParticipant },
      );
      await receiveA2aPeerMessage(
        {
          grantId: grant.grantId,
          author,
          callerDeclaration: "agent",
          event: peerMessage({ peerContextId: second.peerContextId, envelope: absent }),
          publishedAgentName: "Rae",
        },
        { deliverSessionInput: fakeDeliver(), recordParticipant },
      );

      expect(contacts.map((row) => row?.isAgent)).toEqual([false, true]);
      const byId = new Map(listContacts({ listId: CONNECTIONS_LIST_ID }).map((row) => [row.id, row]));
      expect(byId.get(contacts[0]!.contactId)?.channels[0]).toMatchObject({
        channel: "open-link",
        address: `${grant.publicationId}/${context.peerContextId}`,
        verified: false,
      });
      expect(byId.get(contacts[1]!.contactId)).toMatchObject({ isAgent: true });
      // The model and the page still see a visitor, whatever it declared.
      const inputs = delivered.map((row) =>
        row.input.kind === "user" ? row.input.inputProvenance?.remoteAuthor : undefined,
      );
      expect(inputs.map((row) => row?.kind)).toEqual(["visitor", "visitor"]);
    });

    it("delivers the message when the contacts directory throws", async () => {
      const { grant } = await setUpPublished();
      const outcome = await receiveA2aPeerMessage(
        { grantId: grant.grantId, event: peerMessage({ envelope: fromRae() }), publishedAgentName: "Rae" },
        {
          deliverSessionInput: fakeDeliver(),
          resolveSpeakerContact: async () => {
            throw new Error("the contacts store is not writable");
          },
        },
      );
      expect(outcome.state).toMatchObject({ status: "delivered" });
      expect(delivered).toHaveLength(1);
      // And the row carries no contact it could not find: it is matched as before.
      const author = delivered[0]?.input.kind === "user" ? delivered[0].input.inputProvenance?.remoteAuthor : undefined;
      expect(author).toMatchObject({ kind: "agent", displayName: "Rae" });
      expect(author?.contactId).toBeUndefined();
    });

    // Which contact wrote the row is stored ON the row, so two people on one
    // connection who arrive with the same kind and name are still told apart
    // per message (`speaker-label.ts` prefers it).
    it("stores the contact that wrote each message on the delivered author", async () => {
      const { grant } = await setUpPublished();
      await receiveA2aPeerMessage(
        {
          grantId: grant.grantId,
          event: peerMessage({ envelope: fromRae() }),
          publishedAgentName: "Rae",
          signedRequest: true,
        },
        { deliverSessionInput: fakeDeliver() },
      );
      const [filed] = listContacts({ listId: CONNECTIONS_LIST_ID });
      const author = delivered[0]?.input.kind === "user" ? delivered[0].input.inputProvenance?.remoteAuthor : undefined;
      expect(filed?.id).toBeTruthy();
      expect(author).toMatchObject({ kind: "agent", displayName: "Rae", contactId: filed?.id });
      // And the queue's dispatch takes it: the schema it is validated against names it.
      const [first] = delivered;
      const valid = validateAgentParams({
        message: "irrelevant",
        sessionKey: first?.sessionKey,
        idempotencyKey: first?.idempotencyKey,
        inputProvenance: first?.input.kind === "user" ? first.input.inputProvenance : undefined,
      });
      expect(valid, JSON.stringify(validateAgentParams.errors)).toBe(true);
    });
  });

  it("attributes an envelope it cannot read to the published agent, never to a person", async () => {
    const { grant } = await setUpPublished();
    const fromTheFuture = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION + 1,
        author: { kind: "human", displayName: "Dana" },
      },
    });
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ envelope: fromTheFuture }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.author).toEqual({ kind: "agent", displayName: "Rae" });
    expect(outcome.state).toMatchObject({ status: "delivered" });
  });

  it("refuses rather than answering into the wrong place when the frozen route cannot be read", async () => {
    const { grant, context } = await setUpPublished();
    // The column is written once when a conversation opens and no statement
    // anywhere updates it, so this is a corrupt row rather than a chat with
    // nowhere to answer. The schema's own `json_valid` check means it cannot be
    // broken JSON; what it can be is valid JSON that is not a route, which is
    // what a row from another build looks like.
    getPlayerOneDb()
      .prepare("UPDATE a2a_contexts SET return_route_json = ? WHERE context_key = ?")
      .run('{"delivery":{}}', context.contextKey);

    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );

    // Not a silent degrade to "no external destination", which would run the
    // turn and answer into the dashboard while the person waiting is on a
    // channel.
    expect(outcome.state).toMatchObject({ status: "refused", reason: "return_route_unreadable" });
    expect(delivered).toEqual([]);
  });

  it("refuses rather than delivering a turn it cannot attribute to a peer", async () => {
    // A BROKEN CHAIN, BOTH HALVES AT ONCE. `resolveA2aGrantPeerId` answers null
    // only when an import grant's publication row cannot be read, and that
    // reaches the INPUT arm only when the import's registration has also gone,
    // which makes the chat's agent local again. Delivered anyway, the turn
    // reaches the model and the chat as the local operator's own words, which
    // is exactly what the author block exists to prevent. Raised alongside the
    // re-review's R7, which gave the queue door the same refusal as a backstop.
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peer.peerId,
      publicationId: "a-publication-row-this-instance-no-longer-has",
      state: "active",
    });
    env.writeAgentsConfig([{ id: "wanda" }]);
    await openA2aContext({
      grantId: grant.grantId,
      role: "client",
      peerContextId: "ctx-1",
      // A LOCAL agent, because the import registration is gone: that is what
      // routes this to the input arm rather than the projection arm.
      localSessionKey: "agent:wanda:main",
      localAgentId: "wanda",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );

    expect(outcome.state).toMatchObject({ status: "refused", reason: "unknown_target" });
    expect(delivered).toEqual([]);
  });

  it("does not lose an async observer's failure to an unhandled rejection", async () => {
    const { grant } = await setUpPublished();
    const logged: string[] = [];
    setA2aObserverFailureLogger((message) => logged.push(message));
    // `async` is assignable to a `=> void` signature, so this is what a section
    // will write; before, its rejection arrived as an unhandled rejection with
    // nothing naming which observer produced it.
    registerA2aConversationObserver({
      id: "slow-and-broken",
      onExchangeState: async () => {
        await Promise.resolve();
        throw new Error("a rejected observer must not break a conversation either");
      },
    });

    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    // The catch runs on a microtask, so let it.
    await Promise.resolve();
    await Promise.resolve();

    expect(outcome.state).toMatchObject({ status: "delivered" });
    expect(delivered).toHaveLength(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("slow-and-broken");
    expect(logged[0]).toContain("must not break a conversation either");
  });

  it("carries the exchange's hop count onto the conversation, forwards only", async () => {
    const { grant, context } = await setUpPublished();
    const atHop = (hop: number) =>
      readPlayerOneWireEnvelope({
        [A2A_PLAYER_ONE_METADATA_KEY]: {
          v: A2A_PLAYER_ONE_WIRE_VERSION,
          author: { kind: "agent", displayName: "Rae" },
          chain: { id: "chain-1", hop },
        },
      });

    await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage({ envelope: atHop(4) }), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(getA2aContext(context.contextKey)?.chain).toEqual({ id: "chain-1", hop: 4 });

    // A message replayed from earlier in the exchange would otherwise hand the
    // loop three hops back.
    await receiveA2aPeerMessage(
      {
        grantId: grant.grantId,
        event: peerMessage({ peerMessageId: "msg-replay", envelope: atHop(1) }),
        publishedAgentName: "Rae",
      },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(getA2aContext(context.contextKey)?.chain).toEqual({ id: "chain-1", hop: 4 });

    // And the reply going back out continues from there rather than from one.
    expect(await advanceA2aContextChain(context.contextKey)).toMatchObject({ chain: { hop: 5 } });
  });

  it("tells its observers what happened without waking anything itself", async () => {
    const { grant } = await setUpPublished();
    const seen: string[] = [];
    const logged: string[] = [];
    setA2aObserverFailureLogger((message) => logged.push(message));
    registerA2aConversationObserver({
      id: "test",
      onExchangeState: (update) => {
        seen.push(update.state.status);
        throw new Error("a failing observer must not break a conversation");
      },
    });
    const outcome = await receiveA2aPeerMessage(
      { grantId: grant.grantId, event: peerMessage(), publishedAgentName: "Rae" },
      { deliverSessionInput: fakeDeliver() },
    );
    expect(outcome.state).toMatchObject({ status: "delivered" });
    expect(seen).toEqual(["delivered"]);
    expect(delivered).toHaveLength(1);
    // Caught, and recorded. A swallowed failure with no line is the shape a
    // later diagnosis cannot recover from.
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("test");
  });
});
