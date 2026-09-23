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
import { upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aHostedSessionKey } from "../conversation/admission.js";
import { a2aContextKey } from "../conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "../pairing/authz.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";

export const ROOM_TEST_ORIGIN = "https://host.example";
export const ROOM_AGENT = "advisor";
export const JAILED_AGENT = "shopbot";

export const ROOM_OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
export const ROOM_READ_ONLY: A2aPairingCaller = { kind: "human", role: "operator", scopes: ["operator.read"] };
export const ROOM_AGENT_CALLER: A2aPairingCaller = { kind: "agent", agentId: ROOM_AGENT };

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
  connect: (options?: { publicationId?: string; state?: "active" | "revoked" }) => Promise<RoomConnection>;
  /** A publication of another agent here, for the wrong-publication cases. */
  publishOther: (agentId: string) => Promise<string>;
  /** A hosted chat on a connection, with its session record. */
  hostedChat: (connection: RoomConnection, agentId?: string) => Promise<string>;
  dispose: () => void;
};

async function seedSession(sessionKey: string): Promise<void> {
  const loaded = loadSessionEntry(sessionKey);
  await upsertSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    entry: { sessionId: `session-${randomUUID()}`, updatedAt: 1_000 },
  });
}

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
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey });
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: options?.publicationId ?? publication.publicationId,
      state: options?.state ?? "active",
    });
    return { peerId: peer.peerId, grantId: grant.grantId };
  };

  const hostedChat: RoomTestHarness["hostedChat"] = async (connection, agentId = ROOM_AGENT) => {
    const peerContextId = randomUUID();
    const sessionKey = a2aHostedSessionKey({
      localAgentId: agentId,
      contextKey: a2aContextKey(connection.grantId, peerContextId),
    });
    await seedSession(sessionKey);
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
