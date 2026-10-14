/**
 * A real socket, the real route and the real authorization, in one process.
 *
 * Every denial-table case and the client/server round trip need the same six
 * things: a temp state dir with `1p.db`, this instance's identity, a peer
 * whose key we hold, a publication, a grant, and an HTTP server whose listener
 * IS `a2aProtocolHttpHandler`. Written once, because six copies of a fixture
 * drift and the one that drifts is where a test quietly stops exercising the
 * real path.
 *
 * NOTHING HERE IS A STUB OF THE THING UNDER TEST. `authorizeA2aRequest`, the
 * rate limiter, `resolveA2aRequestUrl`, the signature profile and the store are
 * all the production ones; the only injected collaborator is the ingress, which
 * belongs to another lane and is named per test.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { A2A_INCOMING_GRANT_DIRECTION } from "../canon/a2a-grant-state.js";
import type { A2aGrantState } from "../canon/a2a-grant-state.js";
import {
  type A2aTestEnvironment,
  type A2aTestKeys,
  createA2aTestEnvironment,
  createA2aTestKeys,
} from "./a2a.test-helpers.js";
import {
  A2A_AGENT_ROUTE_PREFIX,
  a2aProtocolHttpHandler,
  resetA2aProtocolRateLimitForTests,
} from "./http/protocol-route.js";
import { signA2aRequest } from "./request-auth.js";
import { ensureSelfA2aPeer } from "./service.js";
import { createA2aGrant } from "./store/grants.js";
import { upsertA2aPeer } from "./store/peers.js";
import { upsertA2aPublishedAgent } from "./store/publications.js";
import { resetA2aGrantBudgetForTests } from "./transport/grant-budget.js";

export const A2A_TEST_HOST_AGENT = "general";

export type A2aRouteReply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

export type A2aRouteHarness = {
  env: A2aTestEnvironment;
  origin: string;
  /** The share URL: the card on GET, JSON-RPC on POST. */
  agentUrl: (agentId?: string) => string;
  peerKeys: A2aTestKeys;
  peerId: string;
  selfPeerId: string;
  publicationId: string;
  grantId: string;
  /**
   * A SECOND paired peer on the same publication, with its own key and grant.
   *
   * Anything keyed on "which peer is this" needs two of them, and no case had
   * two: the peer-side rate-limit bucket was one bucket for every peer on the
   * instance and nothing could see it.
   */
  addPeer: (label?: string) => Promise<{ keys: A2aTestKeys; peerId: string; grantId: string }>;
  /** POST a body, signed by the peer unless told otherwise. */
  post: (params: {
    body: string;
    agentId?: string;
    signer?: { keyId: string; privateKeyPem: string } | null;
    headers?: Record<string, string>;
    accept?: string;
  }) => Promise<A2aRouteReply>;
  get: (agentId?: string) => Promise<A2aRouteReply>;
  /** Stop listening, and leave the store open. A peer that has gone away. */
  closeServer: () => Promise<void>;
  dispose: () => Promise<void>;
};

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

