/**
 * A hosted chat with one connection in it, over the real store: what every
 * team-room test starts from.
 *
 * `advisor` is an ordinary agent this instance publishes; `shopbot` is a jailed
 * one beside it, for the cases that must refuse a sandboxed agent. The chat's
 * session record is real, because a join checks that the chat still exists and
 * writes into it.
 */

import { randomUUID } from "node:crypto";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import type { ShareAuthority } from "../../sharing/types.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aHostedSessionKey } from "../conversation/admission.js";
import { a2aContextKey } from "../conversation/correlation.js";
import { ensureA2aLocalChat } from "../conversation/local-chat.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { readA2aShareOwner } from "../open/share-owner.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../open/types.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aChatInviteShareRow } from "./store.js";

export const ROOM_TEST_ORIGIN = "https://host.example";
export const ROOM_AGENT = "advisor";
export const JAILED_AGENT = "shopbot";

/** A person on their own page, and an approved card: the two authorities that may widen (D8). */
export const ROOM_PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };
export const ROOM_CARD: ShareAuthority = { kind: "decision", requestId: "req-room" };
/** A connection that is not a person's: a CLI, a backend, an API key. */
export const ROOM_CLI: ShareAuthority = { kind: "operator", connection: { personDriven: false } };

/** The hosted chat's own agent, as the share tool would name it. */
export function roomAgentAuthority(sessionKey: string): ShareAuthority {
  return { kind: "agent", agentId: ROOM_AGENT, sessionKey };
}

export type RoomConnection = { peerId: string; grantId: string };

export type RoomTestHarness = {
  env: A2aTestEnvironment;
  selfPeerId: string;
  publicationId: string;
  /** The first connection, the one that started the chat. */
  first: RoomConnection;
  /** The hosted chat that connection started. */
  sessionKey: string;
  /** Another installation granted the same agent, or another one when `publicationId` is given. */
  /** `open`: the public link's shared grant instead of a paired installation's. */
  connect: (options?: {
    publicationId?: string;
    state?: "active" | "revoked";
    open?: boolean;
  }) => Promise<RoomConnection>;
  /** A publication of another agent here, for the wrong-publication cases. */
  publishOther: (agentId: string) => Promise<string>;
  /** A hosted chat on a connection, with its session record. */
  hostedChat: (connection: RoomConnection, agentId?: string) => Promise<string>;
  dispose: () => void;
};

export async function startRoomTestHarness(prefix = "a2a-room-"): Promise<RoomTestHarness> {
  const env = createA2aTestEnvironment(prefix);
  env.writeAgentsConfig([{ id: ROOM_AGENT }, { id: JAILED_AGENT, sandbox: { mode: "all" } }]);
  invalidateAgentLocalResourcePrincipalCache();
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error(`self peer unavailable: ${self.reason}`);
  }
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: ROOM_AGENT });

  const connect: RoomTestHarness["connect"] = async (options) => {
    const peerId = options?.open
      ? A2A_OPEN_GRANTEE_PEER_ID
      : (await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey })).peerId;
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peerId,
      publicationId: options?.publicationId ?? publication.publicationId,
      state: options?.state ?? "active",
    });
    return { peerId, grantId: grant.grantId };
  };

  const hostedChat: RoomTestHarness["hostedChat"] = async (connection, agentId = ROOM_AGENT) => {
    const peerContextId = randomUUID();
    const sessionKey = a2aHostedSessionKey({
      localAgentId: agentId,
      contextKey: a2aContextKey(connection.grantId, peerContextId),
    });
    // The real chat, the way admission makes one, so a join can write into it.
    await ensureA2aLocalChat({ sessionKey, agentId });
    await openA2aContext({
      grantId: connection.grantId,
      role: "server",
      peerContextId,
      localSessionKey: sessionKey,
      localAgentId: agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    return sessionKey;
  };

  const first = await connect();
  const sessionKey = await hostedChat(first);

  return {
    env,
    selfPeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    first,
    sessionKey,
    connect,
    publishOther: async (agentId) =>
      (await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: agentId })).publicationId,
    hostedChat,
    dispose: () => {
      env.dispose();
      invalidateAgentLocalResourcePrincipalCache();
    },
  };
}

/** The share row a test writes an invite under with the store's own insert: this instance as owner. */
export function testChatShareRow(agentId: string = ROOM_AGENT): A2aChatInviteShareRow {
  const owner = readA2aShareOwner(ROOM_TEST_ORIGIN);
  if (!owner.ok) {
    throw new Error(`identity unavailable: ${owner.detail}`);
  }
  return { name: agentId, agentId, ...owner.owner };
}
