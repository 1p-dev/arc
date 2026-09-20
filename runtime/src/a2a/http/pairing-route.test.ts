/**
 * The two peer endpoints, over a real socket, as a peer speaks to them.
 *
 * The route owns its entire denial path -- it is registered `auth: "plugin"`,
 * so the gateway's bearer check does not run -- and until chunk D it had no
 * test of its own: the end-to-end journey drove the happy path and nothing
 * drove the refusals. The independent review of chunks B and C found two
 * defects in here by probing it over a socket, so that is how this file drives
 * it too: a real `node:http` server, real signatures, real bodies.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { a2aHttpHandler } from "./pairing-route.js";
import { signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant } from "../store/grants.js";
import { listA2aPeers, upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { a2aPairingCodeCommitment, generateA2aPairingCode } from "../pairing-code.js";

let env: A2aTestEnvironment;
let server: http.Server;
let origin: string;
let previousPublicUrl: string | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void a2aHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the route server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-route-");
  previousPublicUrl = process.env.EASY_GATEWAY_PUBLIC_URL;
  process.env.EASY_GATEWAY_PUBLIC_URL = origin;
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.EASY_GATEWAY_PUBLIC_URL;
  } else {
    process.env.EASY_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
  env.dispose();
});

type Keys = ReturnType<typeof createA2aTestKeys>;

async function post(path: string, keys: Keys, body: unknown): Promise<{ status: number; body: any }> {
  const url = `${origin}${path}`;
  const raw = JSON.stringify(body);
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body: raw,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
  });
  const response = await fetch(url, { method: "POST", headers, body: raw });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Publish one of this instance's agents, the way `a2a.publish` does. */
async function publish(hostAgentId: string, displayName?: string) {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("the test instance has no identity");
  }
  return await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId,
    ...(displayName ? { displayName } : {}),
  });
}

describe("POST /__a2a__/pair/status", () => {
  it("does not answer approved for a request nobody approved", async () => {
    // The peer is approved for `researcher` and for nothing else.
    const peerKeys = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const secretary = await publish("secretary");
    const peer = await upsertA2aPeer({ publicKey: peerKeys.publicKey });
    await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: researcher.publicationId,
      state: "active",
    });

    // It asks about a request for `secretary` that nobody ever approved.
    const reply = await post("/__a2a__/pair/status", peerKeys, {
      publicKey: peerKeys.publicKey,
      requestId: "00000000-0000-4000-8000-000000000000",
      hostAgentId: secretary.hostAgentId,
    });

    expect(reply.status).toBe(200);
    expect(reply.body.state).toBe("unknown");
    expect(reply.body.hostAgentId).not.toBe("researcher");
  });

  it("answers approved for the agent that WAS approved", async () => {
    // The control: without it the case above passes on a route that answers
    // `unknown` to everything.
    const peerKeys = createA2aTestKeys();
    const researcher = await publish("researcher", "Rae");
    const peer = await upsertA2aPeer({ publicKey: peerKeys.publicKey });
    await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: researcher.publicationId,
      state: "active",
    });

    const reply = await post("/__a2a__/pair/status", peerKeys, {
      publicKey: peerKeys.publicKey,
      requestId: "00000000-0000-4000-8000-000000000000",
      hostAgentId: "researcher",
    });
    expect(reply.body).toMatchObject({ state: "approved", hostAgentId: "researcher", displayName: "Rae" });
  });

  it("answers pending while the request the caller quoted is live", async () => {
    const peerKeys = createA2aTestKeys();
    await publish("researcher", "Rae");
    const requested = await post("/__a2a__/pair/request", peerKeys, {
      publicKey: peerKeys.publicKey,
      hostAgentId: "researcher",
      codeCommitment: a2aPairingCodeCommitment(generateA2aPairingCode()),
    });
    expect(requested.status).toBe(200);

    const reply = await post("/__a2a__/pair/status", peerKeys, {
      publicKey: peerKeys.publicKey,
      requestId: requested.body.requestId,
      hostAgentId: "researcher",
    });
    expect(reply.body).toMatchObject({ state: "pending", hostAgentId: "researcher" });
  });

  it("tells an unknown peer nothing", async () => {
    await publish("researcher", "Rae");
    const stranger = createA2aTestKeys();
    const reply = await post("/__a2a__/pair/status", stranger, {
      publicKey: stranger.publicKey,
      requestId: "00000000-0000-4000-8000-000000000000",
      hostAgentId: "researcher",
    });
    expect(reply.body.state).toBe("unknown");
    expect(reply.body.hostAgentId).toBe("");
  });
});