export async function startA2aRouteHarness(options?: {
  grantState?: A2aGrantState;
  /** Publish this agent. Omit to publish nothing, which is the decoy case. */
  hostAgentId?: string | null;
  /** Register the peer's key. False leaves it unknown to this instance. */
  knownPeer?: boolean;
}): Promise<A2aRouteHarness> {
  const env = createA2aTestEnvironment("a2a-route-");
  resetA2aProtocolRateLimitForTests();
  // The per-grant budget is module state like the limiter, and a case that
  // inherited a spent one would pass for the wrong reason.
  resetA2aGrantBudgetForTests();
  const previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;

  const server = createServer((req, res) => {
    void a2aProtocolHttpHandler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_path" }));
      }
    });
  });
  const port = await listen(server);
  const origin = `http://127.0.0.1:${port}`;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;

  const selfResult = await ensureSelfA2aPeer();
  if (!selfResult.ok) {
    throw new Error(`self peer unavailable: ${selfResult.reason}`);
  }
  const peerKeys = createA2aTestKeys();
  const peer =
    options?.knownPeer === false ? null : await upsertA2aPeer({ publicKey: peerKeys.publicKey, label: "harness" });
  const hostAgentId = options?.hostAgentId === undefined ? A2A_TEST_HOST_AGENT : options.hostAgentId;
  const publication = hostAgentId
    ? await upsertA2aPublishedAgent({ hostPeerId: selfResult.peer.peerId, hostAgentId })
    : null;
  const grant =
    peer && publication
      ? await createA2aGrant({
          direction: A2A_INCOMING_GRANT_DIRECTION,
          granteePeerId: peer.peerId,
          publicationId: publication.publicationId,
          state: options?.grantState ?? "active",
        })
      : null;

  const agentUrl = (agentId: string = A2A_TEST_HOST_AGENT): string =>
    `${origin}${A2A_AGENT_ROUTE_PREFIX}/${encodeURIComponent(agentId)}`;

  const read = async (response: Response): Promise<A2aRouteReply> => ({
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  });

  return {
    env,
    origin,
    agentUrl,
    peerKeys,
    peerId: peer?.peerId ?? "",
    selfPeerId: selfResult.peer.peerId,
    publicationId: publication?.publicationId ?? "",
    grantId: grant?.grantId ?? "",
    addPeer: async (label = "harness-second") => {
      if (!publication) {
        throw new Error("a second peer needs a publication to be granted on");
      }
      const keys = createA2aTestKeys();
      const added = await upsertA2aPeer({ publicKey: keys.publicKey, label });
      const addedGrant = await createA2aGrant({
        direction: A2A_INCOMING_GRANT_DIRECTION,
        granteePeerId: added.peerId,
        publicationId: publication.publicationId,
        state: "active",
      });
      return { keys, peerId: added.peerId, grantId: addedGrant.grantId };
    },
    post: async (params) => {
      const url = params.agentId === undefined ? agentUrl() : agentUrl(params.agentId);
      const signer = params.signer === undefined ? peerKeys : params.signer;
      const base: Record<string, string> = {
        "content-type": "application/json",
        ...(params.accept ? { accept: params.accept } : {}),
        ...params.headers,
      };
      const headers = signer
        ? await signA2aRequest({
            method: "POST",
            url,
            body: params.body,
            keyId: signer.keyId,
            privateKeyPem: signer.privateKeyPem,
            headers: base,
          })
        : base;
      return await read(await fetch(url, { method: "POST", headers, body: params.body }));
    },
    get: async (agentId) => await read(await fetch(agentId === undefined ? agentUrl() : agentUrl(agentId))),
    closeServer: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    dispose: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      resetA2aProtocolRateLimitForTests();
      resetA2aGrantBudgetForTests();
      if (previousPublicUrl === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
      } else {
        process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
      }
      env.dispose();
    },
  };
}

/** One JSON-RPC request body, as the SDK's client would shape it. */
export function a2aRpcBody(params: {
  method?: string;
  id?: number;
  messageId?: string;
  contextId?: string;
  taskId?: string;
  text?: string;
  metadata?: unknown;
}): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: params.id ?? 1,
    method: params.method ?? "SendMessage",
    params: {
      message: {
        messageId: params.messageId ?? "m-1",
        ...(params.contextId ? { contextId: params.contextId } : {}),
        ...(params.taskId ? { taskId: params.taskId } : {}),
        role: "ROLE_USER",
        parts: [{ text: params.text ?? "hello" }],
        ...(params.metadata === undefined ? {} : { metadata: params.metadata }),
      },
    },
  });
}

/** The Player One envelope a well-behaved peer sends. */
export function a2aTestEnvelope(overrides?: {
  v?: number;
  chain?: { id: string; hop: number };
  displayName?: string;
}): Record<string, unknown> {
  return {
    "player-one.a2a": {
      v: overrides?.v ?? 1,
      author: { kind: "human", displayName: overrides?.displayName ?? "Ada" },
      ...(overrides?.chain ? { chain: overrides.chain } : {}),
    },
  };
}
